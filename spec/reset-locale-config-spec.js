describe("Reset locale configuration", () => {
  let main, manager;

  function useSystemLocale(environment, language) {
    const detect = manager.detectLocale.bind(manager);
    spyOn(manager, "detectLocale").and.callFake(() => detect(environment, language));
  }

  beforeEach(async () => {
    for (const method of ["openExternal", "openPath", "showItemInFolder", "openApplication"])
      spyOn(lumine.shell, method).and.returnValue(Promise.resolve());
    spyOn(lumine.application, "openWindow").and.returnValue(Promise.resolve());
    lumine.config.set("spell-check.useSystem", false);
    lumine.config.set("spell-check.useLocales", true);
    lumine.config.set("spell-check.locales", ["en-US"]);
    main = (await lumine.packages.activatePackage("spell-check")).mainModule;
    manager = main.getInstance(main.globalArgs);
    manager.init();
    expect(manager.localeCheckers.map((checker) => checker.locale)).toEqual(["en-US"]);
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
    expect(manager.locales).toEqual(["en_GB"]);
    expect(manager.localeCheckers.map((checker) => checker.locale)).toEqual(["en_GB"]);
  });

  it("uses the editor language when the process requests the C locale", () => {
    useSystemLocale({ LANG: "C.UTF-8", LC_ALL: "C.UTF-8" }, "en-GB");
    lumine.config.set("spell-check.locales", []);
    manager.init();
    expect(manager.locales).toEqual(["en-GB"]);
    expect(manager.localeCheckers[0].inferredLocale).toBeTrue();
    manager.reloadLocales();
    manager.init();
    expect(manager.localeCheckers[0].locale).toBe("en-GB");
    expect(manager.localeCheckers[0].inferredLocale).toBeTrue();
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
      expect(manager.detectLocale({ LANG }, "zh-Hant-TW")).withContext(LANG).toBe("zh-Hant-TW");
    }
    expect(manager.detectLocale({ LC_ALL: "pl_PL.UTF-8", LANG: "fr_FR" }, "de-DE")).toBe("pl_PL");
    expect(manager.detectLocale({ LC_ALL: "C", LANG: "de_DE@euro" }, "en-GB")).toBe("de_DE");
  });

  it("keeps explicitly selected dictionaries and reports a genuine loading failure", () => {
    const detect = spyOn(manager, "detectLocale");
    const warning = spyOn(lumine.notifications, "addWarning");
    const previous = lumine.config.get("spell-check.noticesMode");
    try {
      lumine.config.set("spell-check.noticesMode", "popup");
      lumine.config.set("spell-check.locales", ["missing-dictionary"]);
      manager.init();
      const checker = manager.localeCheckers[0];
      expect(detect).not.toHaveBeenCalled();
      expect(checker.locale).toBe("missing-dictionary");
      expect(checker.inferredLocale).toBeFalse();
      checker.checkDefaultPaths = false;
      checker.checkDictionaryPath = false;
      spyOn(require("../lib/checker-env"), "isWindows").and.returnValue(false);
      checker.deferredInit();
      expect(warning).toHaveBeenCalledTimes(1);
      expect(warning.calls.first().args[0]).toContain("missing-dictionary");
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
    expect(manager.localeCheckers).toBe(checkers);
    expect(manager.locales).toEqual(["en_GB"]);
    lumine.config.unset("spell-check.knownWords");
  });
});
