const { setImmediate: yieldTurn } = require("node:timers/promises");

class KnownWordsChecker {
  constructor(knownWords = []) {
    this.enableAdd = false;
    this.setKnownWords(knownWords);
  }

  deactivate() {}

  getId() {
    return "spell-check:known-words";
  }

  getName() {
    return "Known Words";
  }

  getPriority() {
    return 10;
  }

  // Enabled when there is anything to contribute: words to accept, or the action
  // that adds one. Without the second clause the action was unreachable from an
  // empty list — which is exactly when a user wants to start filling it.
  isEnabled() {
    return this.enableAdd || this.sensitive.size > 0 || this.insensitive.size > 0;
  }

  getStatus() {
    return "Working correctly.";
  }

  providesSpelling() {
    return this.sensitive.size > 0 || this.insensitive.size > 0;
  }

  providesSuggestions() {
    return false;
  }

  providesAdding() {
    return this.enableAdd;
  }

  isKnown(word, { sensitive, insensitive } = this) {
    return (
      sensitive.has(word) || (insensitive.size > 0 && insensitive.has(word.toLocaleLowerCase()))
    );
  }

  check(_args, text) {
    return this.scan(text, false).next().value;
  }

  // Keep the synchronous provider API for callers checking a short value.
  // Whole-buffer lint runs beside input and scrolling in the renderer.
  async checkDocument(text) {
    const scan = this.scan(text, true);
    let deadline = performance.now() + 2;
    let batches = 0;
    for (let step = scan.next(); ; step = scan.next()) {
      if (step.done) return step.value;
      if (++batches < 8 && performance.now() < deadline) continue;
      await yieldTurn();
      batches = 0;
      deadline = performance.now() + 2;
    }
  }

  *scan(text, cooperative) {
    const correct = [];
    if (!this.providesSpelling()) return { id: this.getId(), correct };
    // Keep one dictionary snapshot through the yields. Remember repeated
    // names only for this check, with a bound on both count and word size.
    const words = { sensitive: this.sensitive, insensitive: this.insensitive };
    const cache = new Map();
    const known = (word) => {
      const cached = cache.get(word);
      if (cached !== undefined) return cached;
      const result = this.isKnown(word, words);
      if (cache.size < 2048 && word.length <= 64) cache.set(word, result);
      return result;
    };
    let probes = 0;
    // Keep technical names whole, including digits/dots, hyphens and
    // apostrophes — `i3.large`, `tree-sitter`, `o'clock`.
    const tokenPattern = /[\p{L}\p{M}\p{N}.'’-]+/gu;
    // The same token's letter runs. A dictionary splits a compound and flags
    // only the part it does not know, so a known word inside one has to be
    // marked at that granularity too, or the two never line up: `SOFiSTiK` was
    // accepted on its own while `to-SOFiSTiK` stayed underlined.
    const partPattern = /[\p{L}\p{M}]+/gu;

    for (let match; (match = tokenPattern.exec(text));) {
      if (cooperative && ++probes % 128 === 0) yield;
      const token = match[0];
      if (known(token)) {
        correct.push({ start: match.index, end: match.index + token.length });
        continue;
      }

      // A sentence dot is not part of a configured compound. Try the exact
      // token first so meaningful dots in technical names keep their identity.
      if (token.startsWith(".") || token.endsWith(".")) {
        let leadingDots = 0,
          trailingEnd = token.length;
        while (token[leadingDots] === ".") leadingDots++;
        if (leadingDots === token.length) continue;
        while (token[trailingEnd - 1] === ".") trailingEnd--;
        const range = [
          [0, trailingEnd],
          [leadingDots, token.length],
          [leadingDots, trailingEnd],
        ].find(([start, end]) => known(token.slice(start, end)));
        if (range) {
          correct.push({ start: match.index + range[0], end: match.index + range[1] });
          continue;
        }
      }

      partPattern.lastIndex = 0;
      for (let part; (part = partPattern.exec(token));) {
        if (part[0].length === token.length) break;
        if (cooperative && ++probes % 128 === 0) yield;
        if (known(part[0])) {
          const start = match.index + part.index;
          correct.push({ start, end: start + part[0].length });
        }
      }
    }

    return { id: this.getId(), correct };
  }

  suggest() {
    return [];
  }

  getAddingTargets() {
    return this.enableAdd ? [{ sensitive: false, label: `Add to ${this.getName()}` }] : [];
  }

  add(_args, target) {
    const knownWords = [...lumine.config.get("spell-check.knownWords")];
    if (!knownWords.includes(target.word)) knownWords.push(target.word);
    return lumine.config.set("spell-check.knownWords", knownWords);
  }

  setAddKnownWords(newValue) {
    this.enableAdd = newValue;
  }

  setKnownWords(knownWords = []) {
    this.sensitive = new Set();
    this.insensitive = new Set();

    for (const entry of knownWords) {
      if (typeof entry !== "string" || entry.length === 0) continue;
      if (entry.startsWith("!")) this.sensitive.add(entry.slice(1));
      else this.insensitive.add(entry.toLocaleLowerCase());
    }
  }
}

module.exports = KnownWordsChecker;
