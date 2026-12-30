const { checkText, checkResults } = require("./text-budget");
const env = require("./checker-env");
const { isDeepStrictEqual } = require("node:util");
let debug;

// Environment locales may include a codeset and a POSIX modifier. Neither
// belongs to a dictionary name, and C/POSIX carry no language preference.
function dictionaryLocale(value) {
  if (typeof value !== "string") return;
  const [tag] = value.trim().split(/[.@]/, 1);
  if (!tag || /^(?:C|POSIX)$/i.test(tag)) return;
  try {
    const locale = new Intl.Locale(tag.replaceAll("_", "-"));
    // Intl.Locale accepts language names such as "English" syntactically.
    if (!locale.language || !Intl.DateTimeFormat.supportedLocalesOf(locale.language).length) return;
    return tag.includes("_") ? locale.baseName.replaceAll("-", "_") : locale.baseName;
  } catch {
    return;
  }
}

// Keep half-open UTF-16 offsets throughout. Hunspell already returns ordered,
// separated words. Only object-based providers need sorting and coalescing.
function mergeRanges(ranges) {
  const merged = [];
  for (const { start, end } of ranges.sort((a, b) => a.start - b.start)) {
    if (!(end > start)) continue;
    const last = merged.length - 1;
    if (last >= 0 && start <= merged[last]) merged[last] = Math.max(merged[last], end);
    else merged.push(start, end);
  }
  return merged;
}

function intersectSortedRanges(a, b) {
  const out = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const start = Math.max(a[i], b[j]);
    const end = Math.min(a[i + 1], b[j + 1]);
    if (start < end) out.push(start, end);
    if (a[i + 1] < b[j + 1]) i += 2;
    else j += 2;
  }
  return out;
}

class SpellCheckerManager {
  // The singleton can change dictionaries or providers while a check awaits.
  // Lazy construction of an already configured checker keeps this revision.
  checkConfigurationRevision = 0;

  static initClass() {
    this.prototype.checkers = [];
    this.prototype.checkerPaths = [];
    this.prototype.checkersByPath = new Map();
    this.prototype.locales = [];
    this.prototype.configuredLocales = [];
    this.prototype.localePaths = [];
    this.prototype.useLocales = false;
    this.prototype.systemChecker = null;
    this.prototype.knownWordsChecker = null;
    this.prototype.localeCheckers = null;
    this.prototype.knownWords = [];
    this.prototype.addKnownWords = false;
  }

  setGlobalArgs(data) {
    // Check to see if any values have changed. When they have, then clear out
    // the applicable checker which forces a reload. We have three basic
    // checkers that are packaged in this:
    // - system: Used for the built-in checkers for Windows and Mac
    // - knownWords: For a configuration-based collection of known words
    // - locale: For linux or when SPELLCHECKER_PREFER_HUNSPELL is set

    // Handle known words checker.
    let removeKnownWordsChecker = false;

    if (!isDeepStrictEqual(this.knownWords, data.knownWords)) {
      this.knownWords = data.knownWords;
      removeKnownWordsChecker = true;
    }
    if (this.addKnownWords !== data.addKnownWords) {
      this.addKnownWords = data.addKnownWords;
      removeKnownWordsChecker = true;
    }

    if (removeKnownWordsChecker && this.knownWordsChecker) {
      this.removeSpellChecker(this.knownWordsChecker);
      this.knownWordsChecker = null;
    }

    // Handle system checker. We also will remove the locale checkers if we
    // change the system checker because we show different messages if we cannot
    // find a locale based on the use of the system checker.
    let removeSystemChecker = false;
    let removeLocaleCheckers = false;

    if (this.useSystem !== data.useSystem) {
      this.useSystem = data.useSystem;
      removeSystemChecker = true;
      removeLocaleCheckers = true;
    }

    if (removeSystemChecker && this.systemChecker) {
      this.removeSpellChecker(this.systemChecker);
      this.systemChecker = null;
    }

    // Handle locale checkers.
    if (!isDeepStrictEqual(this.configuredLocales, data.locales)) {
      // Keep the requested list separate from the inferred effective locale.
      // Clearing an explicit list must trigger default detection again.
      this.configuredLocales = [...data.locales];
      this.locales = data.locales;
      removeLocaleCheckers = true;
    }
    if (!isDeepStrictEqual(this.localePaths, data.localePaths)) {
      this.localePaths = data.localePaths;
      removeLocaleCheckers = true;
    }
    if (this.useLocales !== data.useLocales) {
      this.useLocales = data.useLocales;
      removeLocaleCheckers = true;
    }

    if (removeKnownWordsChecker || removeSystemChecker || removeLocaleCheckers)
      this.checkConfigurationRevision++;

    if (removeLocaleCheckers) this.clearLocaleCheckers();
  }

