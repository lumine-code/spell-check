// A single slot bounds provider work across the window. Pending jobs prefer the
// active editor and then the newest job. Each job only shares raw dictionary
// ranges; its subscribers keep their own lifetimes and grammar processing.
const { checkText, checkResults, MAX_RESULTS } = require("./text-budget");

const queue = [];
let currentJob = null;
let running = false;

function captureInput(manager, buffer) {
  const filePath = buffer.getPath();
  const [projectPath, relativePath] = filePath
    ? lumine.project.relativizePath(filePath)
    : [null, null];
  return {
    manager,
    buffer,
    revision: buffer.getTextRevision(),
    configurationRevision: manager.checkConfigurationRevision,
    filePath,
    projectPath,
    relativePath,
  };
}

function isCurrentInput(input) {
  const { manager, buffer, filePath } = input;
  if (
    manager.checkConfigurationRevision !== input.configurationRevision ||
    buffer.getTextRevision() !== input.revision ||
    buffer.getPath() !== filePath
  )
    return false;
  if (!filePath) return true;
  const [projectPath, relativePath] = lumine.project.relativizePath(filePath);
  return projectPath === input.projectPath && relativePath === input.relativePath;
}

function isCurrentSubscriber(job, subscriber) {
  const { editor, grammar, signal } = subscriber;
  return (
    !signal?.aborted &&
    !editor.isDestroyed() &&
    editor.getBuffer() === job.input.buffer &&
    editor.getGrammar() === grammar
  );
}

function matches(job, input, text, source) {
  const other = job.input;
  if (
    other.buffer !== input.buffer ||
    other.revision !== input.revision ||
    other.manager !== input.manager ||
    other.configurationRevision !== input.configurationRevision ||
    other.filePath !== input.filePath ||
    other.projectPath !== input.projectPath ||
    other.relativePath !== input.relativePath
  )
    return false;

  // Two whole-buffer requests already agree by revision. Compare an explicit
  // string with the snapshot only when it could cover the entire input.
  if (job.text === text) return true;
  if (job.text !== undefined && text !== undefined) return false;
  const snapshot = source ?? job.source;
  const selection = text ?? job.text;
  if (snapshot.length !== selection.length) return false;
  let offset = 0;
  for (const chunk of snapshot.chunks()) {
    if (!selection.startsWith(chunk, offset)) return false;
    offset += chunk.length;
  }
  return true;
}

function settle(job, subscriber, value, failed = false) {
  job.subscribers.delete(subscriber);
  subscriber.signal?.removeEventListener("abort", subscriber.cancel);
  subscriber.destroySubscription.dispose();
  if (failed) subscriber.reject(value);
  else subscriber.resolve(value);
}

// Null tells the linter to leave previous messages alone. Dropping a
// subscriber never releases the running slot or cancels another view's check.
function discard(predicate, keep) {
  if (currentJob) {
    for (const subscriber of currentJob.subscribers) {
      if (predicate(subscriber)) settle(currentJob, subscriber, null);
    }
  }
  for (let index = queue.length - 1; index >= 0; index--) {
    const job = queue[index];
    for (const subscriber of job.subscribers) {
      if (predicate(subscriber)) settle(job, subscriber, null);
    }
    if (!job.subscribers.size && job !== keep) queue.splice(index, 1);
  }
}

function takeNext() {
  const activeEditor = lumine.workspace.getActiveTextEditor();
  while (queue.length) {
    const activeIndex = activeEditor
      ? queue.findIndex((job) =>
          job.subscribers
            .values()
            .some(
              (subscriber) =>
                subscriber.editor === activeEditor && isCurrentSubscriber(job, subscriber),
            ),
        )
      : -1;
    const [job] = queue.splice(activeIndex === -1 ? queue.length - 1 : activeIndex, 1);
    const currentInput = isCurrentInput(job.input);
    for (const subscriber of job.subscribers) {
      if (!currentInput || !isCurrentSubscriber(job, subscriber)) settle(job, subscriber, null);
    }
    if (job.subscribers.size) return job;
  }
  return null;
}

