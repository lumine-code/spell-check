const { CompositeDisposable, Disposable, ServiceSelection } = require("lumine");
let EditorChecker;

const LARGE_FILE_SIZE = 2 * 1024 * 1024;

let log = () => {};
let debug;

function abortLintRequests(edge) {
  if (!edge) return;
  const requests = [...edge.requests.values()];
  edge.requests.clear();
  for (const controller of requests) controller.abort();
}

function autocompleteSuggestions(editor, { corrections, range }) {
  const description = `Correct “${editor.getTextInBufferRange(range)}”`;
  const iconHTML = `<i class="${lumine.icons.classNameFor("book")}"></i>`;
  return corrections
    .filter((correction) => correction.isSuggestion)
    .map((correction) => ({
      text: correction.suggestion,
      ranges: [range],
      type: "value",
      iconHTML,
      description,
    }));
}

function connectIndie(main, owner, register) {
  if (main.activation !== owner || owner.retired) return new Disposable();
  let record = owner.registries.get(register);
  if (!record) {
    record = { register, references: 0 };
    owner.registries.set(register, record);
  }
  record.references++;
  const edge = { record };
  owner.edges.add(edge);
  const lease = new Disposable(() => {
    owner.subs.remove(lease);
    owner.edges.delete(edge);
    if (--record.references === 0) owner.registries.delete(register);
    if (main.activation === owner && !owner.retired) main.refreshIndie(owner);
  });
  owner.subs.add(lease);
  try {
    main.refreshIndie(owner);
  } catch (error) {
    lease.dispose();
    throw error;
  }
  return lease;
}

