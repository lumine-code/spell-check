const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

describe("missing dictionary suggestions", () => {
  let main, LocaleChecker;
  beforeEach(async () => {
    const pack = await lumine.packages.activatePackage("spell-check");
    main = pack.mainModule;
    LocaleChecker = require(path.join(pack.path, "lib/locale-checker"));
    lumine.config.set("spell-check.noticesMode", "console");
  });
  afterEach(async () => {
    await lumine.packages.deactivatePackage("spell-check");
  });

  it("returns no native suggestions when dictionary initialization disables the locale", () => {
    const checker = new LocaleChecker("xx-MISSING", [], false, false);
    checker.checkDefaultPaths = false;
    checker.checkDictionaryPath = false;
    assert.deepEqual(checker.suggest({}, "word"), []);
    assert.equal(checker.isEnabled(), false);
  });

  it("keeps the actual manager suggestion workflow usable for an unavailable locale", () => {
    const args = {
      locales: ["xx-MISSING"],
      localePaths: [],
      useSystem: false,
      useLocales: true,
      knownWords: [],
      addKnownWords: false,
      checkerPaths: [],
    };
    const manager = main.getInstance(args);
    manager.setGlobalArgs(args);
    assert.deepEqual(manager.suggest({ projectPath: null, relativePath: null }, "word"), []);
    assert.equal(manager.localeCheckers[0].isEnabled(), false);
  });
});