async function checkJob(job) {
  const { manager, projectPath, relativePath } = job.input;
  const text = job.text ?? job.source.toString();
  // Capture excerpts while converting offsets. Subscribers may join a
  // running job, and share the words only until their messages are built.
  const words = [];
  const { misspellings } = await manager.check(
    { projectPath, relativePath, text, maxResults: MAX_RESULTS },
    text,
    words,
  );
  checkResults(misspellings.length);
  return { misspellings, words };
}

async function run(job) {
  let value;
  let failed = false;
  try {
    value = await checkJob(job);
  } catch (error) {
    failed = true;
    value = error;
  }

  currentJob = null;
  running = false;
  if (job.subscribers.size) {
    const currentInput = isCurrentInput(job.input);
    for (const subscriber of job.subscribers) {
      if (currentInput && isCurrentSubscriber(job, subscriber))
        settle(
          job,
          subscriber,
          failed || subscriber.withWords ? value : value.misspellings,
          failed,
        );
      else settle(job, subscriber, null);
    }
  }
  pump();
}

function pump() {
  if (running || !queue.length) return;
  const job = takeNext();
  if (!job) return;
  running = true;
  currentJob = job;
  void run(job);
}

/**
 * Returns raw misspelled ranges relative to the requested text. Callers must
 * treat the shared ranges as read-only. Set withWords to receive the ranges
 * and corresponding excerpts together. Null signals a retired request.
 * A new request supersedes only the same editor and kind.
 */
function check(manager, editor, { text, kind = "buffer", signal, withWords = false } = {}) {
  if (editor.isDestroyed() || signal?.aborted) return Promise.resolve(null);
  if (text != null && typeof text !== "string")
    return Promise.reject(new TypeError("Spell-check text must be a string"));

  const superseded = (subscriber) => subscriber.editor === editor && subscriber.kind === kind;
  const grammar = editor.getGrammar();
  if (grammar === lumine.grammars.nullGrammar) {
    discard(superseded);
    return Promise.resolve(withWords ? { misspellings: [], words: [] } : []);
  }

  const buffer = editor.getBuffer();
  const source = text == null ? buffer.getTextSnapshot() : null;
  const length = text?.length ?? source.length;
  try {
    checkText(length);
  } catch (error) {
    discard(superseded);
    return Promise.reject(error);
  }
  if (length === 0) {
    discard(superseded);
    return Promise.resolve(withWords ? { misspellings: [], words: [] } : []);
  }

  const input = captureInput(manager, buffer);
  const matchesInput = (job) => matches(job, input, text ?? undefined, source);
  let job = currentJob && matchesInput(currentJob) ? currentJob : queue.find(matchesInput);
  discard(superseded, job);
  if (!job) {
    job = { input, source, text: text ?? undefined, subscribers: new Set() };
    queue.push(job);
  }

  return new Promise((resolve, reject) => {
    const subscriber = { editor, grammar, kind, signal, withWords, resolve, reject };
    subscriber.cancel = () => {
      settle(job, subscriber, null);
      if (!job.subscribers.size) {
        const index = queue.indexOf(job);
        if (index !== -1) queue.splice(index, 1);
      }
    };
    subscriber.destroySubscription = editor.onDidDestroy(subscriber.cancel);
    signal?.addEventListener("abort", subscriber.cancel, { once: true });
    job.subscribers.add(subscriber);
    pump();
  });
}

function cancel(editor) {
  discard((subscriber) => subscriber.editor === editor);
}

function clear() {
  discard(() => true);
  // A retired package cannot lend its result to a new activation. The
  // provider still owns the slot until its promise settles.
  currentJob = null;
}

module.exports = { check, cancel, clear, captureInput, isCurrentInput, queue };
