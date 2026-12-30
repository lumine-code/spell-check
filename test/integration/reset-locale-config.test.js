const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Reset locale configuration", () => {
  let mocks;
  let main, manager;

  function useSystemLocale(environment, language) {
    const detect = manager.detectLocale.bind(manager);
    mocks.method(manager, "detectLocale", () => detect(environment, language));
  }

  beforeEach(async (t) => {
    mocks = t.mock;
    for (const method of ["openExternal", "openPath", "showItemInFolder", "openApplication"])
      t.mock.method(lumine.shell, method, () => Promise.resolve());
    t.mock.method(lumine.application, "openWindow", () => Promise.resolve());
    lumine.config.set("spell-check.useSystem", false);
    lumine.config.set("spell-check.useLocales", true);
    lumine.config.set("spell-check.locales", ["en-US"]);
    main = (await lumine.packages.activatePackage("spell-check")).mainModule;
    manager = main.getInstance(main.globalArgs);
    manager.init();
    assert.deepEqual(
      manager.localeCheckers.map((checker) => checker.locale),
      ["en-US"],
    );
  });

  afterEach(async () => {
    if (lumine.packages.isPackageActive("spell-check"))
      await lumine.packages.deactivatePackage("spell-check");
    if (lumine.packages.isPackageLoaded("spell-check"))
      await lumine.packages.unloadPackage("spell-check");
    for (const setting of ["useSystem", "useLocales", "locales"])
      lumine.config.unset(`spell-check.${setting}`);
    main = manager = null;
  });

  it("redetects the default locale after clearing an explicit locale list", () => {
    useSystemLocale({ LANG: "en_GB.UTF-8" }, "fr-FR");
    lumine.config.set("spell-check.locales", []);
    manager.init();
    assert.deepEqual(manager.locales, ["en_GB"]);
    assert.deepEqual(
      manager.localeCheckers.map((checker) => checker.locale),
      ["en_GB"],
    );
  });

  for (const action of ["reload", "change", "deactivate"]) {
    it(`retires an in-flight native dictionary on ${action}`, async () => {
      const old = manager.localeCheckers[0];
      const pending = old.check({}, "thiss");
      assert.equal(old.spellchecker, null);
      if (action === "reload") manager.reloadLocales();
      if (action === "change") lumine.config.set("spell-check.locales", ["fr-FR"]);
      if (action === "deactivate") manager.deactivate();
      const result = await pending;
      assert.equal(old.isEnabled(), false);
      assert.equal(old.spellchecker, null);
      assert.equal(result.incorrect, undefined);
    });
  }

  it("uses the editor language when the process requests the C locale", () => {
    useSystemLocale({ LANG: "C.UTF-8", LC_ALL: "C.UTF-8" }, "en-GB");
    lumine.config.set("spell-check.locales", []);
    manager.init();
    assert.deepEqual(manager.locales, ["en-GB"]);
    assert.equal(manager.localeCheckers[0].inferredLocale, true);
    manager.reloadLocales();
    manager.init();
    assert.equal(manager.localeCheckers[0].locale, "en-GB");
    assert.equal(manager.localeCheckers[0].inferredLocale, true);
  });

  it("skips neutral and malformed locales without losing script or region information", () => {
    for (const LANG of [
      "C",
      "POSIX",
      "posix.UTF-8",
      "English",
      "bad locale",
      "und",
      "not-a-locale",
      "",
    ]) {
      assert.equal(manager.detectLocale({ LANG }, "zh-Hant-TW"), "zh-Hant-TW", LANG);
    }
    assert.equal(manager.detectLocale({ LC_ALL: "pl_PL.UTF-8", LANG: "fr_FR" }, "de-DE"), "pl_PL");
    assert.equal(manager.detectLocale({ LC_ALL: "C", LANG: "de_DE@euro" }, "en-GB"), "de_DE");
  });

  it("keeps explicitly selected dictionaries and reports a genuine loading failure", (t) => {
    const detect = t.mock.method(manager, "detectLocale", () => {});
    const warning = t.mock.method(lumine.notifications, "addWarning", () => {});
    const previous = lumine.config.get("spell-check.noticesMode");
    try {
      lumine.config.set("spell-check.noticesMode", "popup");
      lumine.config.set("spell-check.locales", ["missing-dictionary"]);
      manager.init();
      const checker = manager.localeCheckers[0];
      assert.equal(detect.mock.callCount(), 0);
      assert.equal(checker.locale, "missing-dictionary");
      assert.equal(checker.inferredLocale, false);
      checker.checkDefaultPaths = false;
      checker.checkDictionaryPath = false;
      t.mock.method(require("../../lib/checker-env"), "isWindows", () => false);
      checker.deferredInit();
      assert.equal(warning.mock.callCount(), 1);
      assert.ok(warning.mock.calls.at(0).arguments[0].includes("missing-dictionary"));
    } finally {
      lumine.config.set("spell-check.noticesMode", previous);
    }
  });

  it("preserves inferred dictionary identities when the empty configuration did not change", async () => {
    await lumine.packages.deactivatePackage("spell-check");
    await lumine.packages.unloadPackage("spell-check");
    lumine.config.set("spell-check.locales", []);
    main = (await lumine.packages.activatePackage("spell-check")).mainModule;
    manager = main.getInstance(main.globalArgs);
    useSystemLocale({ LANG: "en_GB.UTF-8" }, "fr-FR");
    manager.init();
    const checkers = manager.localeCheckers;
    lumine.config.set("spell-check.knownWords", ["OwnedWord"]);
    manager.init();
    assert.equal(manager.localeCheckers, checkers);
    assert.deepEqual(manager.locales, ["en_GB"]);
    lumine.config.unset("spell-check.knownWords");
  });
});
