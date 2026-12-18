"use strict";

/**
 * tests/test_switch_off_after_cycle.js
 *
 * A device can have a switch data point. It is set to false when a cycle has
 * ended, for example to switch off the plug of a vacuum cleaner charger.
 * Cycles that were too short to count don't switch anything off.
 *
 * Runs the real _onCycleFinished of main.js, only `@iobroker/adapter-core` is replaced.
 */

const assert = require("node:assert");
const Module = require("node:module");
const path = require("node:path");

const MAIN = path.join(__dirname, "..", "main.js");

class FakeAdapter {
  constructor() {
    this.instance = 0;
    this.namespace = "laundrylens.0";
    this.log = { info() {}, warn() {}, error() {}, debug() {} };
    this.writes = [];
    this.failWrite = false;
  }
  on() {}
  setState() {}
  async setForeignStateAsync(id, val, ack) {
    if (this.failWrite) {
      throw new Error("no such object");
    }
    this.writes.push({ id, val, ack });
  }
}

function loadAdapter(device) {
  const load = Module._load;
  Module._load = function (request, ...rest) {
    return request === "@iobroker/adapter-core"
      ? { Adapter: FakeAdapter }
      : load.call(this, request, ...rest);
  };
  try {
    delete require.cache[MAIN];
    const adapter = require(MAIN)({});
    adapter.config = { ...device };
    adapter.managers = {};
    adapter._writeLastCycle = () => {};
    adapter._onTime = () => {};
    adapter._sendNotification = async () => {};
    return adapter;
  } finally {
    Module._load = load;
    delete require.cache[MAIN];
  }
}

const DEVICE = {
  name: "Vacuum",
  deviceId: "vacuum",
  deviceType: "other",
  powerId: "shelly.0.plug.Power",
};

describe("switch data point after a cycle", () => {
  it("sets the switch to false when a cycle ended", async () => {
    const adapter = loadAdapter({
      ...DEVICE,
      switchId: "shelly.0.plug.Switch",
    });
    await adapter._onCycleFinished("vacuum", { status: "completed" });
    assert.deepStrictEqual(adapter.writes, [
      { id: "shelly.0.plug.Switch", val: false, ack: false },
    ]);
  });

  it("does nothing without a switch data point", async () => {
    const adapter = loadAdapter(DEVICE);
    await adapter._onCycleFinished("vacuum", { status: "completed" });
    assert.deepStrictEqual(adapter.writes, []);
  });

  it("does nothing for a cycle that was too short to count", async () => {
    const adapter = loadAdapter({
      ...DEVICE,
      switchId: "shelly.0.plug.Switch",
    });
    await adapter._onCycleFinished("vacuum", { status: "interrupted" });
    assert.deepStrictEqual(adapter.writes, []);
  });

  it("ignores a blank switch data point", async () => {
    const adapter = loadAdapter({ ...DEVICE, switchId: "   " });
    await adapter._onCycleFinished("vacuum", { status: "completed" });
    assert.deepStrictEqual(adapter.writes, []);
  });

  it("goes on with the notification when the switch can't be written", async () => {
    const adapter = loadAdapter({
      ...DEVICE,
      switchId: "shelly.0.plug.Switch",
    });
    adapter.failWrite = true;
    let notified = false;
    adapter._sendNotification = async () => {
      notified = true;
    };
    await adapter._onCycleFinished("vacuum", { status: "completed" });
    assert.strictEqual(notified, true);
  });
});
