"use strict";

const utils = require("@iobroker/adapter-core");
const fs = require("node:fs");
const path = require("node:path");
const {
  WashDataManager,
  SHARED_PLUG_APPLIANCES,
} = require("./lib/washDataManager");
const { resolveStatePlaceholders } = require("./lib/notifyTemplate");
const {
  getPhaseText,
  getStateText,
  getProgramText,
} = require("./lib/displayLabels");

// i18n keys of the machines a shared plug can power
const APPLIANCE_LABELS = {
  washing_machine: "🧺 Washing machine",
  dishwasher: "🍽️ Dishwasher",
};

// ── Notification message translations ──────────────────────────
// Reuses the same admin/i18n/<lang>.json files as the admin UI, so the
// server-side default message templates stay in sync with what the admin
// form shows as its placeholder text - both come from one source.
//
// Cached on the adapter INSTANCE (adapter._notifTranslations/_notifLang),
// not module-level: io-package.json declares "compact": true, and under
// compact mode two instances of this same adapter (e.g. one per device)
// can share one Node.js process/require() cache. A module-level `let`
// here would leak one instance's language into another's - same bug
// class already found and fixed for ProfileStore's MIN_CONFIDENCE.

/**
 * Loads (once per instance, cached) the translation dictionary matching
 * the ioBroker system's configured language, falling back to English.
 *
 * @param {object} adapter  – the adapter instance (for getForeignObjectAsync/logging/caching)
 * @returns {Promise<object>} – key → translated string
 */
async function loadNotifTranslations(adapter) {
  if (adapter._notifTranslations) {
    return adapter._notifTranslations;
  }
  let lang;
  try {
    const sysConfig = await adapter.getForeignObjectAsync("system.config");
    lang = (sysConfig && sysConfig.common && sysConfig.common.language) || "en";
  } catch {
    lang = "en";
  }
  adapter._notifLang = lang;
  try {
    const file = path.join(__dirname, "admin", "i18n", `${lang}.json`);
    adapter._notifTranslations = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    // Fall back to English if the detected language has no translation file
    try {
      const enFile = path.join(__dirname, "admin", "i18n", "en.json");
      adapter._notifTranslations = JSON.parse(fs.readFileSync(enFile, "utf8"));
    } catch {
      adapter._notifTranslations = {};
    }
  }
  return adapter._notifTranslations;
}

// Historical German default texts (this adapter was German-only before
// multi-language support was added). Many existing installs have these
// exact strings saved as their message - not a real customization, just
// the old hardcoded default that got saved along with the rest of the
// config. Treated the same as unset, so the translated default for the
// current system language is used instead of stale German text.
const LEGACY_DEFAULT_MSGS = {
  update:
    "🧺 {device} Update\n✅ Fertig um {endTime} Uhr\n[↩️ Vorher: {prevTime}]\n📊 Programm: {program}\n📈 Fortschritt: {progress}%",
  start: "🧺 {device} läuft\n⏳ Zeit wird ermittelt…",
  done: "🧺 {device} fertig!\n⏱️ Gesamtlaufzeit: {duration} min\n📊 Programm: {program}\n⚡ Verbrauch: {energy} kWh",
};

/**
 * @param {string} saved  – message text loaded from saved config
 * @param {string} eventOrUpdate  – 'start'/'update'/'done'
 * @returns {boolean} – true if this is just the old hardcoded German
 *   default lingering in config, not an intentional customization
 */
function isLegacyDefaultMsg(saved, eventOrUpdate) {
  return saved === LEGACY_DEFAULT_MSGS[eventOrUpdate];
}

class WashdataAdapter extends utils.Adapter {
  constructor(options = {}) {
    super({ ...options, name: "laundrylens" });
    this.managers = {};
    this.sensorToDevice = {};
    this.on("ready", this.onReady.bind(this));
    this.on("stateChange", this.onStateChange.bind(this));
    this.on("message", this.onMessage.bind(this));
    this.on("unload", this.onUnload.bind(this));
  }

  // ── Build the notification payload matching the target adapter ──
  // Email (ioBroker.email) expects {to, subject, text} instead of {text, chatId}
  // like Telegram/Pushover/Signal/WhatsApp/Matrix/notify-my-android/Prowl.
  _buildNotifyPayload(adapterName, target, text, subject) {
    const isEmail = (adapterName || "").startsWith("email");
    if (isEmail) {
      const payload = { text, subject: subject || "LaundryLens" };
      if (target) {
        payload.to = target;
      }
      return payload;
    }
    if (target) {
      return { text, chatId: target };
    }
    return text;
  }

  /**
   * Translates a notification-related string by its English source text,
   * using the system's configured language. Falls back to the key itself
   * if no translation is found.
   *
   * @param {string} key  – English source string (translation key)
   * @returns {Promise<string>} – translated string
   */
  async _t(key) {
    const dict = await loadNotifTranslations(this);
    return dict[key] || key;
  }

  /**
   * Normalizes one raw device config object (either the single top-level
   * device fields, or one entry of the `devices` array) into the shape
   * WashDataManager/_getDeviceConfig() consumers expect, applying the same
   * defaults either way. Extracted into one function so the single-device
   * and multi-device paths can never drift apart from each other again -
   * previously they were two separately maintained, nearly-identical field
   * lists (see the 0.4.10/0.4.11 config-wiring fixes).
   *
   * @param {object} src  – raw device config (cfg itself, or one cfg.devices[i])
   * @returns {object}  – normalized device config
   */
  _normalizeDeviceConfig(src) {
    return {
      name: src.name || "Device",
      deviceId: src.deviceId,
      deviceType: src.deviceType || "washing_machine",
      powerId: src.powerId,
      // Optional: set to false when a cycle ends (e.g. to switch off the plug of a charger)
      switchId: typeof src.switchId === "string" ? src.switchId.trim() : "",
      powerThreshold:
        src.powerThreshold !== undefined &&
        src.powerThreshold !== null &&
        src.powerThreshold !== ""
          ? Number(src.powerThreshold)
          : 10,
      endPowerThreshold:
        src.endPowerThreshold !== undefined &&
        src.endPowerThreshold !== null &&
        src.endPowerThreshold !== ""
          ? Number(src.endPowerThreshold)
          : null,
      startEnergyThreshold:
        src.startEnergyThreshold !== undefined &&
        src.startEnergyThreshold !== null &&
        src.startEnergyThreshold !== ""
          ? Number(src.startEnergyThreshold)
          : src.deviceType === "dryer" || src.deviceType === "washer_dryer"
            ? 5
            : 2,
      offDelayMin:
        src.offDelayMin !== undefined &&
        src.offDelayMin !== null &&
        src.offDelayMin !== ""
          ? Number(src.offDelayMin)
          : src.deviceType === "dryer"
            ? 8
            : src.deviceType === "washer_dryer"
              ? 10
              : src.deviceType === "dishwasher" ||
                  src.deviceType === "washer_dishwasher"
                ? 8
                : 5,
      durationTolerance:
        src.durationTolerance !== undefined &&
        src.durationTolerance !== null &&
        src.durationTolerance !== ""
          ? Number(src.durationTolerance)
          : 0.2,
      matchIntervalMin:
        src.matchIntervalMin !== undefined &&
        src.matchIntervalMin !== null &&
        src.matchIntervalMin !== ""
          ? Number(src.matchIntervalMin)
          : 5,
      matchPersist:
        src.matchPersist !== undefined &&
        src.matchPersist !== null &&
        src.matchPersist !== ""
          ? Number(src.matchPersist)
          : 3,
      autoConfirmThreshold:
        src.autoConfirmThreshold !== undefined &&
        src.autoConfirmThreshold !== null
          ? Number(src.autoConfirmThreshold)
          : 85,
      instantConfirmThreshold:
        src.instantConfirmThreshold !== undefined &&
        src.instantConfirmThreshold !== null &&
        src.instantConfirmThreshold !== ""
          ? Number(src.instantConfirmThreshold)
          : 92,
      matchThreshold:
        src.matchThreshold !== undefined &&
        src.matchThreshold !== null &&
        src.matchThreshold !== ""
          ? Number(src.matchThreshold)
          : 55,
      // Own phases of a device of type "other": [{ from: watts, name }], by power
      phases: Array.isArray(src.phases)
        ? src.phases
            .filter(
              (ph) =>
                ph &&
                typeof ph.name === "string" &&
                ph.name.trim() &&
                ph.from !== "" &&
                ph.from !== null &&
                ph.from !== undefined &&
                Number.isFinite(Number(ph.from)),
            )
            .map((ph) => ({ from: Number(ph.from), name: ph.name.trim() }))
            .sort((a, b) => a.from - b.from)
        : [],
      notifyOnProbable: !!src.notifyOnProbable,
      ignoreAntiKnitter: src.ignoreAntiKnitter !== false,
      showProbableProgram: !!src.showProbableProgram,
      noEmoji: !!src.noEmoji,
      // "" (the default) means "use the ioBroker system language" -
      // resolved once at startup, see onReady()'s _deviceLangCache setup.
      displayLanguage: src.displayLanguage || "",
    };
  }

  /**
   * Returns the normalized config for every configured device.
   *
   * Two sources are combined ADDITIVELY, not as alternatives: the single
   * top-level device fields (deviceId/powerId directly on the instance
   * config - the original, simplest setup, one device per adapter
   * instance) AND the `devices` array (for running multiple devices on one
   * adapter instance - currently populated by editing the instance's
   * native config directly; a dedicated admin UI for this is planned but
   * not yet shipped). This lets existing single-device instances add more
   * devices later without having to migrate their existing device into
   * the array first.
   *
   * @returns {object[]}  – normalized device configs
   */
  _getDeviceConfig() {
    const cfg = this.config;
    const result = [];
    if (cfg.deviceId && cfg.powerId) {
      result.push(this._normalizeDeviceConfig(cfg));
    }
    if (cfg.devices && cfg.devices.length > 0) {
      result.push(
        ...cfg.devices
          .filter(
            (d) =>
              d.deviceId &&
              d.powerId &&
              // Safety net: a duplicate deviceId (e.g. from a very unlucky
              // random-suffix collision) would make two managers write to
              // the same states - keep only the first occurrence.
              !result.some((existing) => existing.deviceId === d.deviceId),
          )
          .map((d) => this._normalizeDeviceConfig(d)),
      );
    }
    return result;
  }

