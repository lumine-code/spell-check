const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const spellchecker = require("@lumine-code/native-spelling");
const LocaleChecker = require("../../lib/locale-checker");
const KnownWordsChecker = require("../../lib/known-words-checker");
const env = require("../../lib/checker-env");

describe("spell checkers", () => {
  it("shares only the last local suggestion and never leaks caller edits", (t) => {
    const checker = new LocaleChecker("en-US", [], false, false);
    const getCorrectionsForMisspelling = t.mock.fn((word) => [word]);
    const dictionary = { getCorrectionsForMisspelling };
    checker.install(dictionary, "packaged");
    checker.suggest({}, "first").pop();
    assert.deepEqual(checker.suggest({}, "first"), ["first"]);
    assert.equal(getCorrectionsForMisspelling.mock.callCount(), 1);
    checker.suggest({}, "second");
    checker.suggest({}, "first");
    assert.equal(getCorrectionsForMisspelling.mock.callCount(), 3);
    checker.install(dictionary, "system");
    checker.suggest({}, "first");
    checker.suggest({}, "first");
    assert.equal(getCorrectionsForMisspelling.mock.callCount(), 5);
    checker.deactivate();
    assert.deepEqual(checker.suggest({}, "first"), []);
  });

  it("loads the bundled English dictionary and returns corrections", async () => {
    const checker = new LocaleChecker("en-US", [], false, false);
    assert.equal(typeof spellchecker.Spellchecker.prototype.loadHunspellAsync, "function");
    const result = await checker.check({}, "correct thiss word");

    assert.equal(checker.isEnabled(), true);
    assert.equal(result.incorrect.length, 1);
    const compact = await checker.check({}, "correct thiss word", { offsets: true });
    assert.deepEqual([...compact.incorrectOffsets], [8, 13]);
    assert.ok(checker.suggest({}, "thiss").includes("this"));
  });

  describe("while the first dictionary is loading", () => {
    let checker, gate, load, check;
    beforeEach((t) => {
      gate = Promise.withResolvers();
      load = t.mock.fn(() => gate.promise);
      check = t.mock.fn(async () => []);
      const original = spellchecker.Spellchecker;
      t.after(() => {
        spellchecker.Spellchecker = original;
      });
      spellchecker.Spellchecker = class {
        loadHunspellAsync(...args) {
          return load(...args);
        }
        checkSpellingAsync(text) {
          return check(text);
        }
        setSpellcheckerType() {}
        setDictionary() {
          return true;
        }
        getCorrectionsForMisspelling() {
          return ["this"];
        }
      };
      checker = new LocaleChecker("en-US", ["first", "second"], false, false);
      checker.checkDefaultPaths = false;
      checker.checkDictionaryPath = false;
    });

    it("shares one load, checks distinct texts and keeps the warm dictionary", async () => {
      const first = checker.check({}, "one");
      const second = checker.check({}, "two");
      assert.equal(load.mock.callCount(), 1);
      assert.equal(check.mock.callCount(), 0);
      gate.resolve(true);
      await Promise.all([first, second]);
      await checker.check({}, "three");
      assert.equal(load.mock.callCount(), 1);
      assert.deepEqual(
        check.mock.calls.map((call) => call.arguments[0]),
        ["one", "two", "three"],
      );
    });

    it("keeps a dictionary installed synchronously for a correction", async () => {
      const pending = checker.check({}, "text");
      assert.deepEqual(checker.suggest({}, "thiss"), ["this"]);
      const current = checker.spellchecker;
      gate.resolve(true);
      await pending;
      assert.ok(checker.spellchecker === current, "the newer checker remains installed");
      assert.equal(check.mock.callCount(), 1);
    });

    for (const found of [true, false]) {
      it(`ignores a retired load resolving to ${found} without further probes or warnings`, async (t) => {
        const fallback = t.mock.method(checker, "fallback");
        const pending = checker.check({}, "discard");
        checker.deactivate();
        gate.resolve(found);
        const result = await pending;
        assert.equal(result.incorrect, undefined);
        assert.equal(checker.spellchecker, null);
        assert.equal(load.mock.callCount(), 1);
        assert.equal(fallback.mock.callCount(), 0);
        assert.equal(check.mock.callCount(), 0);
      });
    }

    it("can retry after an asynchronous loader error", async () => {
      const pending = checker.check({}, "first");
      gate.reject(new Error("load failed"));
      await assert.rejects(pending, /load failed/);
      gate = Promise.withResolvers();
      gate.resolve(true);
      await checker.check({}, "second");
      assert.equal(load.mock.callCount(), 2);
      assert.equal(check.mock.callCount(), 1);
    });
  });

  describe("background checks with the Windows service", () => {
    let checker, check;
    beforeEach((t) => {
      t.mock.method(env, "isWindows", () => true);
      const previous = Object.getOwnPropertyDescriptor(spellchecker, "checkWindowsSpellingAsync");
      t.after(() => {
        if (previous) Object.defineProperty(spellchecker, "checkWindowsSpellingAsync", previous);
        else delete spellchecker.checkWindowsSpellingAsync;
      });
      check = t.mock.fn(async () => []);
      spellchecker.checkWindowsSpellingAsync = check;
      checker = new LocaleChecker("en-GB", [], false, false);
      checker.checkDefaultPaths = false;
      checker.checkDictionaryPath = false;
    });

    it("uses the requested language without opening the service on the renderer", async () => {
      const result = await checker.check({}, "colour");
      assert.deepEqual(result.incorrect, []);
      assert.equal(checker.source, "system");
      assert.equal(checker.spellchecker, null);
      const large = await checker.check({}, "x".repeat(128 * 1024 + 1));
      assert.equal(large.incorrect, undefined);
      assert.match(large.status, /too slow/);
      assert.deepEqual(
        check.mock.calls.map((call) => call.arguments),
        [
          ["en-GB", "colour"],
          ["en-GB", ""],
        ],
      );
    });

    it("reports an unavailable language once and never treats it as an empty result", async (t) => {
      const missing = t.mock.method(checker, "unavailable");
      t.mock.method(lumine.notifications, "addWarning", () => {});
      check.mock.mockImplementation(async () => null);
      const result = await checker.check({}, "colour");
      assert.equal(result.incorrect, undefined);
      assert.match(result.status, /Cannot load/);
      await checker.check({}, "again");
      assert.equal(check.mock.callCount(), 1);
      assert.equal(missing.mock.callCount(), 1);
    });

    it("discards a late service reply after the locale is retired", async (t) => {
      const gate = Promise.withResolvers();
      const started = Promise.withResolvers();
      const missing = t.mock.method(checker, "unavailable");
      check.mock.mockImplementation(() => {
        started.resolve();
        return gate.promise;
      });
      const pending = checker.check({}, "colour");
      await started.promise;
      checker.deactivate();
      gate.resolve(null);
      assert.equal((await pending).incorrect, undefined);
      assert.equal(missing.mock.callCount(), 0);
    });
  });

  describe("when a locale is served by both Hunspell and the system", () => {
    // Whether the machine running this has a Windows spelling service, and
    // which locales it admits to, is not something a spec should depend on.
    // Stand in for both sides so the ordering is what is under test.
    let restore;

    beforeEach(() => {
      const original = spellchecker.Spellchecker;
      restore = () => {
        spellchecker.Spellchecker = original;
      };

      // Captured before any spec redirects `getDictionaryPath`, so pointing it
      // somewhere else genuinely makes the packaged attempt fail.
      const packagedPath = spellchecker.getDictionaryPath();
      built = [];
      spellchecker.Spellchecker = class FakeSpellchecker {
        constructor() {
          this.type = null;
          this.searchedPaths = [];
          built.push(this);
        }

        setSpellcheckerType(type) {
          this.type = type;
        }

        // Both the packaged dictionary and the system service can serve this
        // locale. Only one of them should ever be asked.
        setDictionary(locale, path) {
          this.searchedPaths.push(path);
          return this.type === spellchecker.ALWAYS_USE_HUNSPELL ? path === packagedPath : true;
        }
      };
    });

    afterEach(() => restore());

    let built;

    it("takes the packaged dictionary and never builds the system checker", (t) => {
      t.mock.method(env, "isWindows", () => true);
      const checker = new LocaleChecker("pl-PL", [], false, false);

      checker.deferredInit();

      // The system service answers the same but costs about 13ms per kilobyte
      // against Hunspell's 0.05ms, so it has to come last.
      assert.equal(checker.source, "packaged");
      assert.equal(built.length, 1);
      assert.ok(!built[0].searchedPaths.includes("C:\\"));
    });

    it("falls back to the system service when no dictionary is installed", (t) => {
      t.mock.method(env, "isWindows", () => true);
      t.mock.method(spellchecker, "getDictionaryPath", () => "/no/such/place");
      const checker = new LocaleChecker("pl-PL", [], false, false);

      checker.deferredInit();

      // Slow checking still beats none for a language nobody ships a
      // dictionary for.
      assert.equal(checker.source, "system");
      assert.equal(checker.isEnabled(), true);
    });

    it("refuses a large buffer on the system service instead of wedging the queue", async (t) => {
      // The service costs about 13ms per kilobyte however the text is divided,
      // so a megabyte is half a minute of checking that the consumer's timeout
      // then throws away. Refusal means "no answer", not "no misspellings".
      t.mock.method(env, "isWindows", () => true);
      t.mock.method(spellchecker, "getDictionaryPath", () => "/no/such/place");
      const checker = new LocaleChecker("pl-PL", [], false, false);
      checker.deferredInit();
      assert.equal(checker.source, "system");
      const checked = [];
      checker.spellchecker.checkSpellingAsync = (text) => {
        checked.push(text.length);
        return Promise.resolve([]);
      };

      const result = await checker.check({}, "x".repeat(1024 * 1024));

      assert.equal(result.incorrect, undefined);
      assert.ok(result.status.includes("pl-PL"));
      assert.deepEqual(checked, []);

      // A buffer within the limit is still checked.
      await checker.check({}, "small enough");
      assert.deepEqual(checked, ["small enough".length]);
    });
  });

  it("does not offer the operating system's service for whole-buffer checks on Windows", () => {
    // It exists there, but at 13ms per kilobyte — 35 seconds for a megabyte
    // against 52ms through Hunspell, for identical results — it cannot be used
    // the way this package checks, which is a buffer at a time.
    if (env.isWindows()) {
      assert.equal(env.isSystemSupported(), false);
    } else {
      assert.equal(env.isSystemSupported(), env.isDarwin());
    }
  });

  it("recognizes insensitive and explicitly sensitive known words", () => {
    const checker = new KnownWordsChecker(["Lumine", "!API"]);
    const result = checker.check({}, "lumine LUMINE API api");
    const words = result.correct.map(({ start, end }) => "lumine LUMINE API api".slice(start, end));

    assert.deepEqual(words, ["lumine", "LUMINE", "API"]);
  });

  it("adds known words without mutating the configuration value in place", () => {
    lumine.config.set("spell-check.knownWords", ["first"]);
    const checker = new KnownWordsChecker(["first"]);
    checker.add({}, { word: "second" });

    assert.deepEqual(lumine.config.get("spell-check.knownWords"), ["first", "second"]);
  });
});