module.exports = {
  provideBackgroundTips() {
    return {
      packageName: "spell-check",
      tips: [
        "You can open spelling corrections for the word under the cursor with {{ 'spell-check:correct-misspelling' | keystroke }}",
        "{% if keys['spell-check:check-spelling'] %}Check spelling with {{ 'spell-check:check-spelling' | keystroke }}.{% else %}Use Check Spelling to proofread a file.{% endif %} Select text to check it regardless of scope settings, or leave it unselected to check the file's configured scopes.",
      ],
    };
  },

  activate() {
    if (lumine.config.get("spell-check.enableDebug")) {
      debug = require("debug");
      log = debug("spell-check");
    }

    log("initializing");

    const suggestionList = new ServiceSelection();
    const diagnostics = new ServiceSelection();
    this.subs = new CompositeDisposable(suggestionList, diagnostics);
    this.checkers = new WeakMap();
    const main = this;
    const owner = {
      subs: this.subs,
      registries: new Map(),
      edges: new Set(),
      lintEdges: new Set(),
      suggestionList,
      diagnostics,
      suggestionListAvailable: false,
      currentRegistry: null,
      indie: null,
      binding: false,
      retired: false,
      getRuntime: () => {
        if (owner.retired) return null;
        return (owner.runtime ??= {
          manager: this.getInstance(this.globalArgs),
          queue: require("./spell-check-queue"),
        });
      },
    };
    this.activation = owner;
    this.selectionRequest = null;
    this.checkedSelectionEditor = null;
    this.indie = null;
    this.consumeLinterRegistry = (register) => connectIndie(this, owner, register);
    // Whether anything consumed our linter. Nothing reports misspellings
    // without one, so a user who has not installed it should be told once
    // rather than left wondering.
    this.linterConsumed = false;
    this.warnedAboutLinter = false;

    // Keep settings current even in windows that never need a dictionary.
    // The first eligible check uses the latest snapshot.
    this.globalArgs = {
      locales: lumine.config.get("spell-check.locales"),
      localePaths: lumine.config.get("spell-check.localePaths"),
      useSystem: lumine.config.get("spell-check.useSystem"),
      useLocales: lumine.config.get("spell-check.useLocales"),
      knownWords: lumine.config.get("spell-check.knownWords"),
      addKnownWords: lumine.config.get("spell-check.addKnownWords"),

      checkerPaths: [],
    };
    this.checkerPathCounts = new Map();

    // Settings that change what a check finds have to reach the linter, which
    // has no reason to re-run on their account.
    for (const setting of ["grammars", "excludedScopes", "severity"]) {
      this.subs.add(
        lumine.config.onDidChange(`spell-check.${setting}`, () => this.relintActiveDocument()),
      );
    }

    for (const setting of [
      "locales",
      "localePaths",
      "useSystem",
      "useLocales",
      "knownWords",
      "addKnownWords",
    ]) {
      this.subs.add(
        lumine.config.onDidChange(`spell-check.${setting}`, ({ newValue }) => {
          this.retireSelectionRequest();
          this.globalArgs[setting] = newValue;
          this.instance?.setGlobalArgs(this.globalArgs);
          this.relintActiveDocument();
        }),
      );
    }

    const hasGrammar = ({ target }) => {
      const editor = lumine.workspace.getTextEditorForElement(target);
      return Boolean(editor && editor.getGrammar() !== lumine.grammars.nullGrammar);
    };
    this.subs.add(
      lumine.commands.add("lumine-text-editor:not([mini])", {
        "spell-check:toggle": {
          isAvailable: hasGrammar,
          description: "Turn spell-checking on or off in this editor.",
          checked: ({ target }) =>
            Boolean(
              this.checkers.get(
                lumine.workspace.getTextEditorForElement(target, { includeMini: false }),
              )?.active,
            ),
          didDispatch: (event) => this.toggle(event),
        },
      }),
      lumine.commands.add("lumine-text-editor:not([readonly])", {
        "spell-check:correct-misspelling": {
          isAvailable: (event) =>
            !owner.retired && Boolean(owner.suggestionList.current) && hasGrammar(event),
          description: "Offer corrections for the misspelling under the cursor.",
          didDispatch: (event) => this.correctMisspelling(event),
        },
      }),
      lumine.commands.add("lumine-text-editor:not([mini])", {
        "spell-check:add-known-word": {
          isAvailable: hasGrammar,
          description: "Add the word under the cursor to the known-words list.",
          didDispatch: (event) => this.addKnownWord(event),
        },
        "spell-check:check-spelling": {
          description: "Check selections without scope filters, or the file with its settings.",
          isAvailable: ({ target }) => {
            const editor = lumine.workspace.getTextEditorForElement(target, { includeMini: false });
            return Boolean(
              this.indie && editor && editor.getGrammar() !== lumine.grammars.nullGrammar,
            );
          },
          didDispatch: (event) => this.checkSpelling(event),
        },
      }),
      lumine.commands.add("lumine-workspace", {
        "spell-check:clear-checked-selection": {
          description: "Drop the messages from the last selection check.",
          didDispatch: () => {
            this.retireSelectionRequest();
            this.indie?.clearMessages();
            this.forgetCheckedSelection();
          },
        },
      }),
      lumine.contextMenu.add({
        "lumine-text-editor:not([mini])": [
          { type: "separator" },
          {
            label: "Correct Spelling…",
            command: "spell-check:correct-misspelling",
            group: "editing",
            order: 30,
            afterGroupContaining: [
              "tasklist-tools:toggle-tick",
              "core:select-all",
              "core:paste",
              "core:redo",
              "core:undo",
            ],
            shouldDisplay(event) {
              return Boolean(main.correctionContext(event, owner));
            },
            created: function (event) {
              this.commandDetail = {
                spellCheckContext: main.correctionContext(event, owner),
              };
            },
          },
          {
            label: "Check Spelling",
            command: "spell-check:check-spelling",
            group: "editing",
            order: 40,
          },
          { type: "separator" },
        ],
      }),
    );

    this.subs.add(
      lumine.workspace.observeTextEditors((editor) => {
        this.checkerFor(editor);
      }),
    );

    // Services are wired as packages activate, so whether anything consumed our
    // linter is not known until they all have. Asking any earlier would warn
    // every user who has the linter installed.
    this.subs.add(
      lumine.packages.onDidActivateInitialPackages(() => this.warnWhenNothingIsListening()),
    );
  },

  deactivate() {
    const owner = this.activation;
    if (!owner || owner.retired) return;
    owner.retired = true;
    this.activation = null;
    this.retireSelectionRequest();
    this.forgetCheckedSelection();
    const instance = this.instance;
    const indie = owner.indie;
    owner.indie = null;
    owner.registries.clear();
    owner.edges.clear();
    this.indie = null;
    this.instance = null;
    this.checkerPathCounts = new Map();
    this.checkers = new WeakMap();
    owner.runtime?.queue.clear();
    try {
      owner.subs.dispose();
    } finally {
      try {
        indie?.dispose();
      } finally {
        instance?.deactivate();
      }
    }
  },

  // The checker for an editor, created on first sight. An editor that gets none
  // reports nothing, which also clears anything it reported before.
  checkerFor(editor) {
    if (!this.activation || editor.getGrammar() === lumine.grammars.nullGrammar) return null;
    if (this.checkers.has(editor)) {
      return this.checkers.get(editor);
    }
    if (editor.getBuffer().getLength() > LARGE_FILE_SIZE) {
      return null;
    }

    EditorChecker ??= require("./editor-checker");
    const checker = new EditorChecker(
      editor,
      this.activation.getRuntime,
      this.activation.diagnostics,
    );
    this.checkers.set(editor, checker);

    const clearSelection = () => {
      checker.setSelectionMessages([]);
      if (this.checkedSelectionEditor === editor) {
        this.indie?.clearMessages();
        this.forgetCheckedSelection();
      }
    };
    const retire = () => {
      clearSelection();
      if (this.checkers.get(editor) === checker) this.checkers.delete(editor);
      this.subs.remove(destroySub);
      destroySub.dispose();
    };
    const destroySub = new CompositeDisposable(
      editor.getBuffer().onDidChangeText(clearSelection),
      editor.onDidChangeGrammar(() => {
        if (editor.getGrammar() === lumine.grammars.nullGrammar) retire();
        else clearSelection();
      }),
      editor.onDidDestroy(retire),
      new Disposable(() => checker.destroy()),
    );
    this.subs.add(destroySub);

    return checker;
  },

  // Reports misspellings to the linter, which owns every surface they appear on:
  // the panel, the navigation commands, the overview layer and the underline.
  provideLinter() {
    const owner = this.activation;
    this.linterConsumed = true;
    return {
      name: "Spell Check",
      scope: "file",
      lintsOnChange: true,
      markerInvalidation: "inside",
      // The `grammars` setting accepts descendant scopes — `source.js comment`
      // and the like — which `grammarScopes` cannot express, so every editor
      // arrives here and the checker decides. Which editors arrive at all is
      // the linter's question: documents only, plus whatever a package
      // registered through `linter.editors`.
      grammarScopes: ["*"],
      lint: (editor, options) => {
        if (!owner || owner.retired) return [];
        const checker = this.checkerFor(editor);
        return checker ? checker.lint(options) : [];
      },
    };
  },

  // Ordinary manual completion includes spelling corrections ahead of buffer words.
  provideAutocomplete() {
    return {
      // Corrections follow the linter, which reaches past the workspace center
      // to every editor registered through `linter.editors` — the commit box.
      // Those editors are watched under the `default` label, and a provider
      // without labels serves the center only.
      labels: ["workspace-center", "default"],
      scopeSelector: "*",
      inclusionPriority: 100,
      suggestionPriority: 100,
      // `ranges` suggestions are exempt from prefix filtering anyway: what the
      // user typed says nothing about which correction applies.
      filterSuggestions: false,
      getSuggestions: ({ editor, bufferPosition, activatedManually }) => {
        if (!activatedManually) return [];
        const found = this.checkers.get(editor)?.correctionsAt(bufferPosition);
        return found ? autocompleteSuggestions(editor, found) : [];
      },
    };
  },

  // The corrections, as code actions at the cursor.
  provideIntentionsList() {
    return {
      getIntentions: ({ textEditor, bufferPosition }) => {
        const checker = this.checkers.get(textEditor);
        const found = checker?.correctionsAt(bufferPosition);
        if (!found) return [];
        const buffer = textEditor.getBuffer();
        const revision = buffer.getTextRevision();
        const grammar = textEditor.getGrammar();

        return found.corrections.map((correction, index) => ({
          icon: "book",
          title: correction.label,
          // Below a language server's own fixes: a misspelling in a comment is
          // rarely what the reader opened the menu for.
          priority: 40 - index,
          selected: () => {
            if (
              this.checkers.get(textEditor) === checker &&
              textEditor.getBuffer() === buffer &&
              textEditor.getGrammar() === grammar &&
              buffer.getTextRevision() === revision
            )
              this.applyCorrection(textEditor, found.range, correction);
          },
        }));
      },
    };
  },

  applyCorrection(editor, range, correction) {
    if (editor.getGrammar() === lumine.grammars.nullGrammar) return;
    editor.transact(() => {
      if (correction.isSuggestion) {
        editor.setSelectedBufferRange(range);
        editor.insertText(correction.suggestion);
        return;
      }

      let projectPath = null;
      let relativePath = null;
      const filePath = editor.getPath();
      if (filePath) [projectPath, relativePath] = lumine.project.relativizePath(filePath);
      correction.plugin.add({ projectPath, relativePath }, correction);
    });
  },

  correctionContext(event, owner) {
    const element = event.target?.closest?.("lumine-text-editor:not([mini])");
    const editor = element?.getModel?.();
    if (!editor) return null;
    let position = editor.getCursorBufferPosition().toArray();
    let screenPosition;
    if (event.button === 2 || (process.platform === "darwin" && event.ctrlKey)) {
      const component = element.component;
      if (!component || !Number.isFinite(event.clientX) || !Number.isFinite(event.clientY))
        return null;
      screenPosition = component.screenPositionForMouseEvent(event);
      position = editor.bufferPositionForScreenPosition(screenPosition).toArray();
    }
    const range = this.checkers.get(editor)?.misspellingAt(position);
    if (!range) return null;
    if (screenPosition) {
      // Mouse positions clip to line ends. Check the word's actual extent on
      // this screen row so blank space beside or below it is not a typo hit.
      const screenRange = editor.screenRangeForBufferRange(range);
      const row = screenPosition.row;
      const start = element.pixelPositionForScreenPosition([
        row,
        row === screenRange.start.row ? screenRange.start.column : 0,
      ]);
      const end = element.pixelPositionForScreenPosition([
        row,
        row === screenRange.end.row ? screenRange.end.column : Infinity,
      ]);
      const pixel = element.component.pixelPositionForMouseEvent(event);
      if (
        pixel.left < Math.min(start.left, end.left) ||
        pixel.left >= Math.max(start.left, end.left) ||
        pixel.top < start.top ||
        pixel.top >= start.top + element.component.getLineHeight()
      )
        return null;
    }
    const buffer = editor.getBuffer();
    const revision = buffer.getTextRevision();
    const mode = buffer.getLanguageMode();
    const epoch = mode.getSyntaxRequestEpoch?.();
    const filePath = editor.getPath();
    return {
      editorId: editor.id,
      position,
      isCurrent: () =>
        this.activation === owner &&
        !owner.retired &&
        !editor.isDestroyed() &&
        editor.getBuffer() === buffer &&
        editor.getGrammar() !== lumine.grammars.nullGrammar &&
        buffer.getLanguageMode() === mode &&
        mode.getSyntaxRequestEpoch?.() === epoch &&
        editor.getPath() === filePath &&
        buffer.getTextRevision() === revision,
    };
  },

  correctMisspelling(event) {
    const owner = this.activation;
    if (!owner?.suggestionList.current) return;
    const editor = lumine.workspace.getTextEditorForElement(event?.target);
    if (!editor || editor.isDestroyed() || editor.getGrammar() === lumine.grammars.nullGrammar)
      return;
    const context = event?.detail?.spellCheckContext;
    if (
      context &&
      (context.editorId !== editor.id ||
        typeof context.isCurrent !== "function" ||
        !context.isCurrent())
    )
      return;
    const position = context?.position ?? editor.getCursorBufferPosition();
    const found = this.checkers.get(editor)?.correctionsAt(position);
    if (!found) return;
    const suggestions = autocompleteSuggestions(editor, found);
    if (!suggestions.length) return;
    if (context && !context.isCurrent()) return;
    if (context) editor.setCursorBufferPosition(position);
    if (this.activation !== owner || (context && !context.isCurrent())) return;

    return owner.suggestionList.current?.activate(editor, { suggestions });
  },

  consumeAutocompleteSuggestionList(service, delivery) {
    const owner = this.activation;
    if (!owner || owner.retired) return new Disposable();
    // The hub retires a delivery before running its cleanup. Compare against
    // the last advertised availability so removing the final provider refreshes menus.
    const invalidateAvailability = () => {
      if (owner.retired) return;
      const available = Boolean(owner.suggestionList.current);
      if (owner.suggestionListAvailable === available) return;
      owner.suggestionListAvailable = available;
      lumine.commands.invalidateAvailability();
    };
    const registration = owner.suggestionList.add(service, delivery);
    try {
      invalidateAvailability();
    } catch (error) {
      registration.dispose();
      owner.suggestionListAvailable = Boolean(owner.suggestionList.current);
      throw error;
    }
    return new Disposable(() => {
      registration.dispose();
      invalidateAvailability();
    });
  },

  // Adds the word under the cursor to Known Words. A correction replaces text
  // and belongs in the corrections menu; this changes a setting, so it is a
  // command of its own rather than a suggestion that inserts the word it
  // already found there.
  //
  // Deliberately independent of `addKnownWords`, which decides whether the same
  // action is offered among the code actions at the cursor. A command named "add
  // known word" is the user asking outright and needs no setting's permission.
  // The range comes from the cached lint result rather than from
  // `correctionsAt`, so no dictionary suggestions are computed to be discarded.
  addKnownWord(event) {
    const editor = event
      ? lumine.workspace.getTextEditorForElement(event.target, { includeMini: false })
      : lumine.workspace.getActiveTextEditor();
    if (!editor || editor.getGrammar() === lumine.grammars.nullGrammar) return;

    const range = this.checkers.get(editor)?.misspellingAt(editor.getCursorBufferPosition());
    if (!range) {
      lumine.notifications.addWarning("No misspelling under the cursor.");
      return;
    }

    this.getInstance(this.globalArgs).addKnownWord(editor.getTextInBufferRange(range));
  },

  // Where a checked selection's results are published. An indie delegate's
  // messages persist until they are replaced, which an ordinary lint of the same
  // buffer cannot do — and that is the point: the selection is usually in a file
  // `grammars` does not cover, whose ordinary lint reports nothing at all.
  consumeLinterRegistry() {
    return new Disposable();
  },

  refreshIndie(owner) {
    if (this.activation !== owner || owner.retired || owner.binding) return;
    owner.binding = true;
    try {
      while (this.activation === owner && !owner.retired) {
        const record = [...owner.edges].at(-1)?.record ?? null;
        if (owner.currentRegistry === record) break;
        owner.currentRegistry = record;
        const previous = owner.indie;
        owner.indie = this.indie = null;
        this.retireSelectionRequest();
        this.forgetCheckedSelection();
        previous?.dispose();
        if (this.activation !== owner || owner.retired) break;
        if (([...owner.edges].at(-1)?.record ?? null) !== record || !record) continue;
        const indie = record.register({ name: "Spell Check/Selection" });
        if (
          this.activation !== owner ||
          owner.retired ||
          [...owner.edges].at(-1)?.record !== record
        ) {
          indie.dispose();
          continue;
        }
        owner.indie = this.indie = indie;
      }
    } finally {
      owner.binding = false;
      lumine.commands.invalidateAvailability();
    }
  },

  retireSelectionRequest(request = this.selectionRequest) {
    if (!request || request.retired) return;
    request.retired = true;
    if (this.selectionRequest === request) this.selectionRequest = null;
    request.subs.dispose();
  },

  isCurrentSelectionRequest(request) {
    return (
      !request.retired &&
      this.selectionRequest === request &&
      this.activation === request.owner &&
      !request.owner.retired &&
      this.indie === request.indie &&
      !request.editor.isDestroyed() &&
      request.editor.getBuffer() === request.input.buffer &&
      request.editor.getGrammar() !== lumine.grammars.nullGrammar &&
      this.instance === request.input.manager &&
      request.owner.runtime.queue.isCurrentInput(request.input)
    );
  },

  // Checks the selected text, or the whole buffer when nothing is selected.
  //
  // Whole-file checks follow the file's configured scopes. Selecting text
  // deliberately bypasses them, for a docstring or another excluded region.
  async checkSpelling(event) {
    const owner = this.activation;
    if (!owner || owner.retired) return;
    const editor = event
      ? lumine.workspace.getTextEditorForElement(event.target, { includeMini: false })
      : lumine.workspace.getActiveTextEditor();
    if (!editor || editor.getGrammar() === lumine.grammars.nullGrammar) return;

    if (!this.indie) {
      lumine.notifications.addWarning("Spell Check needs the `linter` package", {
        description: "Spelling results are reported to the linter, which shows them in its panel.",
        persistent: true,
      });
      return;
    }

    const selections = editor.getSelectedBufferRanges().filter((range) => !range.isEmpty());
    const checkingWholeBuffer = selections.length === 0;

    const { manager, queue } = owner.getRuntime();
    const filePath = editor.getPath();
    const target = filePath ? { file: filePath } : { buffer: editor.getBuffer() };
    const severity = lumine.config.get("spell-check.severity") || "hint";
    let messages = [];
    this.retireSelectionRequest();
    const buffer = editor.getBuffer();
    const request = {
      owner,
      editor,
      input: queue.captureInput(manager, buffer),
      indie: this.indie,
      retired: false,
      subs: new CompositeDisposable(),
      controller: new AbortController(),
    };
    this.selectionRequest = request;
    const retire = () => this.retireSelectionRequest(request);
    request.subs.add(
      buffer.onDidChange(retire),
      editor.onDidChangePath(retire),
      editor.onDidDestroy(retire),
      editor.onDidChangeGrammar(() => {
        if (editor.getGrammar() === lumine.grammars.nullGrammar) retire();
      }),
      new Disposable(() => request.controller.abort()),
    );
    if (checkingWholeBuffer) {
      request.subs.add(editor.onDidChangeGrammar(retire));
      for (const setting of ["grammars", "excludedScopes", "severity"]) {
        request.subs.add(lumine.config.onDidChange(`spell-check.${setting}`, retire));
      }
    }
    try {
      // Check the combined size before reading any selection. Retired checks
      // then leave the remaining ranges untouched while the dictionary runs.
      const { checkText, checkResults } = require("./text-budget");
      let units = 0;
      for (const range of selections) {
        units += buffer.getTextLengthInRange(range);
        checkText(units);
      }
      if (checkingWholeBuffer) {
        const checked = await this.checkerFor(editor)?.check({
          signal: request.controller.signal,
          kind: "selection",
        });
        if (checked == null || !this.isCurrentSelectionRequest(request)) return;
        messages = checked;
      }
      for (const range of selections) {
        if (!this.isCurrentSelectionRequest(request)) return;
        const result = await queue.check(manager, editor, {
          text: buffer.getTextInRange(range),
          kind: "selection",
          signal: request.controller.signal,
          withWords: true,
        });
        if (result === null || !this.isCurrentSelectionRequest(request)) return;

        for (const [index, misspelling] of result.misspellings.entries()) {
          checkResults(messages.length + 1);
          // The ranges came back relative to the selected text. Its first row
          // starts partway along a buffer row, so only that row's columns shift.
          const position = misspelling.map(([row, column]) => [
            range.start.row + row,
            row === 0 ? range.start.column + column : column,
          ]);
          const word = result.words[index] ?? editor.getTextInBufferRange(position);
          messages.push({
            severity,
            excerpt: `${word} is not in the dictionary`,
            location: { ...target, position },
          });
        }
      }

      // Replaces the previous check rather than adding to it, and re-buckets by
      // each message's own location, which `setMessages` could not do for a buffer
      // that has no path.
      if (!this.isCurrentSelectionRequest(request)) return;
      request.indie.setAllMessages(messages);
      if (!this.isCurrentSelectionRequest(request)) return;
      // The linter shows them; the checker is what every corrections surface asks,
      // so it has to know about them too. One check stands at a time, matching
      // `setAllMessages`, so the previous one is dropped rather than accumulated.
      this.forgetCheckedSelection();
      this.checkedSelectionEditor = editor;
      this.checkerFor(editor)?.setSelectionMessages(messages);

      if (messages.length === 0) {
        lumine.notifications.addInfo(
          checkingWholeBuffer
            ? "No misspellings in the file."
            : "No misspellings in the selection.",
        );
      }
    } catch (error) {
      if (this.isCurrentSelectionRequest(request)) {
        if (error.code === "ERR_SPELL_CHECK_LIMIT")
          lumine.notifications.addWarning("Could not complete spell checking", {
            detail: error.message,
            persistent: true,
          });
        else throw error;
      }
    } finally {
      this.retireSelectionRequest(request);
    }
  },

  // Drops the corrections for the last checked selection. The linter's own copy
  // is cleared by whoever calls this.
  forgetCheckedSelection() {
    const previous = this.checkedSelectionEditor;
    this.checkedSelectionEditor = null;
    if (previous) {
      this.checkers.get(previous)?.setSelectionMessages([]);
    }
  },

  // Registers any Lumine packages that provide our service.
  consumeSpellCheckers(checkerPaths) {
    const owner = this.activation;
    if (!owner || owner.retired) return new Disposable();
    const counts = this.checkerPathCounts;
    const args = this.globalArgs;
    const paths = [...new Set(Array.isArray(checkerPaths) ? checkerPaths : [checkerPaths])].filter(
      (checkerPath) => typeof checkerPath === "string" && checkerPath.length > 0,
    );
    for (const checkerPath of paths) {
      if (this.activation !== owner || owner.retired) return new Disposable();
      const count = counts.get(checkerPath) ?? 0;
      counts.set(checkerPath, count + 1);
      if (count > 0) continue;

      // Registration owns the external checker immediately, even when no
      // document has yet needed the internal dictionaries or work queue.
      const manager = this.getInstance(args);
      args.checkerPaths.push(checkerPath);
      manager.addCheckerPath(checkerPath);
    }
    if (this.activation === owner && !owner.retired) this.relintActiveDocument();

    const lease = new Disposable(() => {
      owner.subs.remove(lease);
      if (this.activation !== owner || owner.retired) return;
      const instance = this.instance;
      for (const checkerPath of paths) {
        if (this.activation !== owner || owner.retired) return;
        const count = counts.get(checkerPath) ?? 0;
        if (count > 1) {
          counts.set(checkerPath, count - 1);
          continue;
        }

        counts.delete(checkerPath);
        args.checkerPaths = args.checkerPaths.filter(
          (registeredPath) => registeredPath !== checkerPath,
        );
        instance?.removeCheckerPath(checkerPath);
      }
      if (this.activation === owner && !owner.retired) this.relintActiveDocument();
    });
    owner.subs.add(lease);
    return lease;
  },

  consumeLinterHub(hub, delivery) {
    return this.activation?.diagnostics.add(hub, delivery) ?? new Disposable();
  },

  consumeLinterLint(service) {
    const owner = this.activation;
    if (!owner || owner.retired) return new Disposable();
    const previous = [...owner.lintEdges].at(-1);
    const edge = { service, requests: new Map() };
    owner.lintEdges.add(edge);
    const lease = new Disposable(() => {
      owner.subs.remove(lease);
      owner.lintEdges.delete(edge);
      abortLintRequests(edge);
    });
    owner.subs.add(lease);
    abortLintRequests(previous);
    return lease;
  },

  // Settings that change what counts as a misspelling do not edit the document.
  relintActiveDocument() {
    const { fileEditor } = lumine.workspace.resolveCommandContext(lumine.workspace.getElement());
    return this.requestLint(fileEditor);
  },

  async requestLint(editor) {
    const owner = this.activation;
    if (!owner || owner.retired || !editor || editor.isDestroyed()) return;
    const edge = [...owner.lintEdges].at(-1);
    if (!edge) return;
    const buffer = editor.getBuffer();
    const previous = edge.requests.get(buffer);
    const controller = new AbortController();
    edge.requests.set(buffer, controller);
    previous?.abort();
    try {
      if (!controller.signal.aborted)
        await edge.service.lintEditor(editor, { signal: controller.signal });
    } catch (error) {
      if (!controller.signal.aborted) log("Could not refresh spell-check diagnostics", error);
    } finally {
      if (edge.requests.get(buffer) === controller) edge.requests.delete(buffer);
    }
  },

  // Retrieves, creating if required, the single SpellingManager instance.
  getInstance(globalArgs) {
    if (!this.instance) {
      const SpellCheckerManager = require("./spell-check-manager");
      this.instance = SpellCheckerManager;
      this.instance.setGlobalArgs(globalArgs);

      for (let checkerPath of globalArgs.checkerPaths) {
        this.instance.addCheckerPath(checkerPath);
      }
    }

    return this.instance;
  },

  // Internal: Toggles the spell-check activation state.
  toggle(event) {
    const editor = event
      ? lumine.workspace.getTextEditorForElement(event.target, { includeMini: false })
      : lumine.workspace.getActiveTextEditor();
    if (!editor) return;

    const checker = this.checkers.get(editor);
    if (!checker) return;

    checker.setActive(!checker.active);
    if (lumine.workspace.paneForItem(editor)) return this.requestLint(editor);
    // Embedded renderers are not themselves documents. Their owning file may
    // have a separate editor for diagnostics.
    return this.relintActiveDocument();
  },

  // Every surface belongs to the linter now, so without it nothing shows.
  warnWhenNothingIsListening() {
    if (this.linterConsumed || this.warnedAboutLinter) return;
    this.warnedAboutLinter = true;

    lumine.notifications.addWarning("Spell Check needs the `linter` package", {
      description:
        "Misspellings are reported as linter messages, so `linter` is what shows them — in its " +
        "panel, on the scrollbar, and underlined in the editor. Without it, nothing is shown.",
      persistent: true,
      buttons: [
        {
          className: "btn",
          text: "Open the Install pane",
          onDidClick: () => lumine.workspace.open("lumine://config/install"),
        },
      ],
    });
  },
};
