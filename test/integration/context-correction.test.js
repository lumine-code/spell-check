const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { CompositeDisposable, Disposable } = require("lumine");

describe("spelling context correction target", () => {
  let mocks;
  // Processing fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async (t) => {
    mocks = t.mock;
    await lumine.packages.activatePackage("language-text");
  });

  let main, editor, element, activate, suggestionListLease;
  function seed() {
    const checker = main.checkers.get(editor);
    checker.messages = checker.buildMessages([
      [
        [0, 5],
        [0, 12],
      ],
    ]);
    const manager = main.getInstance(main.globalArgs);
    mocks.method(manager, "suggest", () => {});
    manager.suggest.mock.mockImplementation(() => [
      { isSuggestion: true, suggestion: "correct", label: "correct" },
    ]);
  }
  function contextTemplateAt(position = [0, 7], offset = {}) {
    const component = element.getComponent();
    const pixel = element.pixelPositionForBufferPosition(position);
    const rectangle = component.refs.lineTiles.getBoundingClientRect();
    const event = {
      target: element.querySelector(".line") ?? element,
      button: 2,
      clientX: rectangle.left + pixel.left + 1 + (offset.left ?? 0),
      clientY: rectangle.top + pixel.top + component.getLineHeight() / 2 + (offset.top ?? 0),
    };
    return lumine.contextMenu.templateForEvent(event);
  }
  function contextItem() {
    const item = contextTemplateAt().find(
      (item) => item.command === "spell-check:correct-misspelling",
    );
    assert.notEqual(item, undefined);
    return item;
  }
  beforeEach(async (t) => {
    const workspace = lumine.workspace.getElement();
    workspace.style.width = "800px";
    workspace.style.height = "400px";
    window.attachToDOM(workspace);
    main = (await lumine.packages.activatePackage("spell-check")).mainModule;
    editor = await lumine.workspace.open();
    editor.setText("good zzzzzzz");
    editor.setCursorBufferPosition([0, 0]);
    element = lumine.views.getView(editor);
    seed();
    await new Promise((resolve) => requestAnimationFrame(resolve));
    activate = t.mock.fn();
    suggestionListLease = lumine.packages.serviceHub.provide(
      "autocomplete.suggestion-list",
      "1.0.0",
      {
        activate,
        cancel() {},
      },
    );
  });
  afterEach(async () => {
    suggestionListLease?.dispose();
    await lumine.packages.deactivatePackage("spell-check");
    editor.destroy();
  });

  it("hides correction on correct text even when the caret is in a misspelling", () => {
    editor.setCursorBufferPosition([0, 7]);
    for (const position of [
      [0, 1],
      [0, 4],
    ]) {
      assert.equal(
        contextTemplateAt(position).some(
          (item) => item.command === "spell-check:correct-misspelling",
        ),
        false,
      );
    }
    assert.ok(!(main.getInstance(main.globalArgs).suggest.mock.callCount() > 0));
    assert.deepEqual(editor.getCursorBufferPosition().toArray(), [0, 7]);
  });

  it("includes correction for a typo found by an explicit check", () => {
    const checker = main.checkers.get(editor);
    checker.setSelectionMessages(checker.messages);
    checker.messages = [];
    contextItem();
    assert.ok(!(main.getInstance(main.globalArgs).suggest.mock.callCount() > 0));
  });

  it("hides correction in blank space beside and below a misspelled final word", () => {
    for (const offset of [{ left: 100 }, { top: element.getComponent().getLineHeight() * 2 }]) {
      assert.equal(
        contextTemplateAt([0, 12], offset).some(
          (item) => item.command === "spell-check:correct-misspelling",
        ),
        false,
      );
    }
  });

  it("uses the caret to decide visibility for a keyboard context menu", () => {
    const hasCorrection = () =>
      lumine.contextMenu
        .templateForEvent({ target: element })
        .some((item) => item.command === "spell-check:correct-misspelling");
    assert.equal(hasCorrection(), false);
    editor.setCursorBufferPosition([0, 7]);
    assert.equal(hasCorrection(), true);
    editor.setCursorBufferPosition([0, 12]);
    assert.equal(hasCorrection(), true);
    assert.ok(!(main.getInstance(main.globalArgs).suggest.mock.callCount() > 0));
  });

  it("moves to the clicked typo only when the actual context correction is confirmed", async () => {
    const item = contextItem();
    assert.deepEqual(editor.getCursorBufferPosition().toArray(), [0, 0]);
    await lumine.commands.dispatch(element, item.command, item.commandDetail);
    assert.equal(activate.mock.callCount(), 1);
    const [target, { suggestions = [] } = {}] = activate.mock.calls[0].arguments;
    assert.equal(target, editor);
    assert.deepEqual(
      suggestions.map((suggestion) => suggestion.text),
      ["correct"],
    );
    assert.deepEqual(
      suggestions[0]?.ranges?.map((range) => range.serialize()),
      [
        [
          [0, 5],
          [0, 12],
        ],
      ],
    );
    assert.ok(editor.getCursorBufferPosition().column >= 5);
    assert.equal(editor.getText(), "good zzzzzzz");
  });

  it("uses the last live provider while the latest provider's activation retires", async (t) => {
    const item = contextItem();
    const hub = lumine.packages.serviceHub;
    const retiredActivate = t.mock.fn();
    const invalidateAvailability = t.mock.method(lumine.commands, "invalidateAvailability");
    let correction;
    const cleanup = hub.consume(
      "spec.spell-check-correction-cleanup",
      "^1.0.0",
      () =>
        new Disposable(() => {
          correction = lumine.commands.dispatch(element, item.command, item.commandDetail);
        }),
    );
    const publications = { registrations: new CompositeDisposable() };
    hub.provideForActivation("spec.spell-check-correction-cleanup", { "1.0.0": {} }, publications);
    hub.provideForActivation(
      "autocomplete.suggestion-list",
      { "1.0.0": { activate: retiredActivate, cancel() {} } },
      publications,
    );

    try {
      assert.equal(invalidateAvailability.mock.callCount(), 0);
      publications.registrations.dispose();
      await correction;

      assert.equal(retiredActivate.mock.callCount(), 0);
      assert.equal(activate.mock.callCount(), 1);
      const [target, { suggestions } = {}] = activate.mock.calls[0].arguments ?? [];
      assert.equal(target, editor);
      assert.deepEqual(
        suggestions?.map((suggestion) => suggestion.text),
        ["correct"],
      );

      invalidateAvailability.mock.resetCalls();
      suggestionListLease.dispose();
      assert.equal(lumine.commands.canDispatch(element, item.command), false);
      assert.equal(invalidateAvailability.mock.callCount(), 1);
    } finally {
      cleanup.dispose();
      publications.registrations.dispose();
    }
  });

  it("looks up the provider again after moving the caret to the clicked word", async (t) => {
    const item = contextItem();
    const replacement = t.mock.fn();
    let replacementLease;
    const onMove = editor.onDidChangeCursorPosition(() => {
      suggestionListLease.dispose();
      replacementLease = lumine.packages.serviceHub.provide(
        "autocomplete.suggestion-list",
        "1.0.0",
        {
          activate: replacement,
          cancel() {},
        },
      );
    });

    try {
      await lumine.commands.dispatch(element, item.command, item.commandDetail);

      assert.equal(activate.mock.callCount(), 0);
      assert.equal(replacement.mock.callCount(), 1);
      const [target, { suggestions } = {}] = replacement.mock.calls[0].arguments ?? [];
      assert.equal(target, editor);
      assert.deepEqual(
        suggestions?.map((suggestion) => suggestion.text),
        ["correct"],
      );
      assert.equal(editor.getText(), "good zzzzzzz");
    } finally {
      onMove.dispose();
      replacementLease?.dispose();
    }
  });

  it("declines a retained context item after its captured buffer text changes", async () => {
    const item = contextItem();
    editor.setText("good correct");
    editor.setCursorBufferPosition([0, 7]);
    await lumine.commands.dispatch(element, item.command, item.commandDetail);
    assert.equal(activate.mock.callCount(), 0);
    assert.equal(editor.getText(), "good correct");
  });

  it("declines an old context item after the package is reactivated", async () => {
    const item = contextItem();
    await lumine.packages.deactivatePackage("spell-check");
    main = (await lumine.packages.activatePackage("spell-check")).mainModule;
    seed();
    editor.setCursorBufferPosition([0, 7]);
    await lumine.commands.dispatch(element, item.command, item.commandDetail);
    assert.equal(activate.mock.callCount(), 0);
  });

  it("keeps the current caret semantics for the ordinary command", async () => {
    editor.setCursorBufferPosition([0, 7]);
    await lumine.commands.dispatch(element, "spell-check:correct-misspelling");
    assert.equal(activate.mock.callCount(), 1);
    assert.deepEqual(editor.getCursorBufferPosition().toArray(), [0, 7]);
  });
});
