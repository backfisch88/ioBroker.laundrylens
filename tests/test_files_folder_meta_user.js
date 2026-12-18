"use strict";

/**
 * The profiles, the cycle history, the traces and the notification settings are files of the meta object
 * `laundrylens.<n>.files`. `iobroker backup` - and with it backitup and the migration of the databases with
 * `iobroker setup custom` - only takes the files of meta objects of type "meta.user". With "meta.folder" all of them
 * were lost after a migration from Redis to jsonl, and no backup held them.
 *
 * js-controller creates the object from instanceObjects in io-package.json and, when the instance starts, changes an
 * existing one to what io-package.json declares. onReady() creates it too, so both have to say "meta.user".
 */

const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");

describe("files folder of an instance", () => {
  it("is declared as meta.user in io-package.json", () => {
    const ioPackage = JSON.parse(
      fs.readFileSync(path.join(ROOT, "io-package.json"), "utf8"),
    );
    const files = ioPackage.instanceObjects.find((obj) => obj._id === "files");
    assert.strictEqual(files.type, "meta");
    assert.strictEqual(files.common.type, "meta.user");
  });

  it("is created as meta.user in main.js", () => {
    const main = fs.readFileSync(path.join(ROOT, "main.js"), "utf8");
    const created = main.match(
      /setObjectNotExistsAsync\("files",\s*\{[\s\S]*?\}\);/g,
    );
    assert.ok(created, "main.js does not create the files object");
    assert.strictEqual(created.length, 1);
    assert.match(created[0], /type: "meta\.user"/);
  });
});
