// Copies what the in-browser model needs into public/browser-llm so it is served from this site:
// the browser build of transformers.js (the worker imports it as a plain file, no bundler involved)
// and the WebAssembly runtime it runs on. Without the runtime here, transformers.js fetches it from
// a public CDN, and an install fails whenever that CDN is slow or blocked.
// Runs before `dev` and `build`.
import { copyFile, mkdir, readdir, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
// The package's exports map hides package.json, so resolve its entry file and take that folder.
const transformersEntry = require.resolve("@huggingface/transformers");
const transformersDist = dirname(transformersEntry);
// The runtime is transformers.js's own dependency: resolve it from there so the versions match.
const runtimeDist = dirname(createRequire(transformersEntry).resolve("onnxruntime-web"));
const target = join(dirname(fileURLToPath(import.meta.url)), "..", "public", "browser-llm");

await mkdir(target, { recursive: true });

const files = [[transformersDist, "transformers.min.js"]];
for (const name of await readdir(runtimeDist)) {
  if (/^ort-wasm-simd-threaded(\.[a-z]+)?\.(mjs|wasm)$/.test(name)) files.push([runtimeDist, name]);
}
if (files.length < 3) throw new Error(`browser-llm: no WebAssembly runtime found in ${runtimeDist}`);

let bytes = 0;
for (const [from, name] of files) {
  await copyFile(join(from, name), join(target, name));
  bytes += (await stat(join(target, name))).size;
}
console.log(`browser-llm: copied ${files.length} files (${Math.round(bytes / 1024 / 1024)} MB)`);
