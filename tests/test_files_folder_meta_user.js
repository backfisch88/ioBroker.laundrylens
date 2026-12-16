"use strict";

/**
 * The profiles, the cycle history, the traces and the notification settings are files of the meta object
 * `laundrylens.<n>.files`. `iobroker backup` - and with it backitup and the migration of the databases with
 * `iobroker setup custom` - only takes the files of meta objects of type "meta.user". With "meta.folder" all of them
 * were lost after a migration from Redis to jsonl, and no backup held them.
 *
 * Runs the real _ensureFilesFolder() of main.js, only `@iobroker/adapter-core` is replaced.
 */

const assert = require("node:assert");
const fs = require("node:fs");
const Module = require("node:module");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const MAIN = path.join(ROOT, "main.js");

class FakeAdapter {
  constructor() {
    this.namespace = "laundrylens.0";
    this.objects = {};
    this.extended = 0;
    this.log = { info() {}, warn() {}, error() {}, debug() {} };
  }
  on() {}
  async setObjectNotExistsAsync(id, obj) {
    if (!this.objects[id]) {
      this.objects[id] = JSON.parse(JSON.stringify(obj));
    }
  }
  async getObjectAsync(id) {
    return this.objects[id] || null;
  }
  async extendObjectAsync(id, obj) {
    this.extended++;
    Object.assign(this.objects[id].common, obj.common);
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
    return require(MAIN)({});
  } finally {
    Module._load = load;
    delete require.cache[MAIN];
  }
}

describe("files folder of an instance", () => {
  it("is created as meta.user", async () => {
    const adapter = loadAdapter();
    await adapter._ensureFilesFolder();
    assert.strictEqual(adapter.objects.files.type, "meta");
    assert.strictEqual(adapter.objects.files.common.type, "meta.user");
  });

  it("turns an existing meta.folder of an older version into meta.user and keeps the rest", async () => {
    const adapter = loadAdapter();
    adapter.objects.files = {
      type: "meta",
      common: { name: "LaundryLens files", type: "meta.folder" },
      native: {},
    };
    await adapter._ensureFilesFolder();
    assert.strictEqual(adapter.objects.files.common.type, "meta.user");
    assert.strictEqual(adapter.objects.files.common.name, "LaundryLens files");
  });

  it("does not write the object again once it is meta.user", async () => {
    const adapter = loadAdapter();
    await adapter._ensureFilesFolder();
    await adapter._ensureFilesFolder();
    assert.strictEqual(adapter.extended, 0);
  });

  it("is declared as meta.user in io-package.json", () => {
    const ioPackage = JSON.parse(
      fs.readFileSync(path.join(ROOT, "io-package.json"), "utf8"),
    );
    const files = ioPackage.instanceObjects.find((obj) => obj._id === "files");
    assert.strictEqual(files.type, "meta");
    assert.strictEqual(files.common.type, "meta.user");
  });
});
