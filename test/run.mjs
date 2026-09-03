// Runs all *.test.mjs in this directory against http://127.0.0.1:8787.
// Each test is expected to gracefully skip if the dev server is offline.

import { spawn } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const files = readdirSync(here)
  .filter((f) => f.endsWith(".test.mjs") && statSync(join(here, f)).isFile());

let pass = 0;
let skip = 0;
let fail = 0;

for (const f of files) {
  const p = join(here, f);
  await new Promise((resolve) => {
    const child = spawn(process.execPath, [p], { stdio: "inherit" });
    child.on("exit", (code) => {
      if (code === 0) pass++;
      else if (code === 2) skip++; // tests use exit 2 for "server not running"
      else fail++;
      resolve();
    });
  });
}

console.log(`\nResults: ${pass} pass, ${skip} skipped (dev server offline), ${fail} fail`);
process.exit(fail > 0 ? 1 : 0);
