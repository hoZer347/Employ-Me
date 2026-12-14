// The Netlify backup is only worth having if it is current and loads like the
// live site: deployed once dist/ has settled and never mid-build, with every
// precompressed asset declared, and with netlify.toml sending what serve-site.cjs
// sends.

import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  HEADERS_FILE,
  RETRY_MS,
  backup,
  complete,
  deploy,
  deployDue,
  deployStamped,
  encodingHeaders,
  fingerprint,
} from "../tools/netlify-backup.mjs";

const HERE = path.join(import.meta.dirname, "..");
const PAGE = `<script type="module" src="/assets/index-abc.js"></script><link rel="stylesheet" href="/assets/index-abc.css">`;
const RECORD = { deploy_id: "d1", url: "https://example.netlify.app" };

const made = [];
const temp = (prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(dir);
  return dir;
};
after(() => made.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

function write(root, rel, body = "x") {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), body);
}

function site() {
  const root = temp("backup-dist-");
  write(root, "index.html", PAGE);
  write(root, "assets/index-abc.js");
  write(root, "assets/index-abc.css");
  write(root, "gobspin-build/Build/gobspin.wasm.br");
  write(root, "tno-artist/Build/tno-artist.0123456789.data.gz");
  write(root, "shift/Build/shift.0123456789.wasm");
  return root;
}

function linkedRepo() {
  const repo = temp("backup-repo-");
  write(repo, ".netlify/state.json", JSON.stringify({ siteId: "site" }));
  return repo;
}

function fakeCli(outcomes = []) {
  const calls = [];
  const run = async (args) => {
    calls.push(args);
    const outcome = outcomes.shift() ?? "ok";
    if (outcome !== "ok") throw new Error(outcome);
    return `Deploying...\n${JSON.stringify(RECORD)}`;
  };
  return { calls, run };
}

test("every precompressed file declares its encoding and the type of the file inside", () => {
  const text = encodingHeaders(site());
  assert.match(text, /^\/gobspin-build\/Build\/gobspin\.wasm\.br\n  Content-Encoding: br\n  Content-Type: application\/wasm$/m);
  assert.match(
    text,
    /^\/tno-artist\/Build\/tno-artist\.0123456789\.data\.gz\n  Content-Encoding: gzip\n  Content-Type: application\/octet-stream$/m,
  );
  assert.doesNotMatch(text, /shift|assets|index\.html/);
});

test("a file name that needs escaping in a URL is escaped in _headers", () => {
  const root = temp("backup-dist-");
  write(root, "a b/c.js.br");
  assert.match(encodingHeaders(root), /^\/a%20b\/c\.js\.br$/m);
});

test("the fingerprint moves with any file but not with the _headers the deploy writes", () => {
  const root = site();
  const before = fingerprint(root);
  write(root, HEADERS_FILE, "anything");
  assert.equal(fingerprint(root), before);
  write(root, "assets/index-abc.js", "changed");
  assert.notEqual(fingerprint(root), before);
});

test("dist is whole only with its page and every bundle the page names", () => {
  const root = site();
  assert.ok(complete(root));
  fs.rmSync(path.join(root, "assets/index-abc.css"));
  assert.ok(!complete(root));
  fs.rmSync(path.join(root, "index.html"));
  assert.ok(!complete(root));
});

test("a deploy is due only once dist is whole, settled, new, and not just failed", () => {
  const ready = { previous: "b", current: "b", deployed: "a", whole: true, failed: null, now: 0 };
  assert.ok(deployDue(ready));
  assert.ok(!deployDue({ ...ready, previous: "a" }), "still changing");
  assert.ok(!deployDue({ ...ready, previous: null }), "first look");
  assert.ok(!deployDue({ ...ready, deployed: "b" }), "already deployed");
  assert.ok(!deployDue({ ...ready, whole: false }), "mid-build");
  const failed = { fingerprint: "b", at: 0 };
  assert.ok(!deployDue({ ...ready, failed, now: RETRY_MS - 1 }), "just failed");
  assert.ok(deployDue({ ...ready, failed, now: RETRY_MS }), "retried later");
  assert.ok(deployDue({ ...ready, failed: { fingerprint: "a", at: 0 }, now: 1 }), "changed since the failure");
});

test("a deploy goes to production as built, with _headers written first", async () => {
  const root = site();
  const cli = fakeCli();
  const record = await deploy(root, async (args) => {
    assert.ok(fs.existsSync(path.join(root, HEADERS_FILE)), "_headers is in place when the CLI runs");
    return cli.run(args);
  });
  assert.deepEqual(record, RECORD);
  const args = cli.calls[0];
  assert.equal(args[0], "deploy");
  for (const flag of ["--prod", "--no-build", "--json"]) assert.ok(args.includes(flag), flag);
  assert.equal(args[args.indexOf("--dir") + 1], root);
  assert.equal(fs.readFileSync(path.join(root, HEADERS_FILE), "utf8"), encodingHeaders(root));
});

