"use strict";

/**
 * tests/test_anticrease_lock_after_end.js
 *
 * Issue #90: a dryer whose power doesn't fall from over 400 W straight to
 * under 5 W at the end (500 W, 9 W, 30 W, 3 W) never got the anti-crease lock,
 * so every tumble of the anti-crease phase (130 s at about 430 W, every
 * 4 minutes) became a false start.
 *
 * - The lock starts after every cycle that ended, not only after the drop.
 * - The drop also counts when the power falls to the end power threshold.
 * - A new cycle ends the lock by running without a pause (the held back
 *   readings go to the detector, so the cycle starts where it began), or by
 *   the old rule (far above the anti-crease power for 30 s).
 */

const assert = require("node:assert");
const sinon = require("sinon");
const { WashDataManager } = require("../lib/washDataManager");

const MIN = 60 * 1000;

describe("Anti-crease lock after the end of a cycle", () => {
  let clock;
  let t;
  let states;

  beforeEach(() => {
    clock = sinon.useFakeTimers({ now: Date.UTC(2026, 10, 28, 12, 0, 0) });
    t = Date.now();
    states = [];
  });

  afterEach(() => {
    clock.restore();
  });

  function makeManager(overrides = {}) {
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
    const mgr = new WashDataManager(
      adapter,
      {
        deviceId: "dev0",
        name: "Trockner",
        deviceType: "dryer",
        powerThreshold: 100,
        endPowerThreshold: 10,
        startEnergyThreshold: 15,
        offDelayMin: 5,
        ignoreAntiKnitter: false,
        ...overrides,
      },
      { onStateChange: (s) => states.push(s) },
    );
    mgr.setAntiKnitterConfig({ durationMs: 182 * MIN, maxWatts: 430 });
    return mgr;
  }

  /**
   * @param {object} mgr  – manager
   * @param {number} watts  – power
   * @param {number} seconds  – how long, in readings 10 s apart
   */
  function feed(mgr, watts, seconds) {
    for (let s = 0; s < seconds; s += 10) {
      t += 10 * 1000;
      clock.tick(10 * 1000);
      mgr.processPowerReading(watts, t);
    }
  }

  /**
   * A dryer cycle that ends like the one in the issue: a cooling phase of 300 W,
   * then nearly nothing. Not a drop from over 400 W.
   *
   * @param {object} mgr  – manager
   */
  function runCycleWithSoftEnd(mgr) {
    feed(mgr, 500, (20 * MIN) / 1000);
    assert.strictEqual(mgr.currentState, "running");
    feed(mgr, 300, (3 * MIN) / 1000);
    feed(mgr, 3, (8 * MIN) / 1000);
    assert.strictEqual(mgr.currentState, "off");
  }

  /**
   * The anti-crease phase of the issue: 130 s at 430 W, 130 s pause.
   *
   * @param {object} mgr  – manager
   * @param {number} rounds  – number of tumbles
   */
  function tumble(mgr, rounds) {
    for (let i = 0; i < rounds; i++) {
      feed(mgr, 430, 130);
      feed(mgr, 3, 130);
    }
  }

  it("starts the lock when a cycle ended without a drop", () => {
    const mgr = makeManager();
    runCycleWithSoftEnd(mgr);
    assert.ok(mgr._dryerLockUntil, "lock is set after the end");
    assert.ok(!mgr._dryerDropTriggered, "it was not the drop");
  });

  it("keeps the tumbles of the anti-crease phase from becoming false starts", () => {
    const mgr = makeManager();
    runCycleWithSoftEnd(mgr);
    states.length = 0;
    tumble(mgr, 18);
    assert.deepStrictEqual(states, []);
    assert.strictEqual(mgr.currentState, "off");
  });

  it("sees a new cycle as such and keeps its first minutes", () => {
    const mgr = makeManager();
    runCycleWithSoftEnd(mgr);
    tumble(mgr, 3);
    states.length = 0;

    const newCycleStart = t + 10 * 1000;
    feed(mgr, 520, (10 * MIN) / 1000);

    assert.ok(states.includes("running"), `states: ${states.join(",")}`);
    assert.strictEqual(mgr.currentState, "running");
    assert.strictEqual(mgr._dryerLockUntil, null, "lock is lifted");
    // the readings held back belong to the cycle
    assert.strictEqual(mgr.cycleStartTime, newCycleStart);
    // 6 min at 520 W are 52 Wh, held back and handed over
    assert.ok(
      mgr.detector.accumulatedEnergy > 70,
      `energy: ${mgr.detector.accumulatedEnergy}`,
    );
  });

  it("doesn't take a tumble that follows a pause for the start of a cycle", () => {
    const mgr = makeManager();
    runCycleWithSoftEnd(mgr);
    // 5 minutes of activity in two parts is not 6 in a row
    feed(mgr, 430, 150);
    feed(mgr, 3, 20);
    feed(mgr, 430, 150);
    assert.strictEqual(mgr.currentState, "off");
    assert.ok(mgr._dryerLockUntil);
  });

  it("lifts the lock for a load far above the anti-crease power after 30 s", () => {
    const mgr = makeManager();
    runCycleWithSoftEnd(mgr);
    feed(mgr, 900, 60);
    assert.strictEqual(mgr._dryerLockUntil, null);
    assert.notStrictEqual(mgr.currentState, "off");
  });

  describe("the drop", () => {
    /**
     * The end of the cycle in the issue: 500 W, then 9 W.
     *
     * @param {object} mgr  – manager
     */
    function runCycleWithDrop(mgr) {
      feed(mgr, 500, (20 * MIN) / 1000);
      assert.strictEqual(mgr.currentState, "running");
      feed(mgr, 9, 10);
    }

    it("counts when the power falls to the end power threshold", () => {
      const mgr = makeManager();
      runCycleWithDrop(mgr);
      assert.strictEqual(mgr._dryerDropTriggered, true);
      assert.ok(mgr._dryerLockUntil);
    });

    it("stays at 5 W without an end power threshold", () => {
      const mgr = makeManager({ endPowerThreshold: null });
      runCycleWithDrop(mgr);
      assert.strictEqual(mgr._dryerDropTriggered, false);
    });

    it("caps the end power threshold at 20 W", () => {
      const mgr = makeManager({ endPowerThreshold: 60 });
      feed(mgr, 500, (20 * MIN) / 1000);
      feed(mgr, 40, 10);
      assert.strictEqual(mgr._dryerDropTriggered, false);
    });
  });

  describe("no lock", () => {
    it("with the protection switched off", () => {
      const mgr = makeManager({ ignoreAntiKnitter: true });
      runCycleWithSoftEnd(mgr);
      assert.strictEqual(mgr._dryerLockUntil, null);
    });

    it("without a reference pattern", () => {
      const mgr = makeManager();
      mgr.clearAntiKnitterConfig();
      runCycleWithSoftEnd(mgr);
      assert.strictEqual(mgr._dryerLockUntil, null);
    });

    it("for a washing machine", () => {
      const mgr = makeManager({ deviceType: "washing_machine" });
      runCycleWithSoftEnd(mgr);
      assert.strictEqual(mgr._dryerLockUntil, null);
    });
  });
});