  async onReady() {
    this.setState("info.connection", false, true);

    // Resolve and cache the system language early (not just lazily on the
    // first notification) - the phaseText/stateText/programText data
    // points need it available as soon as the first status update comes in.
    await loadNotifTranslations(this);

    // "meta.user", because `iobroker backup` (and with it backitup and the migration of the databases with
    // `iobroker setup custom`) only takes the files of meta objects of that type. js-controller changes an existing
    // "meta.folder" of an older version itself when the instance starts, from instanceObjects in io-package.json.
    await this.setObjectNotExistsAsync("files", {
      type: "meta",
      common: { name: "LaundryLens files", type: "meta.user" },
      native: {},
    });

    // Auto-generate deviceId if not set - einmalig speichern
    if (!this.config.deviceId || this.config.deviceId.trim() === "") {
      const newId = `device_${this.instance}_${Math.random().toString(36).slice(2, 6)}`;
      this.log.info(`Auto-generated deviceId: ${newId}`);
      await this.extendForeignObjectAsync(`system.adapter.${this.namespace}`, {
        native: { deviceId: newId },
      });
      this.config.deviceId = newId;
    }

    // Same one-time auto-generation for any "devices" array entries -
    // deviceId isn't meant to be filled in manually, so an entry added
    // without one (e.g. by editing native config directly, ahead of a
    // future admin UI for this) won't have one yet.
    if (Array.isArray(this.config.devices) && this.config.devices.length > 0) {
      let devicesChanged = false;
      const updatedDevices = this.config.devices.map((d) => {
        if (d.deviceId && d.deviceId.trim() !== "") {
          return d;
        }
        const newId = `device_${this.instance}_${Math.random().toString(36).slice(2, 6)}`;
        this.log.info(
          `Auto-generated deviceId for additional device "${d.name || "Device"}": ${newId}`,
        );
        devicesChanged = true;
        return { ...d, deviceId: newId };
      });
      if (devicesChanged) {
        await this.extendForeignObjectAsync(
          `system.adapter.${this.namespace}`,
          { native: { devices: updatedDevices } },
        );
        this.config.devices = updatedDevices;
      }
    }

    const deviceList = this._getDeviceConfig();
    if (deviceList.length === 0) {
      this.log.warn("No device configured.");
      // info.connection here does not represent an external/cloud
      // connection (there is none - connectionType is "local" and this
      // adapter only subscribes to already-existing ioBroker states). It
      // reflects "the adapter instance started up without errors", which
      // is true even with zero devices configured (a normal, valid state
      // e.g. right after a fresh install) - not an error/disconnected
      // condition, so this intentionally stays true rather than false.
      this.setState("info.connection", true, true);
      return;
    }

    this._deviceLangCache = {};
    for (const deviceCfg of deviceList) {
      await this._createDeviceObjects(deviceCfg);
      await this._migrateStateNames(deviceCfg.deviceId);
      // Resolved once here (not on every status update) since it can't
      // change without an instance restart anyway.
      this._deviceLangCache[deviceCfg.deviceId] =
        deviceCfg.displayLanguage || this._notifLang || "en";

      const manager = new WashDataManager(
        this,
        {
          deviceId: deviceCfg.deviceId,
          name: deviceCfg.name,
          deviceType: deviceCfg.deviceType,
          powerThreshold: deviceCfg.powerThreshold,
          endPowerThreshold: deviceCfg.endPowerThreshold,
          startEnergyThreshold: deviceCfg.startEnergyThreshold,
          offDelay: deviceCfg.offDelayMin * 60,
          durationTolerance: deviceCfg.durationTolerance,
          matchIntervalMin: deviceCfg.matchIntervalMin || 5,
          matchPersist: deviceCfg.matchPersist || 3,
          autoConfirmThreshold: deviceCfg.autoConfirmThreshold ?? 85,
          instantConfirmThreshold: deviceCfg.instantConfirmThreshold ?? 92,
          matchThreshold: deviceCfg.matchThreshold ?? 55,
          ignoreAntiKnitter: deviceCfg.ignoreAntiKnitter,
          phases: deviceCfg.phases,
          showProbableProgram: deviceCfg.showProbableProgram,
        },
        {
          onStateChange: (state, status) =>
            this._onManagerState(deviceCfg.deviceId, state, status),
          onProgramChange: (program, confidence) =>
            this._onProgram(deviceCfg.deviceId, program, confidence),
          onTimeUpdate: (remaining, total, pct) => {
            this._updateElapsedTime(deviceCfg.deviceId);
            if (remaining === null) {
              // No program detected – reset remaining time and progress
              this.setState(`${deviceCfg.deviceId}.timeRemaining`, 0, true);
              // Do NOT reset cycleProgress – keep the last value
              return;
            }
            this._onTime(deviceCfg.deviceId, remaining, total, pct);
          },
          onCycleFinished: (cycle) =>
            this._onCycleFinished(deviceCfg.deviceId, cycle),
        },
      );

      await manager.start();
      this.managers[deviceCfg.deviceId] = manager;
      if (
        this.sensorToDevice[deviceCfg.powerId] &&
        this.sensorToDevice[deviceCfg.powerId] !== deviceCfg.deviceId
      ) {
        this.log.warn(
          `${deviceCfg.name}: power sensor ${deviceCfg.powerId} is already used by ` +
            `"${this.sensorToDevice[deviceCfg.powerId]}" - only one device can react to a given ` +
            `sensor, the previous device will stop receiving updates from it`,
        );
      }
      this.sensorToDevice[deviceCfg.powerId] = deviceCfg.deviceId;
      await this.subscribeForeignStatesAsync(deviceCfg.powerId);

      // Subscribe to writable states
      await this.subscribeStatesAsync(`${deviceCfg.deviceId}.programOverride`);
      await this.subscribeStatesAsync(`${deviceCfg.deviceId}.forceFinish`);
      await this.subscribeStatesAsync(`${deviceCfg.deviceId}.feedbackConfirm`);
      await this.subscribeStatesAsync(
        `${deviceCfg.deviceId}.feedbackCorrectProgram`,
      );
      await this.subscribeStatesAsync(`${deviceCfg.deviceId}.feedbackDelete`);

      // Disable ghost protection if the sensor is currently drawing power
      try {
        const powerNow = await this.getForeignStateAsync(deviceCfg.powerId);
        const wattsNow = powerNow ? parseFloat(powerNow.val) || 0 : 0;
        if (wattsNow >= (deviceCfg.powerThreshold || 10)) {
          // Machine is currently running → disable ghost protection
          manager.detector.lastCycleCompleted = true;
          manager.detector.lastCycleEndTime = null;
          this.log.info(
            `${deviceCfg.name}: sensor active (${wattsNow}W) → ghost protection disabled`,
          );
          // Set state directly to running if power is flowing (don't wait for energy accumulation)
          if (manager._restoredCycle && manager._restoredCycle.startTime) {
            manager.detector.state = "running";
            manager.currentState = "running";
            // Restore saved trace
            const savedTrace = manager._restoredCycle.trace;
            if (
              savedTrace &&
              savedTrace.length > 0 &&
              manager.detector.restoreTrace
            ) {
              manager.detector.restoreTrace(savedTrace);
              this.log.info(
                `${deviceCfg.name}: trace restored (${savedTrace.length} points)`,
              );
            }
            this.log.info(`${deviceCfg.name}: cycle restored → running`);
          } else {
            // No saved cycle but power is flowing → start directly
            // IMPORTANT: don't start via processReading() from OFF, that
            // would go through _handleOff() and reset accumulatedEnergy to 0.
            // Instead set the state directly (like the "cycle restored" branch above).
            manager.detector.cycleStartTime = Date.now();
            manager.detector.accumulatedEnergy =
              manager.detector.cfg.startEnergyThreshold;
            manager.detector.powerTrace = [{ ts: Date.now(), watts: wattsNow }];
            manager.detector.state = "running";
            manager.currentState = "running";
            this.log.info(
              `${deviceCfg.name}: no saved cycle, but sensor active → directly running`,
            );
          }
        } else if (manager._restoredCycle && manager._restoredCycle.startTime) {
          // The device was mid-cycle when the adapter went down (or was
          // restarted), but power has since dropped back to idle - the
          // appliance actually finished while the adapter was offline.
          // Without this branch, the in-memory manager/detector would
          // just silently sit at their constructor defaults (state: "off",
          // no cycleStartTime) and this interrupted cycle would never be
          // properly closed out: the last-written state/program/etc data
          // points would stay frozen at whatever they showed before the
          // restart, and the cycle history entry would stay open forever
          // with no end ever recorded, since nothing would ever call
          // _onCycleFinished() for it - a real "kein Ende erkannt" case
          // found via a production trace.
          //
          // Fix: restore the trace and resume the state machine as
          // "running", then feed the current (already-low) reading
          // through it so it proceeds through the normal
          // PAUSED -> ENDING -> OFF path (using the real offDelayMin, now
          // that it's correctly wired - see the offDelayMin fix) and
          // finishes the cycle properly instead of orphaning it.
          manager.detector.state = "running";
          manager.currentState = "running";
          manager.detector.cycleStartTime = manager._restoredCycle.startTime;
          const savedTrace = manager._restoredCycle.trace;
          if (
            savedTrace &&
            savedTrace.length > 0 &&
            manager.detector.restoreTrace
          ) {
            manager.detector.restoreTrace(savedTrace);
            manager.detector._maxWattsObserved = Math.max(
              ...savedTrace.map((p) => p.watts),
              0,
            );
            // The ENDING->OFF transition needs lastAboveThreshold to compute
            // how long power has been low - without seeding it here it
            // stays null forever (only ever set inside processPowerReading's
            // normal per-reading gate), and the resumed cycle would get
            // stuck in "ending" indefinitely instead of actually finishing.
            // Use the last trace point that was actually above threshold as
            // a reasonable estimate of when the device was last truly on;
            // cycleStartTime is a safe fallback if none is found (e.g. a
            // very short/sparse trace).
            const lastHighPoint = [...savedTrace]
              .reverse()
              .find((p) => p.watts >= (deviceCfg.powerThreshold || 10));
            manager.detector.lastAboveThreshold = lastHighPoint
              ? lastHighPoint.ts
              : manager._restoredCycle.startTime;
          }
          this.log.info(
            `${deviceCfg.name}: cycle was running before restart but sensor is now idle ` +
              `(${wattsNow}W) - resuming to finish it properly instead of leaving it stuck`,
          );
          manager.processPowerReading(wattsNow, Date.now());
        }
      } catch (_e) {
        /* ignore restore errors */
      }

      // Restore saved override - ONLY if the machine is currently running
      try {
        const overrideState = await this.getStateAsync(
          `${deviceCfg.deviceId}.programOverride`,
        );
        if (
          overrideState &&
          overrideState.val &&
          overrideState.val !== "auto"
        ) {
          // Check the current sensor value
          const powerState = await this.getForeignStateAsync(deviceCfg.powerId);
          const currentWatts = powerState ? parseFloat(powerState.val) || 0 : 0;

          if (
            currentWatts >= (deviceCfg.powerThreshold || 10) ||
            (manager.detector.state !== "off" &&
              manager.detector._isActive(currentWatts))
          ) {
            // Machine is running → restore the override
            this.log.info(
              `${deviceCfg.name}: restoring override: "${overrideState.val}" (${currentWatts}W)`,
            );
            this._handleProgramOverride(
              deviceCfg.deviceId,
              manager,
              overrideState.val,
            );

            // Restore progress + remaining time
            const rc = manager._restoredCycle;
            if (rc && rc.startTime) {
              const profile = manager.profileStore.getProfile(
                manager.currentProgram && manager.currentProgram.id,
              );
              if (profile && profile.durationMs) {
                const elapsed = Date.now() - rc.startTime;
                const remaining = Math.max(0, profile.durationMs - elapsed);
                const progressPct = Math.min(
                  100,
                  Math.round((elapsed / profile.durationMs) * 100),
                );
                // Set data points directly
                await this.setStateAsync(
                  `${deviceCfg.deviceId}.state`,
                  "running",
                  true,
                );
                await this.setStateAsync(
                  `${deviceCfg.deviceId}.stateText`,
                  getStateText(
                    "running",
                    this._notifTranslations,
                    deviceCfg.noEmoji,
                  ),
                  true,
                );
                await this.setStateAsync(
                  `${deviceCfg.deviceId}.running`,
                  true,
                  true,
                );
                await this.setStateAsync(
                  `${deviceCfg.deviceId}.program`,
                  manager.currentProgram.name,
                  true,
                );
                await this.setStateAsync(
                  `${deviceCfg.deviceId}.programText`,
                  getProgramText(
                    manager.currentProgram.name,
                    this._notifTranslations,
                  ),
                  true,
                );
                await this.setStateAsync(
                  `${deviceCfg.deviceId}.confidence`,
                  Math.round(manager.confidence * 100),
                  true,
                );
                await this.setStateAsync(
                  `${deviceCfg.deviceId}.timeRemaining`,
                  Math.round(remaining / 1000),
                  true,
                );
                await this.setStateAsync(
                  `${deviceCfg.deviceId}.cycleProgress`,
                  progressPct,
                  true,
                );
              }
            }
          } else {
            // Machine is off → reset override + saved cycle
            this.log.info(
              `${deviceCfg.name}: override reset (machine off, ${currentWatts}W)`,
            );
            await this.setStateAsync(
              `${deviceCfg.deviceId}.programOverride`,
              "auto",
              true,
            );
            manager._restoredCycle = null;
          }
        }
      } catch (_e) {
        /* ignore */
      }

      this.log.info(
        `${deviceCfg.name}: started – sensor: ${deviceCfg.powerId}`,
      );

      // Always re-sync the persisted state/stateText/running/program/
      // phase data points with the manager's actual resolved state at
      // this point, regardless of which restore branch above fired (or
      // none at all). Without this, a clean startup with no active
      // cycle to restore never touches these data points at all - so
      // any stale value left over from before the restart (the exact
      // symptom fixed in 0.4.31: the state data point stuck on
      // "Running" after a dryer anti-crease quick-finish that forgot
      // to fire onStateChange) would stay stuck forever, surviving
      // even a full adapter restart, until a brand new cycle happened
      // to start. This call is idempotent - if the data points already
      // match, it's a harmless no-op.
      this._onManagerState(
        deviceCfg.deviceId,
        manager.currentState,
        manager.getStatus(),
      );

      // Same reasoning as above, for two more data points found live to
      // have the same "only updated from specific admin-tab actions"
      // gap: availablePrograms/programOverride's states (only ever
      // written from the createProfile/deleteProfile/renameProfile/
      // clearAllData sendTo handlers - never at startup, so a device
      // with profiles already on disk showed an empty [] until one of
      // those actions happened to run) and needsFeedback (declared as a
      // data point but never written anywhere at all - the admin tab's
      // own "Lernkontrolle" badge computes its pending-cycle count
      // entirely client-side from getCycles(), so the data point never
      // reflected it). Both are now also re-synced after every finished
      // cycle and (for needsFeedback) after a cycle is confirmed/
      // corrected - see _onCycleFinished()/confirmCycle/correctCycle.
      await this._updateOverrideStates(deviceCfg.deviceId, manager);
      await this._updateNeedsFeedback(deviceCfg.deviceId, manager);
      // Heals a cycle that was corrected before correcting kept these in sync
      await this._syncLastCycle(deviceCfg.deviceId, manager);
    }

    this.setState("info.connection", true, true);
    this.log.info(
      `LaundryLens ready – ${Object.keys(this.managers).length} device(s)`,
    );
  }

