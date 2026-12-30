const spellchecker = require("@lumine-code/native-spelling");
const pathspec = require("./pathspec");
const env = require("./checker-env");

let debug;

// The most text the Windows spelling service is asked to check in one call.
//
// That service costs about 13ms per kilobyte however the text is divided, so a
// large buffer is not slow through it — it is gone: minutes of checking that the
// consumer's timeout then throws away, while the queue serializes every other
// buffer behind it. This much takes about two seconds, which lint-on-change can
// live with. Hunspell has no such limit; a checker only lands on the service at
// all when no dictionary for its locale could be found anywhere.
const SYSTEM_CHECK_LIMIT = 128 * 1024;

// The locale checker is a checker that takes a locale string (`en-US`) and
// optionally a path and then checks it.
class LocaleChecker {
  static initClass() {
    this.prototype.spellchecker = null;
    this.prototype.locale = null;
    this.prototype.enabled = true;
    this.prototype.reason = null;
    this.prototype.paths = null;
    this.prototype.checkDictionaryPath = true;
    this.prototype.checkDefaultPaths = true;
    // Where the dictionary came from once one is found: a search path, the
    // dictionary packaged with the library, or the operating system's service.
    // Which one it is decides how fast checking will be, so it is worth being
    // able to see.
    this.prototype.source = null;
  }

  constructor(locale, paths, hasSystemChecker, inferredLocale) {
    this.locale = locale;
    this.paths = paths;
    this.enabled = true;
    this.hasSystemChecker = hasSystemChecker;
    this.inferredLocale = inferredLocale;
    if (lumine.config.get("spell-check.enableDebug")) {
      debug = require("debug");
      this.log = debug("spell-check:locale-checker").extend(locale);
    } else {
      this.log = (_) => {};
    }
    this.log(
      "enabled",
      this.isEnabled(),
      "hasSystemChecker",
      this.hasSystemChecker,
      "inferredLocale",
      this.inferredLocale,
    );
  }

  deactivate() {
    this.enabled = false;
    this.spellchecker = null;
    this.lastSuggestion = null;
  }

  getId() {
    return "spell-check:locale:" + this.locale.toLowerCase().replace("_", "-");
  }
  getName() {
    return "Locale Dictionary (" + this.locale + ")";
  }
  getPriority() {
    return 100;
  } // Hard-coded system level data, has no user input.
  isEnabled() {
    return this.enabled;
  }
  getStatus() {
    return this.reason;
  }
  providesSpelling(_args) {
    return this.enabled;
  }
  providesSuggestions(_args) {
    return this.enabled;
  }
  providesAdding(_args) {
    return false;
  }

  check(_args, text, { offsets = false } = {}) {
    if (!this.spellchecker && this.source !== "system" && this.enabled) {
      // Share initialization, but each caller checks its own text.
      this.loading ??= this.loadDictionary().finally(() => {
        this.loading = null;
      });
      return this.loading.then(() => this.checkLoaded(text, offsets));
    }
    return this.checkLoaded(text, offsets);
  }

  async checkLoaded(text, offsets) {
    const id = this.getId();
    if (!this.enabled) {
      return { id, status: this.getStatus() };
    }
    const oversized = this.source === "system" && text.length > SYSTEM_CHECK_LIMIT;
    let incorrect;
    if (!this.spellchecker) {
      // Only automatic Windows checks take this path. An empty probe still
      // distinguishes a missing language from the system size limit.
      incorrect = await spellchecker.checkWindowsSpellingAsync(this.locale, oversized ? "" : text);
      if (!this.enabled) return { id, status: this.getStatus() };
      if (incorrect === null) {
        if (this.spellchecker) return this.checkLoaded(text, offsets);
        this.source = null;
        this.unavailable(this.searchPaths());
        return { id, status: this.getStatus() };
      }
    }
    if (oversized) {
      this.log("refusing oversized text on the system service", text.length);
      return {
        id,
        status:
          `No local dictionary was found for \`${this.locale}\`, and the operating system's ` +
          `spelling service is too slow for a buffer this large.`,
      };
    }
    if (offsets && this.source !== "system" && this.spellchecker.checkSpellingOffsetsAsync) {
      const incorrectOffsets = await this.spellchecker.checkSpellingOffsetsAsync(text);
      if (!this.enabled) return { id, status: this.getStatus() };
      return { id, invertIncorrectAsCorrect: true, incorrectOffsets };
    }
    incorrect ??= await this.spellchecker.checkSpellingAsync(text);
    if (!this.enabled) return { id, status: this.getStatus() };
    if (this.log.enabled) this.log("check", incorrect);
    return { id, invertIncorrectAsCorrect: true, incorrect };
  }

  suggest(args, word) {
    this.deferredInit();
    if (!this.enabled || !this.spellchecker) return [];
    // The local dictionary is immutable for this checker's lifetime.
    // Intentions and manual completion often ask about the same word.
    // System dictionaries can change independently.
    if (this.source === "system" || word.length > 256)
      return this.spellchecker.getCorrectionsForMisspelling(word);
    if (this.lastSuggestion?.word !== word) {
      this.lastSuggestion = {
        word,
        suggestions: this.spellchecker.getCorrectionsForMisspelling(word),
      };
    }
    return this.lastSuggestion.suggestions.slice();
  }

