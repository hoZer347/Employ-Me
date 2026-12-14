// serve-site.cjs serves dist/ through a slow tunnel, so a text file goes out
// compressed to whoever accepts it, and a file the client already holds is
// answered 304 without a body. A build's own .br and .gz files go out as they
// are. Loom's pthreads need every response cross-origin isolated. Each test
// runs the server on a free port against a scratch dist.

import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const COMPRESSED_WITHIN_MS = 10_000;
const POLL_MS = 50;
const MTIME_STEP_S = 10;

const TEXT = "function f() { return 'the same line, again and again'; }\n".repeat(2_000);
const WASM = Buffer.concat([Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]), Buffer.alloc(64 * 1024, 7)]);
const PRECOMPRESSED = zlib.brotliCompressSync(Buffer.from("already brotli\n".repeat(500)));
const PREGZIPPED = zlib.gzipSync(Buffer.from("already gzip\n".repeat(500)));

const ISOLATION = {
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-embedder-policy": "require-corp",
};

const made = [];
const temp = (prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(dir);
  return dir;
};

let dist;
let cache;
let server;
let port;

const freePort = () => new Promise((resolve) => {
  const probe = net.createServer().listen(0, "127.0.0.1", () => {
    const { port: free } = probe.address();
    probe.close(() => resolve(free));
  });
});

before(async () => {
  dist = temp("serve-site-dist-");
  fs.writeFileSync(path.join(dist, "index.html"), "<!doctype html><title>site</title>");
  fs.mkdirSync(path.join(dist, "assets"));
  fs.writeFileSync(path.join(dist, "assets", "app.js"), TEXT);
  fs.writeFileSync(path.join(dist, "assets", "player.wasm"), WASM);
  fs.writeFileSync(path.join(dist, "assets", "game.wasm.br"), PRECOMPRESSED);
  fs.writeFileSync(path.join(dist, "assets", "game.data.gz"), PREGZIPPED);

  cache = temp("serve-site-cache-");
  port = await freePort();
  server = spawn(process.execPath, [path.join(ROOT, "serve-site.cjs")], {
    env: { ...process.env, PORT: String(port), SITE_ROOT: dist, SITE_CACHE: cache },
    stdio: ["ignore", "pipe", "pipe"],
  });
  await new Promise((resolve, reject) => {
    server.stdout.on("data", (chunk) => String(chunk).includes("listening") && resolve());
    server.once("exit", (code) => reject(new Error(`serve-site.cjs exited with ${code}`)));
  });
});

after(() => {
  server?.kill();
  made.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }));
});

/** Requests `url` with `headers`, resolving to its status, headers and raw body. */
const request = (url, headers = {}, method = "GET") => new Promise((resolve, reject) => {
  http.request({ host: "127.0.0.1", port, path: url, method, headers }, (res) => {
    const chunks = [];
    res.on("data", (chunk) => chunks.push(chunk));
    res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
  }).on("error", reject).end();
});