test("the poll deploys dist once it has settled, and again only after it changes", async () => {
  const root = site();
  const repo = linkedRepo();
  const cli = fakeCli();
  const tick = backup(root, { repo, run: cli.run });

  await tick();
  assert.equal(cli.calls.length, 0, "the first look cannot tell whether dist is settled");
  await tick();
  assert.equal(cli.calls.length, 1);
  await tick();
  assert.equal(cli.calls.length, 1, "unchanged since the deploy");

  write(root, "assets/index-abc.js", "rebuilt");
  await tick();
  assert.equal(cli.calls.length, 1, "changed since the last look");
  await tick();
  assert.equal(cli.calls.length, 2);
});

test("what was deployed survives a restart of the server", async () => {
  const root = site();
  const repo = linkedRepo();
  const first = fakeCli();
  const tick = backup(root, { repo, run: first.run });
  await tick();
  await tick();
  assert.equal(first.calls.length, 1);

  const second = fakeCli();
  const restarted = backup(root, { repo, run: second.run });
  await restarted();
  await restarted();
  assert.equal(second.calls.length, 0);
});

test("dist mid-build is never deployed", async () => {
  const root = site();
  fs.rmSync(path.join(root, "assets/index-abc.js"));
  const cli = fakeCli();
  const tick = backup(root, { repo: linkedRepo(), run: cli.run });
  await tick();
  await tick();
  assert.equal(cli.calls.length, 0);
});

test("a failed deploy is retried after the retry delay, not every poll", async () => {
  const root = site();
  const repo = linkedRepo();
  const cli = fakeCli(["offline"]);
  let clock = 0;
  const tick = backup(root, { repo, run: cli.run, now: () => clock });
  const error = console.error;
  console.error = () => {};
  try {
    await tick();
    await tick();
    assert.equal(cli.calls.length, 1);
    clock = RETRY_MS - 1;
    await tick();
    assert.equal(cli.calls.length, 1);
    clock = RETRY_MS;
    await tick();
    assert.equal(cli.calls.length, 2);
  } finally {
    console.error = error;
  }
});

test("a dist that changes after a failed deploy is deployed without waiting", async () => {
  const root = site();
  const cli = fakeCli(["offline"]);
  const tick = backup(root, { repo: linkedRepo(), run: cli.run, now: () => 0 });
  const error = console.error;
  console.error = () => {};
  try {
    await tick();
    await tick();
    assert.equal(cli.calls.length, 1);
    write(root, "assets/index-abc.js", "fixed");
    await tick();
    await tick();
    assert.equal(cli.calls.length, 2);
  } finally {
    console.error = error;
  }
});

test("a deploy run by hand is stamped, so the poll does not send it again", async () => {
  const root = site();
  const repo = linkedRepo();
  const manual = fakeCli();
  await deployStamped(root, { repo, run: manual.run });
  assert.equal(manual.calls.length, 1);
  const cli = fakeCli();
  const tick = backup(root, { repo, run: cli.run });
  await tick();
  await tick();
  assert.equal(cli.calls.length, 0);
});

test("a repo not linked to a Netlify site deploys nothing", async () => {
  const root = site();
  const cli = fakeCli();
  const saved = process.env.NETLIFY_SITE_ID;
  delete process.env.NETLIFY_SITE_ID;
  try {
    const tick = backup(root, { repo: temp("backup-unlinked-"), run: cli.run });
    await tick();
    await tick();
    assert.equal(cli.calls.length, 0);
  } finally {
    if (saved !== undefined) process.env.NETLIFY_SITE_ID = saved;
  }
});

test("the live-builds poll keeps the backup current after it republishes", () => {
  const source = fs.readFileSync(path.join(HERE, "tools", "live-builds.mjs"), "utf8");
  assert.match(source, /import \{ backup \} from "\.\/netlify-backup\.mjs";/);
  assert.match(source, /const tickBackup = backup\(root\);/);
  assert.match(source, /await tickLoom\(\);\s*await tickBackup\(\);/);
});

// --- netlify.toml ---

const toml = fs.readFileSync(path.join(HERE, "netlify.toml"), "utf8").replace(/^\s*#.*$/gm, "");
const blocks = toml.split(/^\[\[/m).slice(1);
const headerBlock = (route) => blocks.find((b) => b.startsWith("headers]]") && b.includes(`for = "${route}"`)) ?? "";

test("netlify.toml isolates every page, as Loom's pthreads need", () => {
  const all = headerBlock("/*");
  assert.match(all, /Cross-Origin-Opener-Policy = "same-origin"/);
  assert.match(all, /Cross-Origin-Embedder-Policy = "require-corp"/);
});

test("netlify.toml revalidates the text edits and caches only content-named bundles for good", () => {
  assert.match(headerBlock("/content-overrides.json"), /Cache-Control = "no-cache"/);
  assert.match(headerBlock("/assets/*"), /immutable/);
  const immutable = blocks.filter((b) => b.includes("immutable"));
  assert.equal(immutable.length, 1, "nothing named in place is cached as immutable");
});

test("netlify.toml leaves encodings to the generated _headers", () => {
  assert.doesNotMatch(toml, /Content-Encoding/);
});

test("netlify.toml falls back to the page for client routes without shadowing real files", () => {
  const redirect = blocks.find((b) => b.startsWith("redirects]]")) ?? "";
  assert.match(redirect, /from = "\/\*"/);
  assert.match(redirect, /to = "\/index\.html"/);
  assert.match(redirect, /status = 200/);
  assert.doesNotMatch(redirect, /force = true/);
});
