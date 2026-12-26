const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const spellchecker = require("@lumine-code/native-spelling");
const LocaleChecker = require("../../lib/locale-checker");
const KnownWordsChecker = require("../../lib/known-words-checker");
const env = require("../../lib/checker-env");

describe("spell checkers", () => {
  it("loads the bundled English dictionary and returns corrections", async () => {
    const checker = new LocaleChecker("en-US", [], false, false);
    const result = await checker.check({}, "correct thiss word");

    assert.equal(checker.isEnabled(), true);
    assert.equal(result.incorrect.length, 1);
    assert.ok(checker.suggest({}, "thiss").includes("this"));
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
