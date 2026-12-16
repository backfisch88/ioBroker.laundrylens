"use strict";

/**
 * The export holds the learned programs, the cycles and the traces of a device. The notification settings are a file
 * of their own (notify_<deviceId>.json) and were missing, so after restoring an export the notifications had to be
 * set up again.
 *
 * Runs the real exportConfig and importConfig of main.js, only `@iobroker/adapter-core` is replaced.
 */

const assert = require("node:assert");
const Module = require("node:module");
const path = require("node:path");

const MAIN = path.join(__dirname, "..", "main.js");
const FOLDER = "laundrylens.0.files";

class FakeAdapter {
  constructor() {
    this.instance = 0;
    this.namespace = "laundrylens.0";
    this.files = {};
    this.log = { info() {}, warn() {}, error() {}, debug() {} };
  }
  on() {}
  sendTo(_from, _command, reply) {
    this.reply = reply;
  }
  async readFileAsync(id, name) {
    const file = this.files[`${id}/${name}`];
    if (file === undefined) {
      throw new Error("Not exists");
    }
    return { file };
  }
  async writeFileAsync(id, name, data) {
    this.files[`${id}/${name}`] = data;
  }
}

function loadAdapter() {
  const load = Module._load;
  Module._load = function (request, ...rest) {
    return request === "@iobroker/adapter-core"
      ? { Adapter: FakeAdapter }
      : load.call(this, request, ...rest);
  };
  try {
    delete require.cache[MAIN];
    const adapter = require(MAIN)({});
    adapter._updateOverrideStates = async () => {};
    adapter._updateNeedsFeedback = async () => {};
    return adapter;
  } finally {
    Module._load = load;
    delete require.cache[MAIN];
  }
}

function fakeManager(deviceId) {
  return {
    config: { deviceId },
    currentProgram: null,
    cycleHistory: [],
    getProfiles: () => [],
    getCycleHistory: () => [],
    profileStore: { profiles: {}, save: async () => {} },
    traceStore: { traces: {}, save: async () => {} },
  };
}

async function send(adapter, command, message) {
  await adapter.onMessage({
    command,
    message,
    from: "system.adapter.admin.0",
    callback: { id: 1 },
  });
  return adapter.reply;
}

const NOTIFY = {
  adapter: "telegram.0",
  target: "someone",
  doneEnabled: true,
  doneMsg: "{device} done",
};

describe("export and import of the notification settings", () => {
  it("exports the notification settings of the device", async () => {
    const adapter = loadAdapter();
    adapter.managers = { dryer: fakeManager("dryer") };
    adapter.files[`${FOLDER}/notify_dryer.json`] = JSON.stringify(NOTIFY);
    const reply = await send(adapter, "exportConfig", { deviceId: "dryer" });
    assert.strictEqual(reply.ok, true);
    assert.deepStrictEqual(reply.export.notify, NOTIFY);
  });

  it("exports null when no notification is set up", async () => {
    const adapter = loadAdapter();
    adapter.managers = { dryer: fakeManager("dryer") };
    const reply = await send(adapter, "exportConfig", { deviceId: "dryer" });
    assert.strictEqual(reply.ok, true);
    assert.strictEqual(reply.export.notify, null);
  });

  it("imports the notification settings for the device it is imported into", async () => {
    const adapter = loadAdapter();
    adapter.managers = { washer: fakeManager("washer") };
    const reply = await send(adapter, "importConfig", {
      deviceId: "washer",
      data: { deviceId: "dryer", profiles: [], notify: NOTIFY },
    });
    assert.strictEqual(reply.ok, true);
    assert.strictEqual(reply.importedNotify, true);
    assert.deepStrictEqual(
      JSON.parse(adapter.files[`${FOLDER}/notify_washer.json`]),
      NOTIFY,
    );
    assert.strictEqual(adapter.files[`${FOLDER}/notify_dryer.json`], undefined);
  });

  it("keeps the notification settings when an older export has none", async () => {
    const adapter = loadAdapter();
    adapter.managers = { dryer: fakeManager("dryer") };
    adapter.files[`${FOLDER}/notify_dryer.json`] = JSON.stringify(NOTIFY);
    const reply = await send(adapter, "importConfig", {
      deviceId: "dryer",
      data: { deviceId: "dryer", profiles: [] },
    });
    assert.strictEqual(reply.ok, true);
    assert.strictEqual(reply.importedNotify, false);
    assert.deepStrictEqual(
      JSON.parse(adapter.files[`${FOLDER}/notify_dryer.json`]),
      NOTIFY,
    );
  });

  it("ignores notification settings that are not an object", async () => {
    for (const notify of [[{ adapter: "telegram.0" }], "telegram.0", 1, null]) {
      const adapter = loadAdapter();
      adapter.managers = { dryer: fakeManager("dryer") };
      adapter.files[`${FOLDER}/notify_dryer.json`] = JSON.stringify(NOTIFY);
      const reply = await send(adapter, "importConfig", {
        deviceId: "dryer",
        data: { deviceId: "dryer", profiles: [], notify },
      });
      assert.strictEqual(reply.ok, true);
      assert.strictEqual(reply.importedNotify, false, JSON.stringify(notify));
      assert.deepStrictEqual(
        JSON.parse(adapter.files[`${FOLDER}/notify_dryer.json`]),
        NOTIFY,
      );
    }
  });
});