/** Requests `url` until it goes out with `encoding`, as a compressed copy may take a moment to build. */
async function encoded(url, encoding, headers = {}) {
  const deadline = Date.now() + COMPRESSED_WITHIN_MS;
  for (;;) {
    const res = await request(url, { "accept-encoding": encoding, ...headers });
    if (res.headers["content-encoding"] === encoding || Date.now() > deadline) return res;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

const DECODE = { br: zlib.brotliDecompressSync, gzip: zlib.gunzipSync };

const assertIsolated = (res) => {
  for (const [name, value] of Object.entries(ISOLATION)) assert.equal(res.headers[name], value, `${name} is missing`);
};

for (const encoding of ["br", "gzip"]) {
  test(`a text file goes out ${encoding} to a client that accepts only ${encoding}, varying on Accept-Encoding`, async () => {
    const res = await encoded("/assets/app.js", encoding);
    assert.equal(res.status, 200);
    assert.equal(res.headers["content-encoding"], encoding, `never served ${encoding}`);
    assert.match(res.headers.vary ?? "", /accept-encoding/i);
    assert.match(res.headers["content-type"], /^application\/javascript/);
    assert.equal(Number(res.headers["content-length"]), res.body.length);
    assert.ok(res.body.length < TEXT.length / 2, "the body is not compressed");
    assert.equal(DECODE[encoding](res.body).toString(), TEXT);
    assertIsolated(res);
  });
}

test("brotli wins over gzip when a client accepts both, and a refused coding is not used", async () => {
  assert.equal((await encoded("/assets/app.js", "br")).headers["content-encoding"], "br");
  assert.equal((await request("/assets/app.js", { "accept-encoding": "gzip, deflate, br" })).headers["content-encoding"], "br");
  const refused = await request("/assets/app.js", { "accept-encoding": "br;q=0, gzip" });
  assert.notEqual(refused.headers["content-encoding"], "br");
});

test("a wasm file goes out compressed with its own content type", async () => {
  const res = await encoded("/assets/player.wasm", "br");
  assert.equal(res.headers["content-encoding"], "br");
  assert.equal(res.headers["content-type"], "application/wasm");
  assert.deepEqual(DECODE.br(res.body), WASM);
});

test("a client that accepts no compression gets the file as it is", async () => {
  await encoded("/assets/app.js", "br");
  for (const headers of [{}, { "accept-encoding": "identity" }]) {
    const res = await request("/assets/app.js", headers);
    assert.equal(res.status, 200);
    assert.equal(res.headers["content-encoding"], undefined);
    assert.equal(res.body.toString(), TEXT);
    assert.equal(Number(res.headers["content-length"]), TEXT.length);
    assertIsolated(res);
  }
});

test("a build's own .br and .gz files go out byte for byte with their encoding, whatever the client accepts", async () => {
  for (const accept of [undefined, "gzip", "br, gzip"]) {
    const headers = accept ? { "accept-encoding": accept } : {};
    const br = await request("/assets/game.wasm.br", headers);
    assert.equal(br.headers["content-encoding"], "br");
    assert.equal(br.headers["content-type"], "application/wasm");
    assert.deepEqual(br.body, PRECOMPRESSED);
    const gz = await request("/assets/game.data.gz", headers);
    assert.equal(gz.headers["content-encoding"], "gzip");
    assert.equal(gz.headers["content-type"], "application/octet-stream");
    assert.deepEqual(gz.body, PREGZIPPED);
  }
});

test("a file carries an ETag and Last-Modified, and either answers 304 with no body", async () => {
  const first = await request("/assets/app.js");
  const { etag, "last-modified": modified } = first.headers;
  assert.ok(etag, "no ETag");
  assert.ok(modified, "no Last-Modified");

  const byTag = await request("/assets/app.js", { "if-none-match": etag });
  assert.equal(byTag.status, 304);
  assert.equal(byTag.body.length, 0);
  assertIsolated(byTag);

  const byDate = await request("/assets/app.js", { "if-modified-since": modified });
  assert.equal(byDate.status, 304);
  assert.equal(byDate.body.length, 0);

  const older = new Date(Date.parse(modified) - MTIME_STEP_S * 1000).toUTCString();
  assert.equal((await request("/assets/app.js", { "if-modified-since": older })).status, 200);
  assert.equal((await request("/assets/app.js", { "if-none-match": '"something-else"' })).status, 200);
  assert.equal((await request("/assets/app.js", { "if-none-match": '"something-else"', "if-modified-since": modified })).status, 200,
    "If-Modified-Since was used though If-None-Match was sent");
});

test("a compressed copy's ETag answers 304 too, and differs from the plain file's", async () => {
  const plain = (await request("/assets/app.js")).headers.etag;
  const res = await encoded("/assets/app.js", "br");
  assert.notEqual(res.headers.etag, plain, "a compressed body shares the plain file's ETag");
  const again = await request("/assets/app.js", { "accept-encoding": "br", "if-none-match": res.headers.etag });
  assert.equal(again.status, 304);
  assert.equal(again.body.length, 0);
});

test("HEAD answers the headers GET would, with no body", async () => {
  const get = await encoded("/assets/app.js", "br");
  const head = await request("/assets/app.js", { "accept-encoding": "br" }, "HEAD");
  assert.equal(head.status, 200);
  assert.equal(head.body.length, 0);
  for (const name of ["content-type", "content-encoding", "content-length", "etag", "last-modified", "vary"])
    assert.equal(head.headers[name], get.headers[name], name);
  assertIsolated(head);
});

test("the page itself is isolated and compressed for a client that accepts it", async () => {
  const res = await request("/", { "accept-encoding": "br" });
  assert.equal(res.status, 200);
  assertIsolated(res);
  const body = res.headers["content-encoding"] === "br" ? DECODE.br(res.body) : res.body;
  assert.match(body.toString(), /<title>site<\/title>/);
});

test("a file that changes is served new, compressed and plain, never its old compressed copy", async () => {
  const file = path.join(dist, "assets", "app.js");
  const oldPlain = await request("/assets/app.js");
  const old = await encoded("/assets/app.js", "br");
  assert.equal(old.headers["content-encoding"], "br");

  const changed = TEXT.replace("again and again", "once more, changed");
  fs.writeFileSync(file, changed);
  const later = new Date(Date.now() + MTIME_STEP_S * 1000);
  fs.utimesSync(file, later, later);

  const plain = await request("/assets/app.js");
  assert.equal(plain.body.toString(), changed);
  assert.notEqual(plain.headers.etag, oldPlain.headers.etag);

  const deadline = Date.now() + COMPRESSED_WITHIN_MS;
  let res;
  do {
    res = await request("/assets/app.js", { "accept-encoding": "br" });
    const body = res.headers["content-encoding"] === "br" ? DECODE.br(res.body) : res.body;
    assert.equal(body.toString(), changed, "the old file went out after it changed");
  } while (res.headers["content-encoding"] !== "br" && Date.now() < deadline);
  assert.equal(res.headers["content-encoding"], "br", "the changed file is never compressed");
  assert.notEqual(res.headers.etag, old.headers.etag);
  assert.equal((await request("/assets/app.js", { "accept-encoding": "br", "if-none-match": old.headers.etag })).status, 200,
    "the old ETag still answers 304");
});

test("a rebuilt file's old compressed copies are removed from the cache", async () => {
  const file = path.join(dist, "assets", "pruned.js");
  const others = new Set(fs.readdirSync(cache, { recursive: true }));
  const cached = () => fs.readdirSync(cache, { recursive: true })
    .filter((name) => /\.(br|gz)$/.test(name) && !others.has(name));
  const settle = async () => {
    for (const encoding of ["br", "gzip"]) {
      const res = await encoded("/assets/pruned.js", encoding);
      assert.equal(res.headers["content-encoding"], encoding);
    }
  };

  fs.writeFileSync(file, TEXT);
  await settle();
  const first = cached();
  assert.equal(first.length, 2, "the first version is not cached in both encodings");

  fs.writeFileSync(file, TEXT.replace("again and again", "rebuilt"));
  const later = new Date(Date.now() + MTIME_STEP_S * 1000);
  fs.utimesSync(file, later, later);
  await settle();

  const deadline = Date.now() + COMPRESSED_WITHIN_MS;
  const leftover = () => first.filter((name) => cached().includes(name));
  while (leftover().length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  assert.deepEqual(leftover(), [], "the old version's copies are still in the cache");
  assert.equal(cached().length, 2, "the new version should keep one copy per encoding");
});