  async onUnload(callback) {
    try {
      for (const mgr of Object.values(this.managers)) {
        await mgr.stop();
      }
    } catch (_e) {
      /* ignore */
    }
    callback();
  }

  onStateChange(id, state) {
    if (!state) {
      return;
    }

    // Our own writable states (programOverride, forceFinish)
    if (!state.ack) {
      // Which device?
      for (const [deviceId, mgr] of Object.entries(this.managers)) {
        if (id === `${this.namespace}.${deviceId}.programOverride`) {
          this._handleProgramOverride(deviceId, mgr, state.val);
          this.setState(`${deviceId}.programOverride`, state.val, true);
          return;
        }
        if (id === `${this.namespace}.${deviceId}.forceFinish`) {
          if (state.val === true) {
            this._handleForceFinish(deviceId, mgr);
            this.setState(`${deviceId}.forceFinish`, false, true);
          }
          return;
        }
        if (id === `${this.namespace}.${deviceId}.feedbackConfirm`) {
          if (state.val === true) {
            this._handleFeedbackConfirm(deviceId, mgr).catch((err) =>
              this.log.error(`${deviceId}: feedbackConfirm: ${err.message}`),
            );
            this.setState(`${deviceId}.feedbackConfirm`, false, true);
          }
          return;
        }
        if (id === `${this.namespace}.${deviceId}.feedbackCorrectProgram`) {
          if (state.val) {
            this._handleFeedbackCorrectProgram(deviceId, mgr, state.val).catch(
              (err) =>
                this.log.error(
                  `${deviceId}: feedbackCorrectProgram: ${err.message}`,
                ),
            );
          }
          this.setState(`${deviceId}.feedbackCorrectProgram`, "", true);
          return;
        }
        if (id === `${this.namespace}.${deviceId}.feedbackDelete`) {
          if (state.val === true) {
            this._handleFeedbackDelete(deviceId, mgr).catch((err) =>
              this.log.error(`${deviceId}: feedbackDelete: ${err.message}`),
            );
            this.setState(`${deviceId}.feedbackDelete`, false, true);
          }
          return;
        }
      }
    }

    // Foreign states (power sensor) – ack is deliberately NOT checked:
    // many user scripts (especially 0_userdata.0.*) set their values without
    // ack:true, such a value would otherwise be completely invisible to the adapter.
    const deviceId = this.sensorToDevice[id];
    if (!deviceId) {
      return;
    }
    const mgr = this.managers[deviceId];
    if (!mgr) {
      return;
    }
    const watts =
      typeof state.val === "number" ? state.val : parseFloat(state.val);
    if (isNaN(watts)) {
      return;
    }
    mgr.processPowerReading(watts, state.ts || Date.now());
  }

  _handleProgramOverride(deviceId, mgr, val) {
    const devCfg = this._getDeviceConfig().find((d) => d.deviceId === deviceId);
    const devName = devCfg ? devCfg.name : deviceId;

    if (!val || val === "auto" || val === "") {
      // Automatic – reset
      mgr._overrideActive = false;
      mgr._revertToDetecting();
      this.log.info(`${devName}: program override: automatic`);
      // Reset notifState so the next detection sends again
      if (this._notifState && this._notifState[deviceId]) {
        this._notifState[deviceId].lastFinishTime = null;
        this._notifState[deviceId].lastSentAt = null;
      }
    } else {
      // Set manual program
      const profile = mgr.profileStore
        .getAllProfiles()
        .find((p) => p.name === val);
      if (profile) {
        mgr._overrideActive = true;
        mgr.currentProgram = { id: profile.id, name: profile.name };
        mgr.confidence = 1.0;

        const avgDuration =
          profile.durationHistory && profile.durationHistory.length > 0
            ? profile.durationHistory.reduce((s, v) => s + v, 0) /
              profile.durationHistory.length
            : profile.durationMs;

        if (!mgr.cycleStartTime) {
          mgr.cycleStartTime = Date.now();
        }

        profile._overrideDuration = avgDuration;
        mgr.detector.setExpectedDuration(avgDuration);
        mgr._lockedRemaining = null;

        if (typeof mgr.callbacks.onProgramChange === "function") {
          mgr.callbacks.onProgramChange(profile.name, 0.95);
        }

        const remainingMin = Math.round(
          (avgDuration - (Date.now() - mgr.cycleStartTime)) / 60000,
        );
        this.log.info(
          `${devName}: program override: "${val}", avg ${Math.round(avgDuration / 60000)} min, ~${remainingMin} min remaining`,
        );

        // Send update message immediately (override = user set it manually)
        // Reset lastFinishTime so it sends right away
        if (this._notifState && this._notifState[deviceId]) {
          this._notifState[deviceId].lastFinishTime = null;
          this._notifState[deviceId].lastSentAt = null;
        }
        this._sendUpdateNotification(deviceId, false).catch(() => {});
      } else {
        this.log.warn(`${devName}: program override: "${val}" not found`);
      }
    }
  }

  _handleForceFinish(deviceId, mgr) {
    const devCfg = this._getDeviceConfig().find((d) => d.deviceId === deviceId);
    this.log.info(`${devCfg ? devCfg.name : deviceId}: cycle end forced`);
    // Direkt onCycleFinished aufrufen
    mgr.detector._stopWatchdog();
    mgr._onDetectorState("off", {
      timestamp: Date.now(),
      accumulatedEnergy: mgr.detector.accumulatedEnergy || 0,
    });
    mgr.detector.reset();
  }

  // Returns the oldest cycle still needing feedback for this device, or
  // null if there isn't one - the single target the three feedback*
  // writable data points below act on, same cycle _updateNeedsFeedback()
  // exposes via feedbackCycleId/feedbackProgram/etc.
  _oldestPendingCycle(mgr) {
    const open = mgr
      .getCycleHistory()
      .filter((c) => !c.confirmed)
      .sort((a, b) => a.startTime - b.startTime);
    return open[0] || null;
  }

  // VIS-friendly equivalent of the admin tab's confirmCycle sendTo
  // handler (see onMessage() below), acting on the oldest pending cycle.
  async _handleFeedbackConfirm(deviceId, mgr) {
    const cycle = this._oldestPendingCycle(mgr);
    if (!cycle) {
      return;
    }
    cycle.confirmed = true;
    if (cycle.profileId) {
      mgr.profileStore.learnFromCycle(cycle.profileId, [], cycle.durationMs);
      await mgr.profileStore.save();
    }
    await mgr._saveState();
    await this._updateNeedsFeedback(deviceId, mgr);
  }

  // VIS-friendly equivalent of correctCycle, resolving the written
  // program name back to a profile id the way programOverride's own
  // handler (_handleProgramOverride) already does.
  async _handleFeedbackCorrectProgram(deviceId, mgr, programName) {
    const cycle = this._oldestPendingCycle(mgr);
    if (!cycle) {
      return;
    }
    const profile = mgr.profileStore
      .getAllProfiles()
      .find((p) => p.name === programName);
    if (!profile) {
      this.log.warn(
        `${deviceId}: feedbackCorrectProgram: unknown program "${programName}"`,
      );
      return;
    }
    cycle.matchedProfile = profile.name;
    cycle.profileId = profile.id;
    cycle.confirmed = true;
    cycle.corrected = true;
    mgr.refreshCycleAppliance(cycle);
    const traceForLearn = mgr.getTrace(cycle.id);
    const tracePoints = traceForLearn
      ? traceForLearn.points.map((p) => ({ ts: p.ts, watts: p.watts }))
      : [];
    mgr.profileStore.learnFromCycle(profile.id, tracePoints, cycle.durationMs);
    await mgr.profileStore.save();
    await mgr._saveState();
    await this._updateNeedsFeedback(deviceId, mgr);
    await this._updateOverrideStates(deviceId, mgr);
    await this._syncLastCycle(deviceId, mgr);
  }

  // VIS-friendly equivalent of deleteCycle, discarding the oldest
  // pending cycle without confirming or correcting it.
  async _handleFeedbackDelete(deviceId, mgr) {
    const cycle = this._oldestPendingCycle(mgr);
    if (!cycle) {
      return;
    }
    const idx = mgr.cycleHistory.findIndex((c) => c.id === cycle.id);
    if (idx === -1) {
      return;
    }
    mgr.cycleHistory.splice(idx, 1);
    mgr.traceStore.deleteTrace(cycle.id);
    await mgr._saveState();
    await mgr.traceStore.save();
    await this._updateNeedsFeedback(deviceId, mgr);
  }

