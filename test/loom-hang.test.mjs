// test/loom-demos.test.mjs proves the demo load catches a hung demo on timings
// short enough to keep the suite quick. These hold those same timings to it: a
// demo that is busy but answering still loads, and a demo that hangs, before or
// after it starts, fails as hung and nothing else, well inside its deadline.

import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadLoomDemos } from "../tools/loom-demos.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const SHORT = Object.fromEntries([...fs.readFileSync(path.join(ROOT, "test", "loom-demos.test.mjs"), "utf8")
  .match(/const SHORT = \{([^}]*)\};/)[1].matchAll(/(\w+): ([\d_]+)/g)]
  .map((match) => [match[1], Number(match[2].replaceAll("_", ""))]));

// Opening a tab and loading the page, on top of the timings themselves.
const OVERHEAD_MS = 3_000;
const BUSY_TASK_MS = 50;

const made = [];
after(() => made.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

const pages = (scripts) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "loom-hang-"));
  made.push(dir);
  for (const [slug, script] of Object.entries(scripts)) {
    fs.mkdirSync(path.join(dir, slug));
    fs.writeFileSync(path.join(dir, slug, "index.html"), `<script>${script}</script>`);
  }
  return dir;
};

test("the short timings are all set", () => {
  for (const name of ["start", "run", "answer"]) assert.ok(SHORT[name] > 0, `SHORT has no ${name}`);
});

test("a demo busy in short tasks still answers, and loads", async () => {
  await loadLoomDemos(pages({
    busy: `window.Module = { initialized: true };
      setInterval(() => { const end = performance.now() + ${BUSY_TASK_MS}; while (performance.now() < end); }, 0);`,
  }), SHORT);
});

for (const [slug, script] of Object.entries({
  "hung-running": "window.Module = { initialized: true }; setTimeout(() => { for (;;); }, 50);",
  "hung-starting": "setTimeout(() => { for (;;); }, 50);",
})) {
  test(`a demo that hangs ${slug === "hung-running" ? "after" : "before"} it starts fails as hung, in time`, async () => {
    const started = Date.now();
    await assert.rejects(loadLoomDemos(pages({ [slug]: script }), SHORT), (err) => {
      assert.equal(err.message, `${slug}: it stopped answering`);
      return true;
    });
    const limit = SHORT.start + SHORT.run + 2 * SHORT.answer + OVERHEAD_MS;
    assert.ok(Date.now() - started < limit, `took ${Date.now() - started} ms, over ${limit}`);
  });
}
