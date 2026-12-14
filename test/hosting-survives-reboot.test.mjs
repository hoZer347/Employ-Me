// loomhozer.ca is served from this machine: cloudflared carries the tunnel and
// serve-site.cjs answers on the origin port. Both must come back after a
// reboot before anyone signs in, so an enabled boot task has to start the
// script that launches them.

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ON_WINDOWS = process.platform === "win32";
const BOOT_TRIGGER = "MSFT_TaskBootTrigger";
const QUERY = `
$ErrorActionPreference = 'Stop'
$tasks = @(Get-ScheduledTask | Where-Object { $_.Triggers | Where-Object { $_.CimClass.CimClassName -eq '${BOOT_TRIGGER}' } } | ForEach-Object {
	[pscustomobject]@{
		Name = $_.TaskName
		State = [string]$_.State
		Arguments = @($_.Actions | ForEach-Object { $_.Arguments })
	}
})
ConvertTo-Json -InputObject $tasks -Depth 3
`;

const bootTasks = () =>
  JSON.parse(execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", QUERY], {
    encoding: "utf8",
    windowsHide: true,
  }));

const startedScript = (args) => args?.match(/-File\s+"([^"]+)"|-File\s+(\S+)/)?.slice(1).find(Boolean);

const scriptAndSiblings = (script) => {
  const dir = path.dirname(script);
  const own = fs.readFileSync(script, "utf8");
  const siblings = fs.readdirSync(dir)
    .filter((name) => name.endsWith(".ps1") && own.includes(name))
    .map((name) => fs.readFileSync(path.join(dir, name), "utf8"));
  return [own, ...siblings].join("\n");
};

test("an enabled boot task starts both the tunnel and the site server", { skip: !ON_WINDOWS && "Windows only" }, () => {
  const tasks = bootTasks();
  const starters = tasks.flatMap((task) => task.Arguments
    .map(startedScript)
    .filter((script) => script && fs.existsSync(script))
    .filter((script) => {
      const text = scriptAndSiblings(script);
      return /cloudflared[\s\S]*'tunnel', 'run'/.test(text) && /serve-site\.cjs/.test(text);
    })
    .map((script) => ({ name: task.Name, state: task.State, script })));

  assert.ok(starters.length > 0, "no boot task starts cloudflared and serve-site.cjs");
  const enabled = starters.filter((starter) => starter.state !== "Disabled");
  assert.ok(enabled.length > 0, `boot task is disabled: ${starters.map((s) => s.name).join(", ")}`);
});
