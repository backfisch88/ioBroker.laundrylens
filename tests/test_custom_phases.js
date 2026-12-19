"use strict";

/**
 * tests/test_custom_phases.js
 *
 * A device of type "other" (for example the charger of a vacuum cleaner) used to
 * go through the washing machine phases and showed "Washing" all the time.
 *
 * - Without own phases it shows one neutral phase, "running".
 * - With own phases (From (W) + name) it shows the one with the highest "From"
 *   value at or below the power, in the name the user wrote.
 */

const assert = require("node:assert");
const sinon = require("sinon");
const Module = require("node:module");
const path = require("node:path");
const { WashDataManager } = require("../lib/washDataManager");
const { getPhaseText } = require("../lib/displayLabels");

const MAIN = path.join(__dirname, "..", "main.js");

function normalize(src) {
  const load = Module._load;
  Module._load = function (request, ...rest) {
    return request === "@iobroker/adapter-core"
      ? {
          Adapter: class {
            on() {}
          },
        }
      : load.call(this, request, ...rest);
  };
  try {
    delete require.cache[MAIN];
    return require(MAIN)({})._normalizeDeviceConfig(src);
  } finally {
    Module._load = load;
    delete require.cache[MAIN];
  }
}

describe("own phases of a device of type other", () => {
  let clock;
  let t;

  beforeEach(() => {
    clock = sinon.useFakeTimers({ now: Date.UTC(2026, 11, 19, 10, 0, 0) });
    t = Date.now();
  });

  afterEach(() => {
    clock.restore();
  });

  function makeManager(phases) {
    const adapter = {
      log: { info() {}, debug() {}, warn() {}, error() {} },
      instance: 0,
      writeFileAsync: async () => {},
      readFileAsync: async () => {
        throw new Error("not found");
      },
      setTimeout: (fn, ms, ...a) => clock.setTimeout(fn, ms, ...a),
      clearTimeout: (id) => clock.clearTimeout(id),
      setInterval: (fn, ms, ...a) => clock.setInterval(fn, ms, ...a),
      clearInterval: (id) => clock.clearInterval(id),
    };
    return new WashDataManager(
      adapter,
      {
        deviceId: "vacuum",
        name: "Vacuum",
        deviceType: "other",
        powerThreshold: 2,
        startEnergyThreshold: 0.1,
        offDelayMin: 5,
        phases,
      },
      {},
    );
  }

  /**
   * Readings 10 s apart, and the status that the adapter builds on each one
   *
   * @param {object} mgr  – manager
   * @param {number} watts  – power
   * @param {number} seconds  – how long
   */
  function feed(mgr, watts, seconds) {
    for (let s = 0; s < seconds; s += 10) {
      t += 10 * 1000;
      clock.tick(10 * 1000);
      mgr.processPowerReading(watts, t);
      mgr._buildStatus();
    }
  }

  it("shows one neutral phase without own phases", () => {
    const mgr = makeManager([]);
    feed(mgr, 20, 300);
    assert.strictEqual(mgr.currentState, "running");
    assert.strictEqual(mgr._stablePhase, "running");
    assert.strictEqual(getPhaseText("running", "de"), "⚙️ Läuft");
  });

  it("picks the phase by power and keeps the name of the user", () => {
    const mgr = makeManager([
      { from: 0, name: "Trickle charge" },
      { from: 10, name: "Charging" },
    ]);
    feed(mgr, 25, 300);
    assert.strictEqual(mgr._stablePhase, "Charging");
    feed(mgr, 4, 120);
    assert.strictEqual(mgr._stablePhase, "Trickle charge");
    assert.strictEqual(getPhaseText("Charging", "de"), "Charging");
  });

  it("takes the first phase below the lowest From value", () => {
    const mgr = makeManager([
      { from: 5, name: "Low" },
      { from: 50, name: "High" },
    ]);
    feed(mgr, 3, 300);
    assert.strictEqual(mgr._stablePhase, "Low");
  });

  it("records the phases of the cycle in the history", () => {
    const mgr = makeManager([
      { from: 0, name: "Trickle charge" },
      { from: 10, name: "Charging" },
    ]);
    feed(mgr, 25, 600);
    feed(mgr, 4, 300);
    assert.deepStrictEqual(
      mgr._phaseHistory.map((p) => p.phase),
      ["Charging", "Trickle charge"],
    );
  });

  describe("config", () => {
    it("takes sorted phases with a name and a number", () => {
      const cfg = normalize({
        deviceId: "vacuum",
        deviceType: "other",
        phases: [
          { from: "10", name: " Charging " },
          { from: 0, name: "Trickle charge" },
          { from: "", name: "No number" },
          { from: 5, name: "  " },
          { from: "abc", name: "Not a number" },
          null,
        ],
      });
      assert.deepStrictEqual(cfg.phases, [
        { from: 0, name: "Trickle charge" },
        { from: 10, name: "Charging" },
      ]);
    });

    it("has no phases by default", () => {
      assert.deepStrictEqual(normalize({ deviceId: "x" }).phases, []);
    });
  });
});
