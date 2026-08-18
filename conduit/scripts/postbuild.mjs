// tsc emits only JavaScript; the SQL migrations have to be copied beside it so
// the compiled build finds them in the same relative location as the sources.
import { cp, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const from = resolve(root, "src/store/migrations");
const to = resolve(root, "dist/store/migrations");

await mkdir(dirname(to), { recursive: true });
await cp(from, to, { recursive: true });
process.stdout.write(`copied migrations -> ${to}\n`);
