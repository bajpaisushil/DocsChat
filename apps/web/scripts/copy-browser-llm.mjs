// Copies the browser build of transformers.js into public/ so the in-browser model's worker can
// import it as a plain file (no bundler involved). Runs before `dev` and `build`.
import { copyFile, mkdir, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
// The package's exports map hides package.json, so resolve its entry file and take that folder.
const dist = dirname(require.resolve("@huggingface/transformers"));
const source = join(dist, "transformers.min.js");
const target = join(dirname(fileURLToPath(import.meta.url)), "..", "public", "browser-llm", "transformers.min.js");

await mkdir(dirname(target), { recursive: true });
await copyFile(source, target);
const { size } = await stat(target);
console.log(`browser-llm: copied transformers.min.js (${Math.round(size / 1024)} KB)`);