  /**
   * Teaches the known-words checker a word.
   *
   * Not gated by `addKnownWords`: that setting decides whether the action is
   * offered in a menu, not whether the editor can learn a word — a command that
   * says "add this word" is the user asking outright.
   * @param {string} word
   */
  addKnownWord(word) {
    this.init();
    return this.knownWordsChecker.add({}, { word });
  }

  addCheckerPath(checkerPath) {
    if (this.checkersByPath.has(checkerPath)) return this.checkersByPath.get(checkerPath);

    // Load the given path via require.
    let checker = require(checkerPath);

    // If this a ES6 module, then we need to construct it. We require
    // the coders to export it as `default` since we don't have another
    // way of figuring out which object to instantiate.
    if (checker.default) {
      checker = new checker.default();
    }

    // Add in the resulting checker and retain its identity for service teardown.
    this.addPluginChecker(checker);
    this.checkersByPath.set(checkerPath, checker);
    return checker;
  }

  removeCheckerPath(checkerPath) {
    const checker = this.checkersByPath.get(checkerPath);
    if (!checker) return false;

    this.checkersByPath.delete(checkerPath);
    this.checkerPaths = this.checkerPaths.filter(
      (registeredPath) => registeredPath !== checkerPath,
    );
    this.removeSpellChecker(checker);
    this.checkConfigurationRevision++;
    if (typeof checker.deactivate === "function") checker.deactivate();
    return true;
  }

  addPluginChecker(checker) {
    // Add the spell checker to the list.
    this.checkConfigurationRevision++;
    return this.addSpellChecker(checker);
  }

  addSpellChecker(checker) {
    return this.checkers.push(checker);
  }

  removeSpellChecker(spellChecker) {
    return (this.checkers = this.checkers.filter((plugin) => plugin !== spellChecker));
  }

  async check(args, text, words) {
    checkText(text.length);
    // Make sure our deferred initialization is done.
    this.init();

    const { correct, incorrect } = await this.gatherRanges(args, text);

    // If we don't have any incorrect spellings, then there is nothing to worry
    // about, so just return and stop processing.
    if (incorrect.length === 0) {
      this.log("no spelling errors");
      return { misspellings: [] };
    }

    // Remove all of the confirmed correct words from the resulting incorrect
    // list. This allows us to have correct-only providers as opposed to only
    // incorrect providers.
    let ranges = incorrect;
    if (correct.length > 0) {
      ranges = await this.confirmRemainders(args, text, incorrect, correct);
      if (ranges.length === 0) {
        this.log("no spelling after the correct ranges");
        return { misspellings: [] };
      }
    }

    // A single Hunspell result consists exclusively of individual words.
    // A plugin range, by contrast, can span whitespace or multiple lines.
    if (ranges instanceof Uint32Array) checkResults(ranges.length / 2, args.maxResults ?? Infinity);
    if (this.log.enabled) this.log("check intersections", ranges);

    // Advance the line and range cursors independently. A provider can
    // report a single range spanning several lines or many words per line.
    let row = 0;
    let lineStart = 0;
    const misspellings = [];
    for (let i = 0; lineStart < text.length && i < ranges.length; row++) {
      const newline = text.indexOf("\n", lineStart);
      const lineEnd = newline < 0 ? text.length : newline;
      while (i < ranges.length && ranges[i] < lineEnd) {
        const end = ranges[i + 1];
        const clipped = [Math.max(lineStart, ranges[i]), Math.min(lineEnd, end)];
        this.addMisspellings(misspellings, row, clipped, lineStart, text, args.maxResults, words);
        if (end > lineEnd) break;
        i += 2;
      }
      lineStart = lineEnd + 1;
    }

    // Return the resulting misspellings.
    return { misspellings };
  }

