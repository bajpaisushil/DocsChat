// The in-browser AI model. A plain module worker, served as it is (no bundler), so the page stays
// responsive while a small language model downloads, loads and writes on the user's own device.
//
// Page -> worker
//   { type: "load", model, device, dtype }
//   { type: "generate", id, system, prompt, maxNewTokens }
//   { type: "abort", id }
// Worker -> page
//   { type: "progress", loaded, total }   bytes, summed over the model's files
//   { type: "ready" }
//   { type: "token", id, text }           the next piece of the answer
//   { type: "done", id, text }            the whole answer (what was written so far if aborted)
//   { type: "error", id?, message }       no id: loading failed
//
// transformers.min.js is copied next to this file by scripts/copy-browser-llm.mjs.

const PROGRESS_INTERVAL_MS = 150;

/** The transformers.js module, imported on first use so a failed import becomes an error message. */
let library = null;
/** The text-generation pipeline and what it was loaded with. */
let generator = null;
let loadedKey = null;
/** Generation id -> its stopping criterion, so "abort" can interrupt it. */
const stoppers = new Map();
/** Ids waiting for their turn, and those aborted while they waited. */
const waiting = new Set();
const cancelled = new Set();
/** Loads and generations run strictly one after another. */
let chain = Promise.resolve();

function describe(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * On the processor every step of an answer finishes without the worker ever going back to its
 * message queue, so an "abort" would only be read once the answer is complete. Pausing for one
 * turn of the event loop after each step lets it through.
 */
function yieldBetweenSteps(model) {
  for (const session of Object.values(model.sessions ?? {})) {
    const run = session.run.bind(session);
    session.run = async (...args) => {
      const output = await run(...args);
      await new Promise((resolve) => setTimeout(resolve, 0));
      return output;
    };
  }
}

async function load({ model, device, dtype }) {
  const key = `${model}|${device}|${dtype}`;
  if (generator && loadedKey === key) {
    self.postMessage({ type: "ready" });
    return;
  }
  library ??= await import("./transformers.min.js");
  // The WebAssembly runtime sits next to this file (scripts/copy-browser-llm.mjs), not on a CDN.
  library.env.backends.onnx.wasm.wasmPaths = new URL("./", self.location.href).href;

  const files = new Map();
  let lastSent = 0;
  const reportProgress = (info) => {
    if (info.status !== "progress" || typeof info.file !== "string") return;
    files.set(info.file, { loaded: info.loaded, total: info.total });
    const now = Date.now();
    if (now - lastSent < PROGRESS_INTERVAL_MS && info.loaded < info.total) return;
    lastSent = now;
    let loaded = 0;
    let total = 0;
    for (const file of files.values()) {
      loaded += file.loaded;
      total += file.total;
    }
    self.postMessage({ type: "progress", loaded, total });
  };

  if (generator) {
    await generator.dispose();
    generator = null;
    loadedKey = null;
  }
  generator = await library.pipeline("text-generation", model, {
    device,
    dtype,
    progress_callback: reportProgress,
  });
  yieldBetweenSteps(generator.model);
  loadedKey = key;
  self.postMessage({ type: "ready" });
}

async function generate({ id, system, prompt, maxNewTokens }) {
  waiting.delete(id);
  if (cancelled.delete(id)) {
    self.postMessage({ type: "done", id, text: "" });
    return;
  }
  if (!generator || !library) throw new Error("The model is not loaded yet.");

  const stopper = new library.InterruptableStoppingCriteria();
  stoppers.set(id, stopper);
  let text = "";
  const streamer = new library.TextStreamer(generator.tokenizer, {
    skip_prompt: true,
    skip_special_tokens: true,
    callback_function: (piece) => {
      text += piece;
      self.postMessage({ type: "token", id, text: piece });
    },
  });
  try {
    await generator(
      [
        { role: "system", content: system },
        { role: "user", content: prompt },
      ],
      // Greedy decoding: the same passages always give the same answer.
      { max_new_tokens: maxNewTokens, do_sample: false, streamer, stopping_criteria: stopper },
    );
    self.postMessage({ type: "done", id, text: text.trim() });
  } finally {
    stoppers.delete(id);
  }
}

self.addEventListener("message", (event) => {
  const message = event.data;
  if (!message || typeof message.type !== "string") return;

  if (message.type === "abort") {
    const stopper = stoppers.get(message.id);
    if (stopper) stopper.interrupt();
    else if (waiting.has(message.id)) cancelled.add(message.id);
    return;
  }
  if (message.type === "generate") waiting.add(message.id);

  chain = chain.then(async () => {
    try {
      if (message.type === "load") await load(message);
      else if (message.type === "generate") await generate(message);
    } catch (error) {
      self.postMessage(
        message.type === "generate"
          ? { type: "error", id: message.id, message: describe(error) }
          : { type: "error", message: describe(error) },
      );
    }
  });
});