  async onMessage(obj) {
    if (!obj || !obj.command) {
      return;
    }
    const respond = (r) =>
      obj.callback && this.sendTo(obj.from, obj.command, r, obj.callback);

    try {
      switch (obj.command) {
        case "getDevices": {
          respond({ ok: true, devices: this._getDeviceConfig() });
          break;
        }

        // The list of the device field in the settings of the devices tile.
        // The field is a jsonConfig selectSendTo, which expects a plain array.
        case "getDeviceOptions": {
          respond(
            this._getDeviceConfig().map((device) => ({
              value: `${this.namespace}.${device.deviceId}`,
              label: device.name,
              // The name of a device is no key of the translations
              noTranslation: true,
            })),
          );
          break;
        }

        case "getProfiles": {
          const mgr = this._mgr(obj.message);
          if (!mgr) {
            return respond({ error: "Device not found" });
          }
          respond({ ok: true, profiles: mgr.getProfiles() });
          break;
        }

        case "createProfile": {
          const { name, durationMin, appliance } = obj.message || {};
          const mgr = this._mgr(obj.message);
          if (!mgr) {
            return respond({ error: "Device not found" });
          }
          if (!name) {
            return respond({ error: "Name missing" });
          }
          const pid = mgr.profileStore.createManualProfile(
            name,
            (durationMin || 60) * 60_000,
            mgr.programTypeFor(appliance),
          );
          await mgr.profileStore.save();
          // Update the programOverride dropdown
          await this._updateOverrideStates(obj.message.deviceId, mgr);
          respond({ ok: true, profileId: pid });
          break;
        }

        case "deleteProfile": {
          const { profileId } = obj.message || {};
          const mgr = this._mgr(obj.message);
          if (!mgr) {
            return respond({ error: "Device not found" });
          }
          const ok = mgr.profileStore.deleteProfile(profileId);
          if (ok) {
            await mgr.profileStore.save();
            await this._updateOverrideStates(obj.message.deviceId, mgr);
          }
          respond({ ok });
          break;
        }

        case "renameProfile": {
          const { profileId, name } = obj.message || {};
          const mgr = this._mgr(obj.message);
          if (!mgr) {
            return respond({ error: "Device not found" });
          }
          const p = mgr.profileStore.getProfile(profileId);
          if (!p) {
            return respond({ error: "Program not found" });
          }
          p.name = name;
          await mgr.profileStore.save();
          await this._updateOverrideStates(obj.message.deviceId, mgr);
          respond({ ok: true });
          break;
        }

        case "setProgramAppliance": {
          const { profileId, appliance } = obj.message || {};
          const mgr = this._mgr(obj.message);
          if (!mgr) {
            return respond({ error: "Device not found" });
          }
          if (
            !mgr.isSharedPlug() ||
            !SHARED_PLUG_APPLIANCES.includes(appliance)
          ) {
            return respond({ error: "Invalid machine" });
          }
          if (!mgr.setProgramAppliance(profileId, appliance)) {
            return respond({ error: "Program not found" });
          }
          await mgr.profileStore.save();
          await mgr._saveState();
          respond({ ok: true });
          break;
        }

        case "getCycleHistory": {
          const mgr = this._mgr(obj.message);
          if (!mgr) {
            return respond({ error: "Device not found" });
          }
          respond({ ok: true, cycles: mgr.getCycleHistory() });
          break;
        }

        case "confirmCycle": {
          const { cycleId } = obj.message || {};
          const mgr = this._mgr(obj.message);
          if (!mgr) {
            return respond({ error: "Device not found" });
          }
          const cycle = mgr.getCycleHistory().find((c) => c.id === cycleId);
          if (!cycle) {
            return respond({ error: "Cycle not found" });
          }
          cycle.confirmed = true;
          if (cycle.profileId) {
            mgr.profileStore.learnFromCycle(
              cycle.profileId,
              [],
              cycle.durationMs,
            );
            await mgr.profileStore.save();
          }
          await this._updateNeedsFeedback(obj.message.deviceId, mgr);
          respond({ ok: true });
          break;
        }

        case "correctCycle": {
          const { cycleId, profileId } = obj.message || {};
          const mgr = this._mgr(obj.message);
          if (!mgr) {
            return respond({ error: "Device not found" });
          }
          const cycle = mgr.getCycleHistory().find((c) => c.id === cycleId);
          if (!cycle) {
            return respond({ error: "Cycle not found" });
          }
          const profile = mgr.profileStore.getProfile(profileId);
          if (!profile) {
            return respond({ error: "Program not found" });
          }
          cycle.matchedProfile = profile.name;
          cycle.profileId = profileId;
          cycle.confirmed = true;
          cycle.corrected = true;
          mgr.refreshCycleAppliance(cycle);
          // Get trace for learning, if available
          const traceForLearn = mgr.getTrace(cycleId);
          const tracePoints = traceForLearn
            ? traceForLearn.points.map((p) => ({ ts: p.ts, watts: p.watts }))
            : [];
          mgr.profileStore.learnFromCycle(
            profileId,
            tracePoints,
            cycle.durationMs,
          );
          await mgr.profileStore.save();
          await mgr._saveState(); // Persist the cycle change
          await this._updateNeedsFeedback(obj.message.deviceId, mgr);
          await this._updateOverrideStates(obj.message.deviceId, mgr);
          await this._syncLastCycle(obj.message.deviceId, mgr);
          respond({ ok: true });
          break;
        }

        case "getStatus": {
          const mgr = this._mgr(obj.message);
          if (!mgr) {
            return respond({ error: "Device not found" });
          }
          respond({ ok: true, status: mgr.getStatus() });
          break;
        }

        case "getTrace": {
          const { cycleId } = obj.message || {};
          const mgr = this._mgr(obj.message);
          if (!mgr) {
            return respond({ error: "Device not found" });
          }
          const trace = mgr.getTrace(cycleId);
          if (trace) {
            const cyc = mgr.getCycleHistory().find((cy) => cy.id === cycleId);
            trace.phaseHistory =
              (cyc && cyc.phaseHistory) || mgr._phaseHistory || [];
          }
          respond(
            trace ? { ok: true, trace } : { error: "No trace available" },
          );
          break;
        }

        case "trimTrace": {
          const { cycleId, newStartTs, newEndTs } = obj.message || {};
          const mgr = this._mgr(obj.message);
          if (!mgr) {
            return respond({ error: "Device not found" });
          }
          const result = mgr.trimCycle(cycleId, newStartTs, newEndTs);
          if (!result) {
            return respond({ error: "Trim failed" });
          }
          await mgr._saveState();
          await mgr.traceStore.save();
          respond({ ok: true, trace: result });
          break;
        }

        case "splitTrace": {
          const { cycleId, splitTs } = obj.message || {};
          this.log.info(`splitTrace: cycleId=${cycleId} splitTs=${splitTs}`);
          const mgr = this._mgr(obj.message);
          if (!mgr) {
            return respond({ error: "Device not found" });
          }
          const result = mgr.splitCycle(cycleId, splitTs);
          if (!result) {
            return respond({ error: "Split failed" });
          }
          await mgr._saveState();
          await mgr.traceStore.save();
          respond({ ok: true, id1: result.id1, id2: result.id2 });
          break;
        }

        case "mergeCycles": {
          const { cycleIds } = obj.message || {};
          const mgr = this._mgr(obj.message);
          if (!mgr) {
            return respond({ error: "Device not found" });
          }
          const result = mgr.mergeCycles(cycleIds);
          if (result.error) {
            return respond({ error: result.error });
          }
          await mgr._saveState();
          await mgr.traceStore.save();
          await this._updateNeedsFeedback(obj.message.deviceId, mgr);
          respond({ ok: true, cycleId: result.cycle.id });
          break;
        }

        case "getAntiKnitter": {
          const mgr = this._mgr(obj.message);
          if (!mgr) {
            return respond({ error: "Device not found" });
          }
          const ak = mgr.profileStore.getAntiKnitter();
          respond({ ok: true, antiKnitter: ak || null });
          break;
        }

        case "clearAntiKnitter": {
          const mgr = this._mgr(obj.message);
          if (!mgr) {
            return respond({ error: "Device not found" });
          }
          await mgr.profileStore.clearAntiKnitter();
          mgr.clearAntiKnitterConfig();
          const akClearDevCfg = this._getDeviceConfig().find(
            (d) => d.deviceId === obj.message.deviceId,
          );
          const akClearDevName = akClearDevCfg
            ? akClearDevCfg.name
            : obj.message.deviceId;
          this.log.info(`${akClearDevName}: anti-crease pattern deleted`);
          respond({ ok: true });
          break;
        }

        case "setAntiKnitter": {
          const { cycleId } = obj.message || {};
          const mgr = this._mgr(obj.message);
          if (!mgr) {
            return respond({ error: "Device not found" });
          }
          const cycle = mgr.getCycleHistory().find((c) => c.id === cycleId);
          if (!cycle) {
            return respond({ error: "Cycle not found" });
          }
          const trace = mgr.getTrace(cycleId);
          if (!trace) {
            return respond({ error: "No trace available" });
          }

          // Compute the median of the spikes (more robust against outliers than max)
          const wattsAbove10 = trace.points
            .map((p) => p.watts)
            .filter((w) => w > 10)
            .sort((a, b) => a - b);
          const medianWatts =
            wattsAbove10.length > 0
              ? wattsAbove10[Math.floor(wattsAbove10.length * 0.85)] // 85. Perzentil
              : Math.max(...trace.points.map((p) => p.watts));
          const maxWatts = medianWatts;

          const durationMs = cycle.durationMs || 0;
          const durationMin = Math.round(durationMs / 60000);
          // Als __antiKnitter__ im ProfileStore speichern
          await mgr.profileStore.setAntiKnitter({ maxWatts, durationMs });
          // Update the adapter-internal configuration
          mgr.setAntiKnitterConfig({ maxWatts, durationMs });
          // Tag cycle as anti-crease
          cycle.isAntiKnitter = true;
          // Stored as a plain, language-neutral marker (never displayed
          // directly) - the admin tab translates it at display time via
          // the "Anti-crease" i18n key, the same way "Unknown" is handled.
          cycle.matchedProfile = "Anti-crease";
          cycle.confirmed = true;
          await mgr._saveState();
          const akDevCfg = this._getDeviceConfig().find(
            (d) => d.deviceId === obj.message.deviceId,
          );
          const akDevName = akDevCfg ? akDevCfg.name : obj.message.deviceId;
          this.log.info(
            `${akDevName}: anti-crease pattern learned: ${durationMin} min, 85th percentile ${Math.round(maxWatts)}W`,
          );
          // The saved pattern's lock-out protection only takes effect once
          // "ignoreAntiKnitter" is switched off for this device - let the
          // frontend know so it can nudge the user, since leaving it on
          // (the default, needed to record a pattern in the first place)
          // silently means the pattern is not actually used afterward.
          const stillIgnoring = !akDevCfg || akDevCfg.ignoreAntiKnitter;
          respond({
            ok: true,
            maxWatts,
            durationMin,
            stillIgnoring,
          });
          break;
        }

        case "createProfileFromTrace": {
          const { cycleId, name, appliance } = obj.message || {};
          const mgr = this._mgr(obj.message);
          if (!mgr) {
            return respond({ error: "Device not found" });
          }
          const trace = mgr.getTrace(cycleId);
          if (!trace) {
            return respond({ error: "No trace available" });
          }
          const rawTrace = trace.points.map((p) => ({
            ts: p.ts,
            watts: p.watts,
          }));
          const pid = mgr.profileStore.createProfile(
            name || "Neues Profil",
            rawTrace,
            mgr.programTypeFor(appliance),
          );
          await mgr.profileStore.save();
          await this._updateOverrideStates(obj.message.deviceId, mgr);
          respond({ ok: true, profileId: pid });
          break;
        }

        case "getSuggestedSettings": {
          const mgr = this._mgr(obj.message);
          if (!mgr) {
            return respond({ error: "Device not found" });
          }
          respond({ ok: true, settings: mgr.getSuggestedSettings() });
          break;
        }

        case "dismissSuggestion": {
          const mgr = this._mgr(obj.message);
          if (!mgr) {
            return respond({ error: "Device not found" });
          }
          const { field } = obj.message || {};
          if (!field) {
            return respond({ error: "field missing" });
          }
          await mgr.dismissSuggestion(field);
          respond({ ok: true, settings: mgr.getSuggestedSettings() });
          break;
        }

        case "deleteCycle": {
          const { cycleId } = obj.message || {};
          const mgr = this._mgr(obj.message);
          if (!mgr) {
            return respond({ error: "Device not found" });
          }
          const idx = mgr.cycleHistory.findIndex((c) => c.id === cycleId);
          if (idx === -1) {
            return respond({ error: "Cycle not found" });
          }
          mgr.cycleHistory.splice(idx, 1);
          // Delete trace if present
          mgr.traceStore.deleteTrace(cycleId);
          await mgr._saveState();
          await mgr.traceStore.save();
          // Deleting a cycle - even an unconfirmed one, without ever
          // confirming/correcting it first - changes whether any cycle
          // still needs feedback, exactly like confirming one does.
          await this._updateNeedsFeedback(obj.message.deviceId, mgr);
          respond({ ok: true });
          break;
        }

        case "clearAllData": {
          const mgr = this._mgr(obj.message);
          if (!mgr) {
            return respond({ error: "Device not found" });
          }
          mgr.profileStore.profiles = {};
          mgr.cycleHistory = [];
          mgr.traceStore.traces = {};
          await Promise.all([
            mgr.profileStore.save(),
            mgr.traceStore.save(),
            mgr._saveState(),
          ]);
          await this._updateOverrideStates(obj.message.deviceId, mgr);
          await this._updateNeedsFeedback(obj.message.deviceId, mgr);
          respond({ ok: true });
          break;
        }

        case "importConfig": {
          const { data } = obj.message || {};
          const mgr = this._mgr(obj.message);
          if (!mgr) {
            return respond({ error: "Device not found" });
          }
          if (!data || !data.profiles) {
            return respond({ error: "Invalid data" });
          }

          for (const p of data.profiles) {
            mgr.profileStore.profiles[p.id] = p;
          }
          await mgr.profileStore.save();

          let importedCycles = 0;
          if (Array.isArray(data.cycles)) {
            mgr.cycleHistory = data.cycles;
            importedCycles = data.cycles.length;
          }

          let importedTraces = 0;
          if (data.traces && typeof data.traces === "object") {
            mgr.traceStore.traces = data.traces;
            await mgr.traceStore.save();
            importedTraces = Object.keys(data.traces).length;
          }

          // The notification settings of the export, for the device it is imported into
          let importedNotify = false;
          if (
            data.notify &&
            typeof data.notify === "object" &&
            !Array.isArray(data.notify)
          ) {
            await this.writeFileAsync(
              `laundrylens.${this.instance}.files`,
              `notify_${mgr.config.deviceId}.json`,
              JSON.stringify(data.notify, null, 2),
            );
            importedNotify = true;
          }

          // Imported data can add profiles and/or replace cycleHistory
          // wholesale - same as any other action that changes either.
          await this._updateOverrideStates(obj.message.deviceId, mgr);
          await this._updateNeedsFeedback(obj.message.deviceId, mgr);

          respond({
            ok: true,
            imported: data.profiles.length,
            importedCycles,
            importedTraces,
            importedNotify,
          });
          break;
        }

        case "exportConfig": {
          const mgr = this._mgr(obj.message);
          if (!mgr) {
            return respond({ error: "Device not found" });
          }
          // The notification settings are a file of their own, which does not exist before they are saved
          let notify = null;
          try {
            const raw = await this.readFileAsync(
              `laundrylens.${this.instance}.files`,
              `notify_${mgr.config.deviceId}.json`,
            );
            notify = raw && raw.file ? JSON.parse(raw.file) : null;
          } catch {
            notify = null;
          }
          respond({
            ok: true,
            export: {
              deviceId: obj.message.deviceId,
              profiles: mgr.getProfiles(),
              cycles: mgr.getCycleHistory(),
              traces: mgr.traceStore.traces,
              currentProgram: mgr.currentProgram || null,
              notify,
              formatVersion: 2,
              exportedAt: new Date().toISOString(),
            },
          });
          break;
        }

        // ── Benachrichtigungen ────────────────────────────
        case "sendNotification": {
          const { adapter: notifAdapter, target, message } = obj.message || {};
          if (!notifAdapter || !message) {
            return respond({ error: "adapter and message required" });
          }
          try {
            const payload = this._buildNotifyPayload(
              notifAdapter,
              target,
              message,
              "LaundryLens Test",
            );
            await this.sendToAsync(notifAdapter, payload);
            respond({ ok: true });
          } catch (err) {
            respond({ error: err.message });
          }
          break;
        }

        case "getNotifAdapters": {
          // Find available notification adapters
          try {
            const objs = await this.getObjectViewAsync("system", "instance", {
              startkey: "system.adapter.",
              endkey: "system.adapter.\u9999",
            });
            const notifAdapters = [
              "telegram",
              "pushover",
              "signal-cbots",
              "whatsapp-cmb",
              "matrix-org",
              "notify-my-android",
              "prowl",
              "email",
            ];
            const found = [];
            for (const item of objs?.rows || []) {
              const id = item.id.replace("system.adapter.", "");
              if (notifAdapters.some((n) => id.startsWith(n))) {
                found.push({ id, name: item.value?.common?.name || id });
              }
            }
            respond({ ok: true, adapters: found });
          } catch {
            respond({ ok: true, adapters: [] });
          }
          break;
        }

        case "getTelegramUsers": {
          const { instance: tgInstance } = obj.message || {};
          if (!tgInstance) {
            return respond({ ok: true, users: [] });
          }
          try {
            // Users are a state (JSON string), not an object
            const userState = await this.getForeignStateAsync(
              `${tgInstance}.communicate.users`,
            );
            let users = [];
            if (userState && userState.val) {
              const parsed =
                typeof userState.val === "string"
                  ? JSON.parse(userState.val)
                  : userState.val;
              users = Object.entries(parsed).map(([id, u]) => ({
                id,
                name: u.firstName || u.userName || String(id),
              }));
            }
            respond({ ok: true, users });
          } catch (e) {
            this.log.warn(`getTelegramUsers error: ${e.message}`);
            respond({ ok: true, users: [] });
          }
          break;
        }

        case "saveNotifyConfig": {
          // Save notification settings per device
          const { deviceId, config: notifConfig } = obj.message || {};
          if (!deviceId) {
            return respond({ error: "deviceId missing" });
          }
          try {
            await this.writeFileAsync(
              `laundrylens.${this.instance}.files`,
              `notify_${deviceId}.json`,
              JSON.stringify(notifConfig, null, 2),
            );
            respond({ ok: true });
          } catch (err) {
            respond({ error: err.message });
          }
          break;
        }

        case "getNotifyConfig": {
          const { deviceId } = obj.message || {};
          if (!deviceId) {
            return respond({ error: "deviceId missing" });
          }
          try {
            const raw = await this.readFileAsync(
              `laundrylens.${this.instance}.files`,
              `notify_${deviceId}.json`,
            );
            respond({
              ok: true,
              config: raw && raw.file ? JSON.parse(raw.file) : null,
            });
          } catch {
            respond({ ok: true, config: null });
          }
          break;
        }

        // ── Program override ─────────────────────────────
        case "setProgramOverride": {
          const { deviceId, program } = obj.message || {};
          const mgr = this._mgr(obj.message);
          if (!mgr) {
            return respond({ error: "Device not found" });
          }
          this._handleProgramOverride(deviceId, mgr, program);
          await this.setStateAsync(
            `${deviceId}.programOverride`,
            program || "auto",
            true,
          );
          respond({ ok: true });
          break;
        }

        case "forceFinish": {
          const { deviceId } = obj.message || {};
          const mgr = this._mgr(obj.message);
          if (!mgr) {
            return respond({ error: "Device not found" });
          }
          this._handleForceFinish(deviceId, mgr);
          respond({ ok: true });
          break;
        }

        default:
          respond({ error: "Unknown command" });
      }
    } catch (err) {
      this.log.error(`sendTo [${obj.command}]: ${err.message}`);
      respond({ error: err.message });
    }
  }