  /**
   * Asks every enabled checker about `text` and reduces the answers to two
   * flat lists of half-open index ranges, each sorted and disjoint: what some
   * checker confirmed correct, and what *every* checker that reports
   * misspellings agrees is one.
   * @param {Object} args
   * @param {string} text
   * @returns {Promise<Object>} `{ correct, incorrect }`.
   */
  async gatherRanges(args, text) {
    // For every registered spellchecker, we need to find out the ranges in the
    // text that the checker confirms are correct or indicates is a misspelling.
    // We keep these as separate lists since the different checkers may indicate
    // the same range for either and we need to be able to remove confirmed words
    // from the misspelled ones.
    const promises = [];
    for (const checker of this.checkers) {
      if (!checker.isEnabled() || !checker.providesSpelling(args)) continue;
      if (checker === this.knownWordsChecker && text.length > 8192) {
        promises.push(checker.checkDocument(text));
      } else if (this.localeCheckers?.includes(checker)) {
        promises.push(checker.check(args, text, { offsets: true }));
      } else {
        promises.push(checker.check(args, text));
      }
    }

    const allResults = await Promise.all(promises);
    if (this.log.enabled) {
      this.log("check results", allResults, text);
    }

    const correct = [];
    let incorrect = null;
    for (const result of allResults) {
      if (!result.invertIncorrectAsCorrect && result.correct) {
        for (const range of result.correct) correct.push(range);
      }
      // An unavailable dictionary abstains. An empty answer accepts all
      // words. The result limit only applies after intersecting all votes.
      const offsets =
        result.incorrectOffsets ?? (result.incorrect && mergeRanges([...result.incorrect]));
      if (offsets) {
        incorrect = incorrect === null ? offsets : intersectSortedRanges(incorrect, offsets);
      }
    }
    return { correct: incorrect?.length ? mergeRanges(correct) : [], incorrect: incorrect ?? [] };
  }

  /**
   * Subtracts the confirmed correct ranges, then asks again about whatever that
   * left behind.
   *
   * The checkers do not agree on where a word ends. Hunspell reports each run of
   * letters, so `graviss-sofistik` comes back as two misspellings, while the
   * Windows spelling service reports the whole of it as one — and the known-words
   * checker marks the parts it knows, because a dictionary flags a compound one
   * part at a time and the two would not line up otherwise. Subtracting the parts
   * from the whole then leaves text that no checker ever judged: the hyphen
   * between two known words, reported as "- is not in the dictionary", or
   * `.source` where only `graviss` is known, reported although `source` is a
   * word.
   *
   * A range the subtraction left untouched is already an answer and stands. Only
   * the remainders go back to the checkers — in one pass, and without the correct
   * ranges, which have had their say — and only what is flagged a second time is
   * reported, at whatever narrower range that pass gives it.
   * @param {Object} args
   * @param {string} text
   * @param {Array|Uint32Array} incorrect - Sorted, disjoint offset pairs.
   * @param {Array} correct - Sorted, disjoint offset pairs.
   * @returns {Promise<Array>} Sorted, disjoint offset pairs.
   */
  async confirmRemainders(args, text, incorrect, correct) {
    const kept = [];
    const segments = [];
    let probe = "";
    const append = (start, end) => {
      if (start >= end) return;
      segments.push({ probeStart: probe.length, textStart: start, length: end - start });
      probe += text.slice(start, end) + "\n";
    };

    let j = 0;
    for (let i = 0; i < incorrect.length; i += 2) {
      let start = incorrect[i];
      const end = incorrect[i + 1];
      while (j < correct.length && correct[j + 1] <= start) j += 2;
      if (j === correct.length || correct[j] >= end) {
        kept.push(start, end);
        continue;
      }
      for (let k = j; k < correct.length && correct[k] < end; k += 2) {
        append(start, correct[k]);
        start = correct[k + 1];
        if (start >= end) break;
      }
      append(start, end);
    }
    if (!segments.length) return kept;

    const { incorrect: reflagged } = await this.gatherRanges(args, probe);
    // A provider can flag several probe lines together. Translate each
    // fragment separately and merge it with the unchanged ranges in order.
    const out = [];
    let next = 0;
    let cursor = 0;
    for (const { probeStart, textStart, length } of segments) {
      while (next < kept.length && kept[next] < textStart) {
        out.push(kept[next], kept[next + 1]);
        next += 2;
      }
      const limit = probeStart + length;
      while (cursor < reflagged.length && reflagged[cursor] < limit) {
        const start = Math.max(probeStart, reflagged[cursor]);
        const end = Math.min(limit, reflagged[cursor + 1]);
        if (start < end) out.push(textStart + start - probeStart, textStart + end - probeStart);
        if (reflagged[cursor + 1] > limit) break;
        cursor += 2;
      }
    }
    while (next < kept.length) out.push(kept[next++]);
    return out;
  }

