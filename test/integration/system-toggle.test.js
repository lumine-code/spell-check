const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

describe("supported system checker setting", () => {
  it("checks again when the user re-enables system dictionaries", async (t) => {
    const pack = await lumine.packages.activatePackage("spell-check");
    const main = pack.mainModule;
    const env = require(path.join(pack.path, "lib/checker-env"));
    // Model a supported spelling service on every CI host; only its native answer is controlled.
    t.mock.method(env, "isSystemSupported", () => true);
    const SystemChecker = require(path.join(pack.path, "lib/system-checker"));
    t.mock.method(SystemChecker.prototype, "isEnabled", () => true);
    t.mock.method(SystemChecker.prototype, "check", (_args, text) => ({
      id: "spell-check:system",
      invertIncorrectAsCorrect: true,
      incorrect: [{ start: 0, end: text.length }],
    }));
    lumine.config.set("spell-check.useLocales", false);
    lumine.config.set("spell-check.knownWords", []);
    lumine.config.set("spell-check.useSystem", true);
    const manager = main.getInstance(main.globalArgs);
    try {
      assert.equal((await manager.check({}, "zzzzzzzh")).misspellings.length, 1);
      lumine.config.set("spell-check.useSystem", false);
      assert.equal((await manager.check({}, "zzzzzzzh")).misspellings.length, 0);
      lumine.config.set("spell-check.useSystem", true);
      assert.equal((await manager.check({}, "zzzzzzzh")).misspellings.length, 1);
    } finally {
      await lumine.packages.deactivatePackage("spell-check");
    }
  });
});