  // ── Update override data point ────────────────────────
  async _updateOverrideStates(deviceId, mgr) {
    const profiles = mgr.getProfiles();
    const states = ["auto", ...profiles.map((p) => p.name)];
    // Update object with states
    await this.extendObjectAsync(`${deviceId}.programOverride`, {
      common: {
        states: states.reduce((o, s) => {
          o[s] = s;
          return o;
        }, {}),
      },
    });
    // Separate, read-only JSON data point for external dropdowns (e.g. VIS)
    // contains only the program names, without 'auto', since that isn't a real program
    this.setState(
      `${deviceId}.availablePrograms`,
      JSON.stringify(profiles.map((p) => p.name)),
      true,
    );
    // feedbackCorrectProgram's own dropdown - same program list, also
    // without 'auto' (correcting a past, already-finished cycle to
    // "automatic" makes no sense the way it does for programOverride)
    await this.extendObjectAsync(`${deviceId}.feedbackCorrectProgram`, {
      common: {
        states: profiles.reduce((o, p) => {
          o[p.name] = p.name;
          return o;
        }, {}),
      },
    });
  }

  // ── Update "feedback needed" indicator + VIS-friendly pending-
  // feedback data points ──────────────────────────────────
  // Mirrors the admin tab's review list and badge (src-admin/src/App.tsx)
  // exactly (cycles with !confirmed, oldest first) - that used to be
  // the only place this was ever computed, entirely client-side via
  // sendTo, which is why none of this was ever exposed as data points
  // that a VIS dashboard (or any other automation) could read or act
  // on directly.
  async _updateNeedsFeedback(deviceId, mgr) {
    const open = mgr
      .getCycleHistory()
      .filter((c) => !c.confirmed)
      .sort((a, b) => a.startTime - b.startTime);

    this.setState(`${deviceId}.needsFeedback`, open.length > 0, true);
    this.setState(`${deviceId}.pendingFeedbackCount`, open.length, true);
    this.setState(
      `${deviceId}.pendingFeedback`,
      JSON.stringify(
        open.map((c) => ({
          id: c.id,
          startTime: c.startTime,
          program: c.matchedProfile || "",
          durationMin: Math.round((c.durationMs || 0) / 60000),
          energyWh: Math.round((c.energyWh || 0) * 100) / 100,
          confidencePct: Math.round((c.confidence || 0) * 100),
        })),
      ),
      true,
    );

    // Convenience fields for the single oldest pending cycle - the one
    // feedbackConfirm/feedbackCorrectProgram/feedbackDelete act on - so
    // a simple VIS text/button widget doesn't need to parse the JSON
    // array above just to show "what am I confirming right now".
    const oldest = open[0];
    this.setState(`${deviceId}.feedbackCycleId`, oldest ? oldest.id : "", true);
    this.setState(
      `${deviceId}.feedbackProgram`,
      oldest ? oldest.matchedProfile || "" : "",
      true,
    );
    this.setState(
      `${deviceId}.feedbackDuration`,
      oldest ? Math.round((oldest.durationMs || 0) / 60000) : 0,
      true,
    );
    this.setState(
      `${deviceId}.feedbackEnergy`,
      oldest ? Math.round((oldest.energyWh || 0) * 100) / 100 : 0,
      true,
    );
    this.setState(
      `${deviceId}.feedbackConfidence`,
      oldest ? Math.round((oldest.confidence || 0) * 100) : 0,
      true,
    );
  }