  suggest(args, word) {
    // Make sure our deferred initialization is done.
    let checker, index, key, priority, suggestion;
    this.init();

    // Gather up a list of corrections and put them into a custom object that has
    // the priority of the plugin, the index in the results, and the word itself.
    // We use this to intersperse the results together to avoid having the
    // preferred answer for the second plugin below the least preferred of the
    // first.
    const suggestions = [];

    for (checker of this.checkers) {
      // We only care if this plugin contributes to checking to suggestions.
      if (!checker.isEnabled() || !checker.providesSuggestions(args)) {
        continue;
      }

      // Get the suggestions for this word.
      index = 0;
      priority = checker.getPriority();

      for (suggestion of checker.suggest(args, word)) {
        suggestions.push({
          isSuggestion: true,
          priority,
          index: index++,
          suggestion,
          label: suggestion,
        });
      }
    }

    // Once we have the suggestions, then sort them to intersperse the results.
    let keys = Object.keys(suggestions).sort(function (key1, key2) {
      const value1 = suggestions[key1];
      const value2 = suggestions[key2];
      const weight1 = value1.priority + value1.index;
      const weight2 = value2.priority + value2.index;

      if (weight1 !== weight2) {
        return weight1 - weight2;
      }

      return value1.suggestion.localeCompare(value2.suggestion);
    });

    // Go through the keys and build the final list of suggestions. As we go
    // through, we also want to remove duplicates.
    const results = [];
    const seen = new Set();
    for (key of keys) {
      const s = suggestions[key];
      if (seen.has(s.suggestion)) {
        continue;
      }
      results.push(s);
      seen.add(s.suggestion);
    }

    // We also grab the "add to dictionary" listings.
    const that = this;
    keys = Object.keys(this.checkers).sort(function (key1, key2) {
      const value1 = that.checkers[key1];
      const value2 = that.checkers[key2];
      return value1.getPriority() - value2.getPriority();
    });

    for (key of keys) {
      // We only care if this plugin contributes to checking to suggestions.
      checker = this.checkers[key];
      if (!checker.isEnabled() || !checker.providesAdding(args)) {
        continue;
      }

      // Add all the targets to the list.
      const targets = checker.getAddingTargets(args);
      for (let target of targets) {
        target.plugin = checker;
        target.word = word;
        target.isSuggestion = false;
        results.push(target);
      }
    }

    // Return the resulting list of options.
    return results;
  }

