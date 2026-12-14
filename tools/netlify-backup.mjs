// loomhozer.ca is served out of dist/ on this machine, so when the machine or
// its tunnel is down the site is gone. The Netlify site linked in .netlify/ is
// its backup: this deploys dist/ there, as it is, whenever it has changed and
// settled, so the backup carries whatever the live site last served, live game
// builds and republished Loom demos included. Netlify cannot build the site
// itself, since the game and demo builds are git-ignored.
//
// Run: node tools/netlify-backup.mjs  (deploys dist/ once, now)

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { CONTENT_TYPE } from "../vite.config.ts";

const REPO = path.join(import.meta.dirname, "..");

/** Netlify reads per-file headers from this file at the root of the deploy. */
export const HEADERS_FILE = "_headers";

/** After a failed deploy, how long before the same dist/ is tried again. A changed one is tried at once. */
export const RETRY_MS = 15 * 60_000;

/** What dist/ last deployed as, beside the CLI's own link to the site. */
const STAMP = path.join(".netlify", "backup.json");
const SITE_LINK = path.join(".netlify", "state.json");

// Precompressed assets go out as they are, declared, as serve-site.cjs sends them.
const ENCODING = { ".br": "br", ".gz": "gzip" };

const walk = (root, dir = root) =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? walk(root, full) : [path.relative(root, full)];
  });

const urlPath = (rel) => "/" + rel.split(path.sep).map(encodeURIComponent).join("/");

/**
 * The _headers text for `root`: every .br or .gz file declares its encoding and
 * the type of the file inside it, so the browser decompresses it on arrival.
 */
export function encodingHeaders(root) {
  const blocks = [];
  for (const rel of walk(root).sort()) {
    const ext = path.extname(rel);
    if (!ENCODING[ext]) continue;
    const inner = path.extname(rel.slice(0, -ext.length));
    blocks.push(
      `${urlPath(rel)}\n  Content-Encoding: ${ENCODING[ext]}\n  Content-Type: ${CONTENT_TYPE[inner] ?? "application/octet-stream"}\n`,
    );
  }
  return blocks.join("");
}

/** Changes whenever a file in `root` is added, removed, resized or rewritten. */
export function fingerprint(root) {
  const hash = crypto.createHash("sha1");
  for (const rel of walk(root).sort()) {
    if (rel === HEADERS_FILE) continue;
    const st = fs.statSync(path.join(root, rel));
    hash.update(`${rel}\0${st.size}\0${st.mtimeMs}\n`);
  }
  return hash.digest("hex");
}

/**
 * Whether `root` holds a whole site: a page, and every bundled asset it names.
 * A build in progress has emptied dist/ or not yet written all of it.
 */
export function complete(root) {
  const page = path.join(root, "index.html");
  if (!fs.existsSync(page)) return false;
  const named = fs.readFileSync(page, "utf8").match(/\/assets\/[^"'\s)]+/g) ?? [];
  return named.every((url) => fs.existsSync(path.join(root, url)));
}

/**
 * Whether to deploy: dist/ is whole, unchanged since the last poll, differs
 * from what was deployed, and has not just failed to deploy as it stands.
 * `failed` is the fingerprint and time of the last failure, or null.
 */
export function deployDue({ previous, current, deployed, whole, failed, now }) {
  if (!whole || previous !== current || current === deployed) return false;
  return failed === null || failed.fingerprint !== current || now - failed.at >= RETRY_MS;
}

/** Whether the CLI knows which Netlify site to deploy to. */
export const linked = (repo = REPO) =>
  Boolean(process.env.NETLIFY_SITE_ID) || fs.existsSync(path.join(repo, SITE_LINK));

/** Runs the repo's Netlify CLI with `args`, resolving to its stdout. */
export function runNetlify(args, repo = REPO) {
  const require = createRequire(path.join(repo, "package.json"));
  const pkg = require.resolve("netlify-cli/package.json");
  const bin = JSON.parse(fs.readFileSync(pkg, "utf8")).bin.netlify;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(path.dirname(pkg), bin), ...args], {
      cwd: repo,
      windowsHide: true,
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0 ? resolve(out) : reject(new Error(`netlify ${args[0]} exited ${code}: ${err.trim() || out.trim()}`)),
    );
  });
}

/**
 * Writes `root`'s _headers and deploys it to production as it stands, with
 * netlify.toml's headers and redirects. Resolves to the CLI's deploy record.
 */
export async function deploy(root, run = runNetlify) {
  fs.writeFileSync(path.join(root, HEADERS_FILE), encodingHeaders(root));
  const out = await run([
    "deploy",
    "--prod",
    "--no-build",
    "--dir",
    root,
    "--json",
    "--message",
    `Backup of loomhozer.ca, ${new Date().toISOString()}`,
  ]);
  return JSON.parse(out.slice(out.indexOf("{")));
}

/**
 * Deploys `root` as deploy does, and stamps `repo` with what went, so the
 * poll does not deploy the same dist/ again.
 */
export async function deployStamped(root, { repo = REPO, run = runNetlify, now = Date.now } = {}) {
  const current = fingerprint(root);
  const record = await deploy(root, (args) => run(args, repo));
  const stampFile = path.join(repo, STAMP);
  fs.mkdirSync(path.dirname(stampFile), { recursive: true });
  fs.writeFileSync(
    stampFile,
    JSON.stringify({ fingerprint: current, deployId: record.deploy_id, at: new Date(now()).toISOString() }),
  );
  return record;
}

/**
 * Keeps the backup of `root` current: each call is one poll, which deploys it
 * once deployDue says so.
 */
export function backup(root, { repo = REPO, run = runNetlify, now = Date.now } = {}) {
  let previous = null;
  let failed = null;
  const deployed = () => {
    try {
      return JSON.parse(fs.readFileSync(path.join(repo, STAMP), "utf8")).fingerprint;
    } catch {
      return null;
    }
  };
  // A file can vanish between listing and stat while a build rewrites dist/,
  // which reads as a change, so the next poll looks again.
  const settled = () => {
    const last = previous;
    try {
      previous = fingerprint(root);
      return { current: previous, last, whole: complete(root) };
    } catch {
      previous = null;
      return null;
    }
  };
  return async () => {
    if (!linked(repo) || !fs.existsSync(root)) return;
    const seen = settled();
    if (!seen) return;
    const { current, last, whole } = seen;
    if (!deployDue({ previous: last, current, deployed: deployed(), whole, failed, now: now() })) return;
    try {
      const record = await deployStamped(root, { repo, run, now });
      failed = null;
      console.log(`backup deployed to ${record.url ?? record.deploy_url}`);
    } catch (err) {
      failed = { fingerprint: current, at: now() };
      console.error(`backup deploy failed: ${err.message}`);
    }
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const record = await deployStamped(path.join(REPO, "dist"));
  console.log(record.url ?? record.deploy_url);
}