  // ── Callbacks ────────────────────────────────────────────────
  _onManagerState(deviceId, state, status) {
    const prevState = this._lastState && this._lastState[deviceId];
    this._lastState = this._lastState || {};
    this._lastState[deviceId] = status.state;
    const lang =
      (this._deviceLangCache && this._deviceLangCache[deviceId]) || "en";
    const devCfgState = this._getDeviceConfig().find(
      (d) => d.deviceId === deviceId,
    );
    const noEmoji = devCfgState ? !!devCfgState.noEmoji : false;

    this.setState(`${deviceId}.state`, status.state, true);
    this.setState(
      `${deviceId}.stateText`,
      getStateText(status.state, this._notifTranslations, noEmoji),
      true,
    );
    this.setState(`${deviceId}.running`, status.running, true);
    this.setState(`${deviceId}.appliance`, status.appliance || "", true);

    // Keep confidence + program data point always up to date
    if (status.bestCandidate) {
      this.setState(
        `${deviceId}.confidence`,
        status.bestCandidate.confidence,
        true,
      );
      const bestCandidateProgram = `≈ ${status.bestCandidate.name}`;
      this.setState(`${deviceId}.program`, bestCandidateProgram, true);
      this.setState(
        `${deviceId}.programText`,
        getProgramText(bestCandidateProgram, this._notifTranslations),
        true,
      );
    } else if (status.program && status.program !== "detecting...") {
      // Already set by _onProgram, but kept as a safety net
    } else if (status.state === "off") {
      this.setState(`${deviceId}.program`, "", true);
      this.setState(`${deviceId}.programText`, "", true);
      this.setState(`${deviceId}.confidence`, 0, true);
    }

    // Write phase as data point (without emoji)
    // Only show phase while the device is actively running
    if (status.phase && status.state === "running") {
      const phaseKey = status.phase
        .replace(/^[\u{1F300}-\u{1FFFF}\u{2600}-\u{27BF}]\s*/u, "")
        .trim();
      this.setState(`${deviceId}.phase`, phaseKey, true);
      this.setState(
        `${deviceId}.phaseText`,
        getPhaseText(phaseKey, lang, noEmoji),
        true,
      );
    } else if (
      !status.phase ||
      status.state === "off" ||
      status.state === "ending"
    ) {
      this.setState(`${deviceId}.phase`, "", true);
      this.setState(`${deviceId}.phaseText`, "", true);
    }

    // Send start notification on transition to running
    if (status.state === "running" && prevState === "starting") {
      // Reset the lock so the first update can be sent
      if (this._notifState && this._notifState[deviceId]) {
        this._notifState[deviceId].lastSentAt = 0;
      }
      this.setState(`${deviceId}.lastUpdateSent`, 0, true);
      this._sendStartNotification(deviceId).catch(() => {});
    }
  }

  _onProgram(deviceId, program, confidence) {
    const prevProgram = this._lastProgram && this._lastProgram[deviceId];
    this._lastProgram = this._lastProgram || {};
    this._lastProgram[deviceId] = program;

    this.setState(`${deviceId}.program`, program, true);
    this.setState(
      `${deviceId}.programText`,
      getProgramText(program, this._notifTranslations),
      true,
    );
    this.setState(`${deviceId}.confidence`, Math.round(confidence * 100), true);
    // On a shared plug, the program is what tells which machine is running
    const programMgr = this.managers[deviceId];
    if (programMgr) {
      this.setState(
        `${deviceId}.appliance`,
        programMgr.getApplianceType() || "",
        true,
      );
    }

    // Update message on transition detecting → program:
    // - With notifyOnProbable: from matchThreshold
    // - Otherwise: from autoConfirmThreshold
    // - If an update was already sent before: only on a significant time change
    const devCfgProg = this._getDeviceConfig().find(
      (d) => d.deviceId === deviceId,
    );
    const autoConfPct = devCfgProg ? devCfgProg.autoConfirmThreshold || 85 : 85;
    const matchThreshPct = devCfgProg ? devCfgProg.matchThreshold || 55 : 55;
    const notifyOnProb = devCfgProg ? !!devCfgProg.notifyOnProbable : false;
    const notifyThresh = notifyOnProb ? matchThreshPct : autoConfPct;

    if (
      program &&
      program !== "detecting..." &&
      prevProgram === "detecting..." &&
      confidence * 100 >= notifyThresh
    ) {
      // Always with a time-difference check - prevents spam from fluctuating confidence
      // On the very first update (lastFinishTime=null) only the 60s _onTimeThrottle applies
      this._sendUpdateNotification(deviceId, true).catch(() => {});
    }
  }

  // elapsedTime is purely Date.now() - cycleStartTime - meaningful and
  // available from the moment RUNNING starts, with no actual dependency
  // on whether a program has been detected yet. Called both from
  // onTimeUpdate()'s "no program detected" early-return branch and from
  // _onTime()'s normal path, so it keeps ticking up throughout the
  // entire "detecting..." period instead of only once a program is
  // confirmed - found live (reported stuck at a stale value, e.g. left
  // over from a previous, longer cycle, until recognition caught up).
  _updateElapsedTime(deviceId) {
    const mgr = this.managers[deviceId];
    if (mgr && mgr.cycleStartTime) {
      const elapsedSec = Math.round((Date.now() - mgr.cycleStartTime) / 1000);
      this.setState(`${deviceId}.elapsedTime`, elapsedSec, true);
    }
  }

  _onTime(
    deviceId,
    remainingSeconds,
    totalSeconds,
    progressPct,
    forceWrite = false,
  ) {
    // Phase bei jedem Tick schreiben
    const mgrPh = this.managers[deviceId];
    if (mgrPh) {
      const st = mgrPh.getStatus();
      if (st && st.phase) {
        const phaseKey = st.phase
          .replace(/^[\u{1F300}-\u{1FFFF}\u{2600}-\u{27BF}]\s*/u, "")
          .trim();
        this.setState(`${deviceId}.phase`, phaseKey, true);
        // phaseText was only ever written in _onManagerState() - which
        // only fires on actual state transitions (off/starting/running/
        // paused/ending), not on every phase change within a single
        // long "running" period. phase (above) was already correctly
        // updated on every tick, which is exactly why it could show a
        // newer phase (e.g. "dryer_drying") while phaseText stayed
        // frozen on an older one from earlier in the same cycle (e.g.
        // "Aufheizen"/heating) - found live.
        const devCfgTime = this._getDeviceConfig().find(
          (d) => d.deviceId === deviceId,
        );
        const langTime =
          (this._deviceLangCache && this._deviceLangCache[deviceId]) || "en";
        const noEmojiTime = devCfgTime ? !!devCfgTime.noEmoji : false;
        this.setState(
          `${deviceId}.phaseText`,
          getPhaseText(phaseKey, langTime, noEmojiTime),
          true,
        );
      }
    }
    // Only check update messages every 60s AND only when a program is really recognized
    if (!this._onTimeThrottle) {
      this._onTimeThrottle = {};
    }
    const now = Date.now();
    const lastCheck = this._onTimeThrottle[deviceId] || 0;
    const mgrCheck = this.managers[deviceId];
    const programRecognized = mgrCheck && mgrCheck.currentProgram; // only a real program, not bestCandidate
    if (
      remainingSeconds > 15 &&
      progressPct > 0 &&
      programRecognized &&
      now - lastCheck >= 60000
    ) {
      this._onTimeThrottle[deviceId] = now;
      this._sendUpdateNotification(
        deviceId,
        true,
        remainingSeconds,
        progressPct,
      ).catch(() => {});
    }
    this.setState(`${deviceId}.timeRemaining`, remainingSeconds ?? 0, true);
    this._updateElapsedTime(deviceId);
    this.setState(`${deviceId}.totalDuration`, totalSeconds ?? 0, true);
    // Only overwrite progress if > 0 (prevents a reset if the profile
    // briefly doesn't match) - UNLESS forceWrite is set, which is how
    // the deliberate reset-to-0 call at cycle end (_onCycleFinished())
    // bypasses this guard. Without forceWrite, that reset call's
    // progressPct=0 was silently swallowed by this same guard, which is
    // exactly why cycleProgress stayed stuck at its last value (often
    // 100%, or a stale percentage carried over from the previous cycle)
    // after a cycle had already finished - found live.
    if (progressPct > 0 || forceWrite) {
      this.setState(`${deviceId}.cycleProgress`, progressPct, true);
    }
  }

  _writeLastCycle(deviceId, cycle) {
    this.setState(`${deviceId}.lastCycle`, JSON.stringify(cycle), true);
    this.setState(`${deviceId}.lastCycleProgram`, cycle.matchedProfile, true);
    this.setState(
      `${deviceId}.lastCycleDuration`,
      Math.round((cycle.durationMs || 0) / 60000),
      true,
    );
    this.setState(
      `${deviceId}.lastCycleEnergy`,
      Math.round((cycle.energyWh || 0) * 10) / 10,
      true,
    );
  }

  // A corrected cycle changes its program after _onCycleFinished() wrote the
  // lastCycle* data points. Writes only if the program differs: scripts may
  // react to these data points, and a restart alone must not look like a
  // newly finished cycle.
  async _syncLastCycle(deviceId, mgr) {
    const cycle = mgr.getCycleHistory()[0];
    if (!cycle) {
      return;
    }
    const state = await this.getStateAsync(`${deviceId}.lastCycleProgram`);
    if ((state?.val ?? null) !== (cycle.matchedProfile ?? null)) {
      this._writeLastCycle(deviceId, cycle);
    }
  }

  async _onCycleFinished(deviceId, cycle) {
    // Reset notification state
    if (this._notifState && this._notifState[deviceId]) {
      this._notifState[deviceId] = {};
    }
    // Store phaseHistory on the cycle - only if post-hoc didn't compute any phases
    const mgrPh = this.managers[deviceId];
    if (
      mgrPh &&
      mgrPh._phaseHistory &&
      mgrPh._phaseHistory.length > 0 &&
      !(cycle.phaseHistory && cycle.phaseHistory.length > 1)
    ) {
      cycle.phaseHistory = [...mgrPh._phaseHistory];
    }
    this._writeLastCycle(deviceId, cycle);
    this._onTime(deviceId, 0, 0, 0, true);

    // Reset the program override
    this.setState(`${deviceId}.programOverride`, "auto", true);

    if (mgrPh) {
      // A freshly finished cycle may be unconfirmed (needs feedback) and/or
      // may have caused profileStore.learnFromCycle() to auto-learn a brand
      // new program - both found live to otherwise only ever update from
      // specific admin-tab actions, never automatically here.
      await this._updateNeedsFeedback(deviceId, mgrPh);
      await this._updateOverrideStates(deviceId, mgrPh);
    }

    await this._switchOffAfterCycle(deviceId, cycle);

    // Send notification
    await this._sendNotification(deviceId, cycle);
  }