  addMisspellings(misspellings, row, range, lineBeginIndex, text, maxResults = Infinity, words) {
    // Nothing to mark. A range clipped to an empty line spans no text at all,
    // and an empty range would be reported as a misspelling of nothing.
    if (range[1] <= range[0]) return;

    // Get the substring of text, if there is no space, then we can just return
    // the entire result.
    const substring = text.substring(range[0], range[1]);

    if (/\s/.test(substring)) {
      // A provider can flag a whole line. Stop at the result budget without
      // splitting the remaining text into a potentially huge array.
      const pattern = /\S+/g;
      const column = range[0] - lineBeginIndex;
      let word;
      while ((word = pattern.exec(substring))) {
        checkResults(misspellings.length + 1, maxResults);
        words?.push(word[0]);
        misspellings.push([
          [row, column + word.index],
          [row, column + pattern.lastIndex],
        ]);
      }
      return;
    }

    // There were no spaces, so just return the entire list.
    checkResults(misspellings.length + 1, maxResults);
    words?.push(substring);
    return misspellings.push([
      [row, range[0] - lineBeginIndex],
      [row, range[1] - lineBeginIndex],
    ]);
  }

  detectLocale(environment = process.env, language = globalThis.window?.navigator?.language) {
    return (
      dictionaryLocale(environment.LC_ALL) ??
      dictionaryLocale(environment.LANG) ??
      dictionaryLocale(language) ??
      dictionaryLocale(Intl.DateTimeFormat().resolvedOptions().locale) ??
      "en_US"
    );
  }

  init() {
    // Set up logging.
    if (lumine.config.get("spell-check.enableDebug")) {
      debug = require("debug");
      this.log = debug("spell-check:spell-check-manager");
    } else {
      this.log = () => {};
    }

    // Set up the system checker, where the platform has one that can check a
    // whole buffer at a time — without the support check this added a checker
    // that could never answer.
    const hasSystemChecker = this.useSystem && env.isSystemSupported();
    if (hasSystemChecker && this.systemChecker === null) {
      const SystemChecker = require("./system-checker");
      this.systemChecker = new SystemChecker();
      this.addSpellChecker(this.systemChecker);
    }

    // Set up the known words.
    if (this.knownWordsChecker === null) {
      const KnownWordsChecker = require("./known-words-checker");
      this.knownWordsChecker = new KnownWordsChecker(this.knownWords);
      this.knownWordsChecker.enableAdd = this.addKnownWords;
      this.addSpellChecker(this.knownWordsChecker);
    }

    // See if we need to initialize the built-in checkers.
    if (this.useLocales && this.localeCheckers === null) {
      // Rebuilding a checker must preserve the distinction between an
      // inferred locale and an explicitly requested dictionary.
      const inferredLocale = this.configuredLocales.length === 0;
      this.locales = inferredLocale ? [this.detectLocale()] : this.configuredLocales;
      this.localeCheckers = [];
      const LocaleChecker = require("./locale-checker");
      for (const locale of this.locales) {
        const checker = new LocaleChecker(
          locale,
          this.localePaths,
          hasSystemChecker,
          inferredLocale,
        );
        this.addSpellChecker(checker);
        this.localeCheckers.push(checker);
      }
    }
  }

  deactivate() {
    this.checkConfigurationRevision++;
    for (const checker of this.checkers) {
      if (typeof checker.deactivate === "function") checker.deactivate();
    }
    this.checkers = [];
    this.checkerPaths = [];
    this.checkersByPath = new Map();
    this.locales = [];
    this.configuredLocales = [];
    this.localePaths = [];
    this.useSystem = false;
    this.useLocales = false;
    this.knownWords = [];
    this.addKnownWords = false;

    this.systemChecker = null;
    this.localeCheckers = null;
    return (this.knownWordsChecker = null);
  }

  reloadLocales() {
    if (!this.localeCheckers) return;
    this.checkConfigurationRevision++;
    this.clearLocaleCheckers();
  }

  clearLocaleCheckers() {
    for (const checker of this.localeCheckers ?? []) {
      checker.deactivate();
      this.removeSpellChecker(checker);
    }
    this.localeCheckers = null;
  }

  reloadKnownWords() {
    if (this.knownWordsChecker) {
      this.checkConfigurationRevision++;
      this.removeSpellChecker(this.knownWordsChecker);
      return (this.knownWordsChecker = null);
    }
  }
}
SpellCheckerManager.initClass();

const manager = new SpellCheckerManager();
module.exports = manager;
