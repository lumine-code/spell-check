const { Point, Range } = require("lumine");
let scopeDescriptorMatchesSelector;

// Automatic results are disjoint and ordered. Use the first end at or
// beyond the caret to preserve the inclusive hit at the end of a word.
function rangeAt(messages, point) {
  let low = 0;
  let high = messages.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    const range = Range.fromObject(messages[mid].location.position);
    if (range.end.isLessThan(point)) low = mid + 1;
    else high = mid;
  }
  if (low === messages.length) return null;
  const range = Range.fromObject(messages[low].location.position);
  return range.containsPoint(point) ? range : null;
}

// Tests whether a grammar's root scope matches a scope specified in the
// `grammars` setting. Allows for a more generic name in the setting (e.g.,
// `source` to match all `source.[x]` grammars).
function topLevelScopeMatches(grammar, scope) {
  if (scope === grammar) return true;
  if (grammar.startsWith(`${scope}.`)) {
    return true;
  }
  return false;
}

// One editor's spell checking: whether its grammar is checked, which parts of it
// are, and the misspellings the last check found.
//
// The last result is kept because the code actions need it. Working out which
// word the cursor is in by checking again would cost a whole-buffer pass, and
// the answer is already here.
module.exports = class EditorChecker {
  constructor(editor, getRuntime, diagnostics) {
    this.editor = editor;
    this.diagnostics = diagnostics;
    this.getRuntime = getRuntime;
    this.active = true;
    this.messages = [];
    // A checked selection's misspellings, kept separately because they outlive
    // an ordinary lint of the same buffer — that is the whole point of the
    // command, since such a file usually has nothing to report. Corrections
    // have to reach them too, or a word is underlined with no way to act on it.
    this.selectionMessages = [];
  }

  destroy() {
    this.destroyed = true;
    this.lintGeneration = (this.lintGeneration || 0) + 1;
    this.limitNotification?.dismiss();
    this.queue?.cancel(this.editor);
    this.messages = [];
    this.selectionMessages = [];
  }

  /**
   * Records what a checked selection found, so corrections reach those words.
   * @param {Array} messages
   */
  setSelectionMessages(messages) {
    // Selections arrive in creation order. Leave the published array alone.
    this.selectionMessages =
      messages.length < 2
        ? messages
        : messages.toSorted((a, b) =>
            Range.fromObject(a.location.position).start.compare(
              Range.fromObject(b.location.position).start,
            ),
          );
  }

  // Whether the user has switched checking off for this editor.
  setActive(active) {
    this.active = active;
  }

  /**
   * The linter messages for this editor.
   * @param {Object} [options]
   * @param {AbortSignal} [options.signal] - Cancels a pending grammar wait.
   * @returns {Promise<Array|null>} Null leaves the previous messages alone;
   *   an empty array clears them.
   */
  async lint(options) {
    const generation = (this.lintGeneration = (this.lintGeneration || 0) + 1);
    const revision = this.editor.getBuffer().getTextRevision();
    const grammar = this.editor.getGrammar();
    try {
      const messages = await this.check(options);
      if (generation !== this.lintGeneration) return null;
      this.limitNotification?.dismiss();
      this.limitNotification = null;
      if (messages !== null) {
        this.messages = messages;
        this.messageRevision = revision;
        this.messageGrammar = grammar;
      }
      return messages;
    } catch (error) {
      if (generation !== this.lintGeneration) return null;
      if (error.code !== "ERR_SPELL_CHECK_LIMIT") throw error;
      this.messages = [];
      this.limitNotification ??= lumine.notifications.addWarning("Spell checking paused", {
        detail: error.message,
        persistent: true,
      });
      return [];
    }
  }

  // The same scoped check serves an explicit whole-file request without
  // replacing the automatic linter's cached messages or queued request.
  async check({ signal, kind } = {}) {
    if (this.destroyed || signal?.aborted) return null;
    if (!this.active || !this.spellCheckCurrentGrammar()) {
      return [];
    }

    const runtime = this.getRuntime();
    if (!runtime) return null;
    const { manager, queue } = runtime;
    this.queue = queue;
    const allowedScopes = this.getSpellCheckScopesForCurrentGrammar();
    const excludedScopes = lumine.config.get("spell-check.excludedScopes") || [];
    // Unrestricted results need no syntax lookup. Scope lookup can be more
    // expensive than building the messages, even after parsing has settled.
    const filtering = Array.isArray(allowedScopes) || excludedScopes.length > 0;
    const input = queue.captureInput(manager, this.editor.getBuffer());
    const grammar = this.editor.getGrammar();
    const current = () =>
      !this.destroyed &&
      this.active &&
      !this.editor.isDestroyed() &&
      !signal?.aborted &&
      this.getRuntime() === runtime &&
      this.editor.getBuffer() === input.buffer &&
      this.editor.getGrammar() === grammar &&
      queue.isCurrentInput(input);
    const result = await queue.check(input.manager, this.editor, { kind, signal, withWords: true });
    if (result === null || !current()) {
      return null;
    }
    const { misspellings, words } = result;

    let scopes;
    if (misspellings.length > 0 && filtering) {
      // Before parsing, scope lookup returns only the root scope. Waiting here
      // keeps code in GFM fences and injected languages out of prose results.
      const settled = await this.editor.whenGrammarSettled({ signal });
      // A false result means the parse cannot safely answer the scope question:
      // the editor or grammar changed, the request was aborted, or parsing
      // failed. Null leaves the previous messages alone; the linter clears them
      // with the editor or schedules a fresh check for the new buffer state.
      if (!settled || !current()) return null;
      scopes = await this.editor.getScopeDescriptorsForBufferPositions(
        misspellings.map((range) => range[0]),
        { signal },
      );
      if (!scopes || !current()) return null;
    }
    return this.buildMessages(misspellings, scopes, { allowedScopes, excludedScopes, words });
  }

  buildMessages(
    misspellings,
    scopes,
    {
      allowedScopes,
      excludedScopes = lumine.config.get("spell-check.excludedScopes") || [],
      words,
    } = {},
  ) {
    const severity = lumine.config.get("spell-check.severity") || "hint";
    const filePath = this.editor.getPath();
    // A buffer that has never been saved has no path for a message to name, so
    // it names the buffer instead.
    const target = filePath ? { file: filePath } : { buffer: this.editor.getBuffer() };

    const filtering = Array.isArray(allowedScopes) || excludedScopes.length > 0;

    // A code cell may have thousands of dictionary hits but only a few
    // distinct scope paths. Keep decisions local to this result so a grammar,
    // settings or selection change can never reuse an obsolete exclusion.
    const exclusions = filtering ? new Map() : null;
    // The syntax worker interns immutable paths. Repeated hits can use
    // identity without serializing every name again.
    const immutable = filtering ? new WeakMap() : null;
    const messages = [];
    for (let index = 0; index < misspellings.length; index++) {
      const misspelling = misspellings[index];
      if (filtering) {
        const scope =
          scopes?.[index] ?? this.editor.scopeDescriptorForBufferPosition(misspelling[0]);
        const names = Array.isArray(scope) ? scope : scope.getScopesArray();
        let excluded = immutable.get(names);
        if (excluded === undefined) {
          const key = JSON.stringify(names);
          excluded = exclusions.get(key);
          if (excluded === undefined) {
            excluded = this.scopeIsExcluded(names, allowedScopes, excludedScopes);
            if (exclusions.size < 512) exclusions.set(key, excluded);
          }
          if (Object.isFrozen(names)) immutable.set(names, excluded);
        }
        if (excluded) continue;
      }

      const word = words?.[index] ?? this.editor.getTextInBufferRange(misspelling);
      messages.push({
        severity,
        excerpt: `${word} is not in the dictionary`,
        location: { ...target, position: misspelling.map((point) => point.slice()) },
      });
    }

    return messages;
  }

  /**
   * The range of the misspelling at a position, if there is one.
   *
   * Separate from `correctionsAt` because asking the dictionary for suggestions
   * costs about 26ms, and a caller that only needs to know which word it is
   * should not pay for a list it throws away.
   * @param {Object} bufferPosition
   * @returns {Object|null} A `Range`, or null away from a misspelling.
   */
  misspellingAt(bufferPosition) {
    const point = Point.fromObject(bufferPosition);
    if (
      this.active &&
      this.messages.length &&
      (!this.messageGrammar || this.editor.getGrammar() === this.messageGrammar)
    ) {
      const current =
        this.messageRevision === undefined ||
        this.editor.getBuffer().getTextRevision() === this.messageRevision;
      const hit = current ? rangeAt(this.messages, point) : this.liveRangeAt(point);
      if (hit) return hit;
    }
    return rangeAt(this.selectionMessages, point);
  }

  liveRangeAt(point) {
    // A preceding edit can move a word while the next lint is pending.
    // Only a live underline can supply its new position. A retired marker
    // can still be in the registry until the next publication.
    const live = this.diagnostics?.current?.getMessagesAtPosition(this.editor, point) ?? [];
    for (const message of live) {
      if (message.linterName !== "Spell Check" || !message.location.displayRange) continue;
      const range = Range.fromObject(message.location.displayRange);
      if (!range.containsPoint(point)) continue;
      const { start, end } = range;
      if (start.row !== end.row || range.isEmpty()) continue;
      // Keep the underline while typing, but never offer to replace
      // only a prefix or suffix if the edit extended the word.
      const from = Math.max(0, start.column - 2);
      const context = this.editor.getTextInBufferRange([
        [start.row, from],
        [end.row, end.column + 2],
      ]);
      const before = context.slice(0, start.column - from);
      const after = context.slice(end.column - from);
      if (/[\p{L}\p{M}\p{N}]$/u.test(before) || /^[\p{L}\p{M}\p{N}]/u.test(after)) continue;
      const word = context.slice(start.column - from, end.column - from);
      if (word && message.excerpt === `${word} is not in the dictionary`) return range;
    }
    return null;
  }

  /**
   * The corrections available at a position, and the range they replace.
   *
   * Suggesting for a word costs the dictionary a search of its whole word list,
   * so this is asked only when a user has actually pointed at something — never
   * as part of a check.
   * @param {Object} bufferPosition
   * @returns {Object|null} `{ range, corrections }`, or null away from a
   *   misspelling.
   */
  correctionsAt(bufferPosition) {
    const range = this.misspellingAt(bufferPosition);
    if (!range) return null;

    let projectPath = null;
    let relativePath = null;
    const filePath = this.editor.getPath();
    if (filePath) [projectPath, relativePath] = lumine.project.relativizePath(filePath);

    const runtime = this.getRuntime();
    if (!runtime) return null;
    const corrections = runtime.manager.suggest(
      { projectPath, relativePath },
      this.editor.getTextInBufferRange(range),
    );
    return { range, corrections };
  }

  spellCheckCurrentGrammar() {
    if (this.editor.getGrammar() === lumine.grammars.nullGrammar) return false;
    const grammar = this.editor.getGrammar().scopeName;
    let grammars = lumine.config.get("spell-check.grammars");
    let topLevelScopes = grammars.map((rawScope) => {
      if (!rawScope.includes(" ")) return rawScope;
      return rawScope.substring(0, rawScope.indexOf(" "));
    });
    return topLevelScopes.some((scope) => {
      return topLevelScopeMatches(grammar, scope);
    });
  }

  // Returns:
  //
  // * `true` if the entire buffer should be checked;
  // * `false` if none of the buffer should be checked; or, if only certain
  //   parts of the buffer should be checked,
  // * an {Array} of scope names matching regions of the buffer that should
  //   be checked.
  getSpellCheckScopesForCurrentGrammar() {
    const grammar = this.editor.getGrammar().scopeName;
    let grammars = lumine.config.get("spell-check.grammars");
    let scopeList = [];
    // Despite the name of this setting, spell-checking is no longer all or
    // nothing on a per-grammar basis; we now allow users to opt into
    // checking subsections of a buffer by adding descendant scopes. Each
    // segment must begin with all or part of a root scope name (e.g.,
    // `source.js`, `text.html`, but otherwise any valid scope selector is
    // accepted here.)
    //
    // Examples:
    //
    // * `source.js comment.block`
    // * `source comment, source string.quoted`
    // * `text`
    //
    // The first example targets just JS block comments; the second targets
    // all comments and quoted strings in _all_ source files; and the third
    // targets any text format, whether HTML or Markdown or plaintext.
    //
    // This allows for more granular spell-checking than was possible
    // before, even if the `excludeScopes` setting was utilized.
    for (let rawScope of grammars) {
      if (!rawScope.includes(" ")) {
        // Any value that's just the bare root scope of the language
        // (like `source.python`) means that we're spell-checking the
        // entire buffer. This applies even if there's a later match
        // for this grammar that's more restrictive.
        if (topLevelScopeMatches(grammar, rawScope)) {
          return true;
        }
      } else {
        // If the value also includes a descendant scope, it means we're
        // spell-checking some subset of the buffer.
        let index = rawScope.indexOf(" ");
        let rootScope = rawScope.substring(0, index);
        if (topLevelScopeMatches(grammar, rootScope)) {
          // There could be multiple of these — e.g., `source.python string,
          // source.python comment` — so we won't return early.
          scopeList.push(rawScope);
        }
      }
    }
    return scopeList.length > 0 ? scopeList : false;
  }

  scopeIsExcluded(scopeDescriptor, allowedScopes, excludedScopes) {
    scopeDescriptorMatchesSelector ??= require("./scope-helper").scopeDescriptorMatchesSelector;
    if (Array.isArray(allowedScopes)) {
      // If we know none of the subscopes match this region, we can
      // exclude it even before we get to the `excludedScopes` setting.
      let someMatch = allowedScopes.some((scopeToSpellCheck) => {
        return scopeDescriptorMatchesSelector(scopeDescriptor, scopeToSpellCheck);
      });
      if (!someMatch) return true;
    }
    // Whether or not we applied whitelisting above, excluded scopes take
    // precedence; anything that doesn't make it through this gauntlet
    // gets excluded.
    return excludedScopes.some((excludedScope) => {
      return scopeDescriptorMatchesSelector(scopeDescriptor, excludedScope);
    });
  }
};