  /**
   * Writes false to the switch data point of the device when a cycle has ended,
   * e.g. to switch off the plug of a charger. Cycles that were too short to count
   * (status "interrupted") don't switch anything off.
   *
   * @param {string} deviceId  – device
   * @param {object} cycle  – the finished cycle
   */
  async _switchOffAfterCycle(deviceId, cycle) {
    const devCfg = this._getDeviceConfig().find((d) => d.deviceId === deviceId);
    if (!devCfg || !devCfg.switchId || cycle.status !== "completed") {
      return;
    }
    try {
      await this.setForeignStateAsync(devCfg.switchId, false, false);
      this.log.info(
        `${devCfg.name}: cycle ended, ${devCfg.switchId} set to false`,
      );
    } catch (e) {
      this.log.warn(
        `${devCfg.name}: could not switch off ${devCfg.switchId}: ${e.message}`,
      );
    }
  }

  async _sendUpdateNotification(
    deviceId,
    checkThreshold,
    remainingSec = 0,
    progressPct = 0,
  ) {
    const devCfgU = this._getDeviceConfig().find(
      (d) => d.deviceId === deviceId,
    );
    const devName = devCfgU ? devCfgU.name : deviceId;
    try {
      const mgr = this.managers[deviceId];
      if (!mgr) {
        return;
      }
      const activeProgram =
        mgr.currentProgram ||
        (mgr._bestCandidate && mgr._bestCandidate.confidence >= 0.5
          ? mgr._bestCandidate
          : null);
      if (!activeProgram) {
        return;
      }

      const raw = await this.readFileAsync(
        `laundrylens.${this.instance}.files`,
        `notify_${deviceId}.json`,
      );
      if (!raw || !raw.file) {
        return;
      }
      const cfg = JSON.parse(raw.file);
      if (!cfg || !cfg.adapter || !cfg.updateEnabled) {
        return;
      }

      if (!this._notifState) {
        this._notifState = {};
      }
      const state = this._notifState[deviceId] || {};
      this._notifState[deviceId] = state;

      // No update while the program hasn't been detected yet
      const programName2 = activeProgram.name || activeProgram;
      if (!programName2 || programName2 === "detecting...") {
        return;
      }

      if (!remainingSec) {
        remainingSec = mgr._lockedRemaining ? mgr._lockedRemaining / 1000 : 0;
      }
      if (remainingSec <= 0) {
        return;
      }

      const now2 = Date.now();
      const newFinishTime = now2 + remainingSec * 1000;

      // progressPct berechnen
      if (mgr.cycleStartTime) {
        const activeProf = mgr.currentProgram
          ? mgr.profileStore.getProfile(mgr.currentProgram.id)
          : mgr._bestCandidate && mgr._bestCandidate.confidence >= 0.5
            ? mgr.profileStore.getProfile(mgr._bestCandidate.id)
            : null;
        if (activeProf && activeProf.durationMs) {
          const elapsed = now2 - mgr.cycleStartTime;
          progressPct = Math.min(
            99,
            Math.round((elapsed / activeProf.durationMs) * 100),
          );
        }
      }

      // ── Throttle-Logik ────────────────────────────────────────────
      // checkThreshold=false -> comes from _onProgram (first program trigger) -> always send
      // checkThreshold=true  -> comes from _onTime (every minute) -> strictly throttled
      if (checkThreshold) {
        // Einstellbare Schwellen aus Notify-Config
        const MIN_MS = (cfg.updateIntervalMin || 20) * 60 * 1000;
        const nearEndPct = cfg.updateNearEndPct || 85;
        const nearEndDiffPct = cfg.updateNearEndDiffPct || 50;
        const nearEndDiffMin = cfg.updateNearEndDiffMin || 10;

        if (state.lastSentAt && now2 - state.lastSentAt < MIN_MS) {
          // Exception: near-done + deviation ≥X% AND ≥Y min
          if (progressPct >= nearEndPct && state.lastFinishTime) {
            const diffMin =
              Math.abs(newFinishTime - state.lastFinishTime) / 60000;
            const oldRemMin = (state.lastFinishTime - now2) / 60000;
            const diffPct = oldRemMin > 0 ? (diffMin / oldRemMin) * 100 : 0;
            if (!(diffMin >= nearEndDiffMin && diffPct >= nearEndDiffPct)) {
              return;
            }
          } else {
            return;
          }
        }

        // The finish time must have changed significantly (only if already sent once)
        if (state.lastFinishTime) {
          const diffMin =
            Math.abs(newFinishTime - state.lastFinishTime) / 60000;
          const baseThreshold =
            progressPct >= nearEndPct ? nearEndDiffMin : 15 + progressPct / 10;
          // Decaying threshold: the longer it's been since the last sent
          // update, the smaller the required deviation may be (waiting
          // beyond the normal base threshold automatically lowers the spam
          // risk, so the threshold can then decrease). Decreases by
          // 2 minutes per full 10 minutes beyond the minimum interval,
          // with a floor of 60% of the base threshold.
          const sinceLastMs = state.lastSentAt ? now2 - state.lastSentAt : 0;
          const overMinMs = Math.max(0, sinceLastMs - MIN_MS);
          const decaySteps = Math.floor(overMinMs / (10 * 60000));
          const decayedThreshold = Math.max(
            baseThreshold * 0.6,
            baseThreshold - decaySteps * 2,
          );
          const threshold =
            progressPct >= nearEndPct ? nearEndDiffMin : decayedThreshold;
          if (diffMin < threshold) {
            return;
          }
        }
        // Kein lastFinishTime → erstes Update → durchlassen
      }

      // ── SOFORT sperren vor allen awaits (verhindert Race Condition) ──
      state.lastSentAt = now2;
      state.lastFinishTime = newFinishTime;

      // Send message
      const defaults = {
        update: await this._t(
          "🧺 {device} update\n✅ Done at {endTime}\n[↩️ Before: {prevTime}]\n📊 Program: {program}\n📈 Progress: {progress}%",
        ),
      };
      const endTimeStr = new Date(newFinishTime).toLocaleTimeString(
        this._notifLang || "en",
        {
          hour: "2-digit",
          minute: "2-digit",
        },
      );
      const prevEndStr =
        state.lastFinishTime &&
        Math.abs(state.lastFinishTime - newFinishTime) > 60000
          ? new Date(state.lastFinishTime).toLocaleTimeString(
              this._notifLang || "en",
              {
                hour: "2-digit",
                minute: "2-digit",
              },
            )
          : null;

      const programName = activeProgram.name || activeProgram;
      const template =
        cfg.updateMsg &&
        cfg.updateMsg.trim() &&
        !isLegacyDefaultMsg(cfg.updateMsg, "update")
          ? cfg.updateMsg
          : defaults.update;
      const prevTimeStr = prevEndStr || "";
      // All values as a map, for conditional blocks
      const vars = {
        device: await this._notificationDeviceName(
          devCfgU,
          deviceId,
          mgr.getApplianceType(activeProgram.id),
        ),
        program: programName,
        endTime: endTimeStr,
        prevTime: prevTimeStr,
        progress: String(progressPct),
      };
      const resolvedTemplate = await resolveStatePlaceholders(
        this,
        template,
        vars,
      );
      // Conditional blocks [text]: removed if any contained placeholder is empty/0/"0"
      const applyTemplate = (tpl) => {
        let result = tpl.replace(/\[([^\]]*)\]/g, function (match, inner) {
          // Check all placeholders within the block
          const usedVars = inner.match(/\{(\w+)\}/g) || [];
          const allFilled = usedVars.every(function (v) {
            const key = v.slice(1, -1);
            const val = vars[key];
            return val !== undefined && val !== "" && val !== "0" && val !== 0;
          });
          if (!allFilled) {
            return "\uFFFE";
          } // Marker for an empty block
          // Replace placeholders
          return inner.replace(/\{(\w+)\}/g, function (m, k) {
            return vars[k] !== undefined ? vars[k] : m;
          });
        });
        // Clean up line breaks before/after removed blocks
        result = result
          .replace(/\n\uFFFE\n/g, "\n")
          .replace(/\n\uFFFE/g, "")
          .replace(/\uFFFE\n/g, "")
          .replace(/\uFFFE/g, "");
        // Restliche Platzhalter ersetzen
        return result.replace(/\{(\w+)\}/g, function (m, k) {
          return vars[k] !== undefined ? vars[k] : m;
        });
      };
      const msg = applyTemplate(resolvedTemplate);

      if (cfg.target) {
        await this.sendToAsync(
          cfg.adapter,
          this._buildNotifyPayload(
            cfg.adapter,
            cfg.target,
            msg,
            `${devName} – Update`,
          ),
        );
      } else {
        await this.sendToAsync(
          cfg.adapter,
          this._buildNotifyPayload(
            cfg.adapter,
            null,
            msg,
            `${devName} – Update`,
          ),
        );
      }
      this.log.info(
        `${devName}: update notification sent (remaining: ${Math.round(remainingSec / 60)} min)`,
      );
      this.setState(`${deviceId}.lastMessage`, msg, true);
      // Persist (RAM already set above)
      this.setStateAsync(
        `${deviceId}.lastUpdateSent`,
        state.lastSentAt,
        true,
      ).catch(() => {});
    } catch (err) {
      this.log.warn(`${devName}: update notification failed: ${err.message}`);
    }
  }

  /**
   * The {device} placeholder: on a shared plug the name of the machine that
   * ran, because the name of the device fits both of them.
   *
   * @param {object} [devCfg]  – normalized device config
   * @param {string} deviceId  – device ID, used if there is no config
   * @param {string|null} [appliance]  – machine of the program, if known
   * @returns {Promise<string>} – name to show
   */
  async _notificationDeviceName(devCfg, deviceId, appliance) {
    if (!devCfg) {
      return deviceId;
    }
    const label =
      devCfg.deviceType === "washer_dishwasher" && APPLIANCE_LABELS[appliance];
    if (!label) {
      return devCfg.name;
    }
    // The labels start with an emoji, which the message templates bring themselves
    return (await this._t(label)).replace(/^[^\p{L}]+/u, "");
  }

  async _sendNotification(deviceId, cycle, event = "done") {
    const devCfgN = this._getDeviceConfig().find(
      (d) => d.deviceId === deviceId,
    );
    const devName = devCfgN ? devCfgN.name : deviceId;
    try {
      const raw = await this.readFileAsync(
        `laundrylens.${this.instance}.files`,
        `notify_${deviceId}.json`,
      );
      if (!raw || !raw.file) {
        return;
      }
      const cfg = JSON.parse(raw.file);
      if (!cfg || !cfg.adapter) {
        return;
      }

      // Check whether this event is enabled
      const enabledKey =
        event === "start"
          ? "startEnabled"
          : event === "update"
            ? "updateEnabled"
            : "doneEnabled";
      const msgKey =
        event === "start"
          ? "startMsg"
          : event === "update"
            ? "updateMsg"
            : "doneMsg";
      if (!cfg[enabledKey]) {
        return;
      }

      const defaults = {
        start: await this._t("🧺 {device} running\n⏳ Determining time…"),
        update: await this._t(
          "🧺 {device} update\n✅ Done at {endTime}\n📊 Program: {program}",
        ),
        done: await this._t(
          "🧺 {device} done!\n⏱️ Total runtime: {duration} min\n📊 Program: {program}\n⚡ Consumption: {energy} kWh",
        ),
      };
      const startTime = cycle.startTime
        ? new Date(cycle.startTime).toLocaleTimeString(
            this._notifLang || "en",
            {
              hour: "2-digit",
              minute: "2-digit",
            },
          )
        : "";
      const endTime = Date.now()
        ? new Date().toLocaleTimeString(this._notifLang || "en", {
            hour: "2-digit",
            minute: "2-digit",
          })
        : "";

      const template =
        cfg[msgKey] &&
        cfg[msgKey].trim() &&
        !isLegacyDefaultMsg(cfg[msgKey], event)
          ? cfg[msgKey]
          : defaults[event] || "";
      const doneVars = {
        device: await this._notificationDeviceName(
          devCfgN,
          deviceId,
          cycle.deviceType,
        ),
        program: cycle.matchedProfile || "detecting...",
        duration: String(Math.round((cycle.durationMs || 0) / 60000)),
        energy: ((cycle.energyWh || 0) / 1000).toFixed(3),
        startTime: startTime,
        endTime: endTime,
        progress: "",
        prevTime: "",
      };
      const resolvedDoneTemplate = await resolveStatePlaceholders(
        this,
        template,
        doneVars,
      );
      const applyDone = (tpl) => {
        let result = tpl.replace(/\[([^\]]*)\]/g, function (match, inner) {
          const usedVars = inner.match(/\{(\w+)\}/g) || [];
          const allFilled = usedVars.every(function (v) {
            const key = v.slice(1, -1);
            const val = doneVars[key];
            return val !== undefined && val !== "" && val !== "0" && val !== 0;
          });
          if (!allFilled) {
            return "\uFFFE";
          }
          return inner.replace(/\{(\w+)\}/g, function (m, k) {
            return doneVars[k] !== undefined ? doneVars[k] : m;
          });
        });
        result = result
          .replace(/\n\uFFFE\n/g, "\n")
          .replace(/\n\uFFFE/g, "")
          .replace(/\uFFFE\n/g, "")
          .replace(/\uFFFE/g, "");
        return result.replace(/\{(\w+)\}/g, function (m, k) {
          return doneVars[k] !== undefined ? doneVars[k] : m;
        });
      };
      const msg = applyDone(resolvedDoneTemplate);

      const notifySubject = `${devName} – ${event === "done" ? "Done" : "Start"}`;
      if (cfg.target) {
        await this.sendToAsync(
          cfg.adapter,
          this._buildNotifyPayload(cfg.adapter, cfg.target, msg, notifySubject),
        );
      } else {
        await this.sendToAsync(
          cfg.adapter,
          this._buildNotifyPayload(cfg.adapter, null, msg, notifySubject),
        );
      }
      this.log.info(
        `${devName}: notification (${event}) sent via ${cfg.adapter}`,
      );
      // Store the sent message as a data point (robust)
      try {
        await this.setObjectNotExistsAsync(`${deviceId}.lastMessage`, {
          type: "state",
          common: {
            name: "Last notification",
            type: "string",
            role: "text",
            read: true,
            write: false,
            def: "",
          },
          native: {},
        });
        this.setState(`${deviceId}.lastMessage`, msg, true);
      } catch (_e) {
        /* ignore */
      }
    } catch (err) {
      this.log.warn(`${devName}: notification failed: ${err.message}`);
    }
  }

  async _sendStartNotification(deviceId) {
    try {
      const fakeCycle = {
        matchedProfile: "detecting...",
        durationMs: 0,
        energyWh: 0,
        startTime: Date.now(),
      };
      await this._sendNotification(deviceId, fakeCycle, "start");
    } catch (_e) {
      /* ignore */
    }
  }

  // ── Create objects ──────────────────────────────────────────
  /**
   * One-time-per-startup migration for existing installations: several
   * state names used to be German (e.g. "Erkanntes Programm") and are now
   * English, and elapsedTime used to be declared in minutes instead of the
   * seconds its value.interval role requires. setObjectNotExistsAsync()
   * (used in _createDeviceObjects()) never touches an object that already
   * exists, so without this, existing installs would keep showing the old
   * German names / wrong unit forever. extendObjectAsync() merges rather
   * than replaces, so this only ever touches common.name/common.read/
   * common.unit - nothing else on the object.
   *
   * Safe to call on every startup: setting the same value again is a
   * no-op for the user, just a harmless extra object write.
   *
   * @param {string} deviceId  – the device's channel/state ID prefix
   */
  async _migrateStateNames(deviceId) {
    const migrations = {
      running: { name: "Running" },
      program: { name: "Detected program" },
      confidence: { name: "Confidence" },
      timeRemaining: { name: "Remaining time" },
      totalDuration: { name: "Total duration" },
      cycleProgress: { name: "Progress" },
      elapsedTime: { name: "Elapsed time", unit: "s" },
      lastCycle: { name: "Last cycle (JSON)" },
      lastCycleProgram: { name: "Last program" },
      lastCycleDuration: { name: "Last duration" },
      lastCycleEnergy: { name: "Last consumption" },
      needsFeedback: { name: "Feedback needed" },
      phase: { name: "Current phase" },
      lastMessage: { name: "Last notification" },
      lastUpdateSent: { name: "Last update sent" },
      availablePrograms: { name: "Saved programs (JSON)" },
      programOverride: { name: "Program override" },
      forceFinish: { name: "End cycle", read: false },
    };
    for (const [stateId, fix] of Object.entries(migrations)) {
      try {
        await this.extendObjectAsync(`${deviceId}.${stateId}`, {
          common: fix,
        });
      } catch (_e) {
        /* object might not exist yet on a very first run - safe to ignore,
           _createDeviceObjects() above will have just created it correctly */
      }
    }
  }

  async _createDeviceObjects(deviceCfg) {
    const { deviceId, name } = deviceCfg;

    await this.setObjectNotExistsAsync(deviceId, {
      type: "channel",
      common: { name: name || deviceId },
      native: {},
    });
    // setObjectNotExistsAsync keeps the name the device had when it was
    // created, so a renamed device must update it here.
    const channel = await this.getObjectAsync(deviceId);
    if (channel && name && channel.common.name !== name) {
      await this.extendObjectAsync(deviceId, { common: { name } });
    }

    const states = [
      // Live
      {
        id: "state",
        name: "Status",
        type: "string",
        role: "text",
        def: "off",
        write: false,
      },
      {
        id: "running",
        name: "Running",
        type: "boolean",
        role: "indicator.working",
        def: false,
        write: false,
      },
      {
        id: "program",
        name: "Detected program",
        type: "string",
        role: "text",
        def: "",
        write: false,
      },
      {
        id: "confidence",
        name: "Confidence",
        type: "number",
        role: "value",
        def: 0,
        write: false,
        unit: "%",
      },
      // Zeit
      {
        id: "timeRemaining",
        name: "Remaining time",
        type: "number",
        role: "value",
        def: 0,
        write: false,
        unit: "s",
      },
      {
        id: "totalDuration",
        name: "Total duration",
        type: "number",
        role: "value",
        def: 0,
        write: false,
        unit: "s",
      },
      {
        id: "cycleProgress",
        name: "Progress",
        type: "number",
        role: "value",
        def: 0,
        write: false,
        unit: "%",
      },
      {
        id: "elapsedTime",
        name: "Elapsed time",
        type: "number",
        role: "value.interval",
        def: 0,
        write: false,
        unit: "s",
      },
      // Last cycle
      {
        id: "lastCycle",
        name: "Last cycle (JSON)",
        type: "string",
        role: "json",
        def: "{}",
        write: false,
      },
      {
        id: "lastCycleProgram",
        name: "Last program",
        type: "string",
        role: "text",
        def: "",
        write: false,
      },
      {
        id: "lastCycleDuration",
        name: "Last duration",
        type: "number",
        role: "value",
        def: 0,
        write: false,
        unit: "min",
      },
      {
        id: "lastCycleEnergy",
        name: "Last consumption",
        type: "number",
        role: "value",
        def: 0,
        write: false,
        unit: "Wh",
      },
      {
        id: "needsFeedback",
        name: "Feedback needed",
        type: "boolean",
        role: "indicator",
        def: false,
        write: false,
      },
      // Lernkontrolle (feedback) - VIS-friendly data points so the
      // confirm/correct/delete flow doesn't require the admin tab
      {
        id: "pendingFeedbackCount",
        name: "Cycles needing feedback",
        type: "number",
        role: "value",
        def: 0,
        write: false,
      },
      {
        id: "pendingFeedback",
        name: "Cycles needing feedback (JSON)",
        type: "string",
        role: "json",
        def: "[]",
        write: false,
      },
      {
        id: "feedbackCycleId",
        name: "Oldest pending cycle ID",
        type: "string",
        role: "text",
        def: "",
        write: false,
      },
      {
        id: "feedbackProgram",
        name: "Oldest pending cycle: detected program",
        type: "string",
        role: "text",
        def: "",
        write: false,
      },
      {
        id: "feedbackDuration",
        name: "Oldest pending cycle: duration",
        type: "number",
        role: "value",
        def: 0,
        write: false,
        unit: "min",
      },
      {
        id: "feedbackEnergy",
        name: "Oldest pending cycle: consumption",
        type: "number",
        role: "value",
        def: 0,
        write: false,
        unit: "Wh",
      },
      {
        id: "feedbackConfidence",
        name: "Oldest pending cycle: confidence",
        type: "number",
        role: "value",
        def: 0,
        write: false,
        unit: "%",
      },
      // Zusatz-Info
      {
        id: "phase",
        name: "Current phase",
        type: "string",
        role: "text",
        def: "",
        write: false,
      },
      {
        id: "phaseText",
        name: "Current phase (localized)",
        type: "string",
        role: "text",
        def: "",
        write: false,
      },
      {
        id: "stateText",
        name: "Status (localized)",
        type: "string",
        role: "text",
        def: "",
        write: false,
      },
      {
        id: "appliance",
        name: "Running machine",
        type: "string",
        role: "text",
        def: "",
        write: false,
      },
      {
        id: "programText",
        name: "Detected program (localized)",
        type: "string",
        role: "text",
        def: "",
        write: false,
      },
      {
        id: "lastMessage",
        name: "Last notification",
        type: "string",
        role: "text",
        def: "",
        write: false,
      },
      {
        id: "lastUpdateSent",
        name: "Last update sent",
        type: "number",
        role: "value.time",
        def: 0,
        write: false,
      },
      {
        id: "availablePrograms",
        name: "Saved programs (JSON)",
        type: "string",
        role: "json",
        def: "[]",
        write: false,
      },
      // Steuerung (writable)
      {
        id: "programOverride",
        name: "Program override",
        type: "string",
        role: "text",
        def: "auto",
        write: true,
      },
      {
        id: "forceFinish",
        name: "End cycle",
        type: "boolean",
        role: "button",
        def: false,
        write: true,
        read: false,
      },
      {
        id: "feedbackConfirm",
        name: "Confirm oldest pending cycle",
        type: "boolean",
        role: "button",
        def: false,
        write: true,
        read: false,
      },
      {
        id: "feedbackCorrectProgram",
        name: "Correct oldest pending cycle to this program, then confirm",
        type: "string",
        role: "text",
        def: "",
        write: true,
      },
      {
        id: "feedbackDelete",
        name: "Delete oldest pending cycle without confirming",
        type: "boolean",
        role: "button",
        def: false,
        write: true,
        read: false,
      },
    ];

    for (const s of states) {
      await this.setObjectNotExistsAsync(`${deviceId}.${s.id}`, {
        type: "state",
        common: {
          name: s.name,
          type: s.type,
          role: s.role,
          read: s.read !== undefined ? s.read : true,
          write: s.write || false,
          def: s.def,
          ...(s.unit ? { unit: s.unit } : {}),
        },
        native: {},
      });
    }
  }

  _mgr(msg) {
    const deviceId = msg && msg.deviceId;
    if (deviceId) {
      return this.managers[deviceId] || null;
    }
    const keys = Object.keys(this.managers);
    return keys.length === 1 ? this.managers[keys[0]] : null;
  }
}

if (require.main !== module) {
  module.exports = (options) => new WashdataAdapter(options);
} else {
  new WashdataAdapter();
}