  searchPaths() {
    const searchPaths = this.paths.map((path) => pathspec.getPath(path));

    // Add operating system specific paths to the search list.
    if (this.checkDefaultPaths) {
      if (env.isLinux()) {
        searchPaths.push("/usr/share/hunspell");
        searchPaths.push("/usr/share/myspell");
        searchPaths.push("/usr/share/myspell/dicts");
      }

      if (env.isDarwin()) {
        searchPaths.push("/System/Library/Spelling");
      }
    }

    this.log("checking paths", searchPaths);
    return searchPaths;
  }

  *dictionaries(searchPaths) {
    for (const path of searchPaths) yield { path, source: path };
    if (this.checkDictionaryPath)
      yield { path: spellchecker.getDictionaryPath(), source: "packaged" };
  }

  async loadDictionary() {
    // A development reload can still have the previous native binding in memory.
    if (!spellchecker.Spellchecker.prototype.loadHunspellAsync) return this.deferredInit();
    const paths = this.searchPaths();
    const checker = new spellchecker.Spellchecker();
    for (const { path, source } of this.dictionaries(paths)) {
      const loaded = await checker.loadHunspellAsync(this.locale, path);
      // Configuration changes retire this checker. A synchronous suggestion
      // may also have installed its own dictionary while we were waiting.
      if (!this.enabled || this.spellchecker) return;
      if (loaded) return this.install(checker, source);
    }
    if (env.isWindows() && spellchecker.checkWindowsSpellingAsync) {
      this.source = "system";
      return;
    }
    this.fallback(paths);
  }

  // The suggestions API is synchronous. Normally the check that produced
  // the diagnostic has already loaded the dictionary.
  deferredInit() {
    if (this.spellchecker || !this.enabled) return;
    const paths = this.searchPaths();
    if (this.source === "system") return this.fallback(paths);
    const checker = new spellchecker.Spellchecker();
    checker.setSpellcheckerType(spellchecker.ALWAYS_USE_HUNSPELL);
    for (const { path, source } of this.dictionaries(paths)) {
      if (checker.setDictionary(this.locale, path)) return this.install(checker, source);
    }
    this.fallback(paths);
  }

  install(checker, source) {
    this.log("found checker", source);
    this.lastSuggestion = null;
    this.source = source;
    this.spellchecker = checker;
  }

  fallback(searchPaths) {
    // On Windows, a locale with no Hunspell dictionary anywhere can still be
    // checked through the operating system's spelling API. It is the last
    // resort and not a close one: it costs about 13ms per kilobyte and gets
    // worse as the buffer grows, where Hunspell is closer to 0.05ms. Slow
    // checking beats none for a language nobody ships a dictionary for, but
    // anything with a dictionary must reach it first.
    if (env.isWindows()) {
      const systemChecker = new spellchecker.Spellchecker();
      systemChecker.setSpellcheckerType(spellchecker.ALWAYS_USE_SYSTEM);
      if (systemChecker.setDictionary(this.locale, "")) {
        return this.install(systemChecker, "system");
      }
    }

    this.unavailable(searchPaths);
  }

  unavailable(searchPaths) {
    // If we are using the system checker and we inferred the locale, then we
    // don't want to show an error. This is because the system checker may have
    // handled it already.
    if (this.hasSystemChecker && this.inferredLocale) {
      this.log("giving up quietly because of system checker and inferred locale");
      this.enabled = false;
      this.reason =
        "Cannot load the locale dictionary for `" +
        this.locale +
        "`. No warning because system checker is in use and locale is inferred.";
      return;
    }

    // If we fell through all the if blocks, then we couldn't load the dictionary.
    this.enabled = false;
    this.reason = "Cannot load the locale dictionary for `" + this.locale + "`.";
    const message =
      "The package `spell-check` cannot load the " +
      "checker for `" +
      this.locale +
      "`." +
      " See the settings for ways of changing the languages used, " +
      " resolving missing dictionaries, or hiding this warning.";

    let searches =
      "\n\nThe plugin checked the following paths for dictionary files:\n* " +
      searchPaths.join("\n* ");

    if (!env.useLocales()) {
      searches = "\n\nThe plugin tried to use the system dictionaries to find the locale.";
    }

    const noticesMode = lumine.config.get("spell-check.noticesMode");

    if (noticesMode === "console" || noticesMode === "both") {
      console.log(this.getId(), message + searches);
    }
    if (noticesMode === "popup" || noticesMode === "both") {
      return lumine.notifications.addWarning(message, {
        buttons: [
          {
            className: "btn",
            onDidClick() {
              return lumine.workspace.open("lumine://config/packages/spell-check");
            },
            text: "Settings",
          },
        ],
      });
    }
  }
}
LocaleChecker.initClass();

module.exports = LocaleChecker;
