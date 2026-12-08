// chrome-desktop.ps1 -Show exists so the human can sign in to a site, so its
// window has to reach the desktop they are looking at, even when the caller is
// a background agent on a desktop of its own. This runs -Show from such a
// desktop and checks where the window went. It puts an off-screen Chrome on
// the user's desktop for a few seconds, so it only runs with
// LIVE_DESKTOP_TESTS=1.

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HELPER = path.join(HERE, "chrome-desktop-show.ps1");
const LAUNCHER = path.join(HERE, "..", "tools", "chrome-desktop.ps1");
const PORT = 9555;
const HIDDEN_PORT = 9556;
const OFF_SCREEN_URL = "about:blank --window-position=-32000,-32000";
const RUN_TIMEOUT_MS = 120000;
const LIVE = process.platform === "win32" && process.env.LIVE_DESKTOP_TESTS === "1";

test("-Show run from a background desktop opens Chrome on the desktop the user is looking at", { skip: !LIVE && "set LIVE_DESKTOP_TESTS=1" }, () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "chrome-show-"));
  try {
    const run = spawnSync(
      "powershell",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", HELPER, "-Port", String(PORT), "-UserDataDir", profile, "-Url", OFF_SCREEN_URL],
      { encoding: "utf8", timeout: RUN_TIMEOUT_MS },
    );
    assert.equal(run.status, 0, run.stderr);
    const result = JSON.parse(run.stdout.trim().split("\n").pop());
    assert.ok(result.browserProcesses > 0, "chrome did not start");
    assert.equal(result.onBackground, 0, "chrome's window stayed on the caller's background desktop");
    assert.ok(result.onInput > 0, `no chrome window on the user's desktop ${result.inputDesktop}`);
    assert.equal(result.exitCode, 0, "-Show failed");
  } finally {
    fs.rmSync(profile, { recursive: true, force: true });
  }
});

test("the hidden start still brings up a browser on its own desktop and reports its pid", { skip: process.platform !== "win32" && "Windows only" }, () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "chrome-hidden-"));
  const launch = (...args) => spawnSync(
    "powershell",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", LAUNCHER, "-Port", String(HIDDEN_PORT), "-UserDataDir", profile, ...args],
    { encoding: "utf8", timeout: RUN_TIMEOUT_MS },
  );
  try {
    const run = launch();
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /chrome pid \d+ on desktop 'ClaudeChrome'/);
  } finally {
    launch("-Stop");
    fs.rmSync(profile, { recursive: true, force: true });
  }
});
