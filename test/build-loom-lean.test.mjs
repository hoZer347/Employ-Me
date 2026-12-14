// build-loom.sh builds the demos with a lean thread pool, -Lean, from an engine
// whose play-web.ps1 has that switch, and leaves it off for one that does not,
// which would refuse it. Each test runs the script against a stand-in engine,
// with a stand-in powershell on the PATH that writes the build play-web.ps1
// would and records how it was called.

import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildLoomDemos } from "../tools/loom-demos.mjs";

const PLAY_WEB_PARAMS = "param([string] $Project, [string] $Scene, [string] $Output, [double] $FixedRate = 60";
const LEAN_PARAM = ",\n    [switch] $Lean";

// Writes what play-web.ps1 -Output leaves: the page and its player.
const POWERSHELL = `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "$CALLS"
while [ $# -gt 0 ]; do
  if [ "$1" = -Output ]; then out="$(cygpath -u "$2")"; fi
  shift
done
mkdir -p "$out"
printf '<script src="player.js"></script>' > "$out/index.html"
touch "$out/player.js" "$out/player.wasm"
`;

const made = [];
after(() => made.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

const temp = (prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(dir);
  return dir;
};

/** The play-web.ps1 calls build-loom.sh makes against an engine whose script has `lean` or not. */
async function playWebCalls(lean) {
  const loom = temp("build-loom-engine-");
  fs.writeFileSync(path.join(loom, "play-web.ps1"), `${PLAY_WEB_PARAMS}${lean ? LEAN_PARAM : ""})\n`);
  for (const source of ["Physics", "Raycasts", "ShaderTime", "PreVertex", "PixelPass"])
    fs.mkdirSync(path.join(loom, "Demo Sources", source, "Scripts"), { recursive: true });

  const bin = temp("build-loom-bin-");
  fs.writeFileSync(path.join(bin, "powershell"), POWERSHELL, { mode: 0o755 });
  const calls = path.join(bin, "calls.txt");

  const saved = { PATH: process.env.PATH, CALLS: process.env.CALLS };
  process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
  process.env.CALLS = calls.replaceAll("\\", "/");
  try {
    await buildLoomDemos(loom, temp("build-loom-out-"));
  } finally {
    process.env.PATH = saved.PATH;
    if (saved.CALLS === undefined) delete process.env.CALLS;
    else process.env.CALLS = saved.CALLS;
  }
  return fs.readFileSync(calls, "utf8").trim().split("\n");
}

test("an engine whose play-web.ps1 takes -Lean builds the player and every demo lean", async () => {
  const calls = await playWebCalls(true);
  assert.ok(calls.length > 1, "play-web.ps1 was not run for the player and the demos");
  for (const call of calls) assert.match(call, / -Lean$/, `built without -Lean: ${call}`);
});

test("an engine whose play-web.ps1 has no -Lean is never passed it", async () => {
  const calls = await playWebCalls(false);
  assert.ok(calls.length > 1, "play-web.ps1 was not run for the player and the demos");
  for (const call of calls) assert.doesNotMatch(call, /-Lean/, `passed -Lean: ${call}`);
});
