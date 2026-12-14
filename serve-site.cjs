// Static server for the production build in dist/, so the site can be served
// from this machine through the Cloudflare tunnel (loomhozer.ca) alongside the
// Netlify deploy. Node built-ins only, apart from tools/live-builds.mjs, which
// republishes the live builds through vite.config.ts.
//
// It mirrors netlify.toml: the Unity builds ship Brotli-precompressed (.br)
// assets that must go out with Content-Encoding: br and the *decoded* content
// type, and every unmatched route falls back to index.html so client-side
// routing survives a direct load or refresh.
//
// Run: node serve-site.cjs  (PORT env overrides 8082, SITE_ROOT the dist folder;
// .cjs because the package is type:module and this file is plain CommonJS)
// The build must exist first: npm run build

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pipeline } = require('stream/promises');
const zlib = require('zlib');
const edit = require('./tools/edit-server.cjs');

const PORT = Number(process.env.PORT) || 8082;
const ROOT = path.resolve(process.env.SITE_ROOT || path.join(__dirname, 'dist'));

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.shader': 'text/plain; charset=utf-8',
  '.data': 'application/octet-stream',
  '.txt': 'text/plain; charset=utf-8',
  '.pdf': 'application/pdf',
};

// A .br file is served as-is with the encoding declared; the type comes from
// the extension underneath (foo.wasm.br -> application/wasm).
// Loom runs on pthreads, which need a cross-origin isolated page; see the "/*"
// block in netlify.toml.
function headersFor(file) {
  const h = {
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Embedder-Policy': 'require-corp',
  };
  let name = file;
  if (name.endsWith('.br')) {
    h['Content-Encoding'] = 'br';
    name = name.slice(0, -3);
  } else if (name.endsWith('.gz')) {
    h['Content-Encoding'] = 'gzip';
    name = name.slice(0, -3);
  }
  h['Content-Type'] = TYPES[path.extname(name).toLowerCase()] || 'application/octet-stream';
  return h;
}

function resolve(urlPath) {
  let rel;
  try {
    rel = decodeURIComponent(urlPath.split('?')[0]);
  } catch {
    return null;
  }
  const abs = path.join(ROOT, path.normalize(rel).replace(/^([/\\])+/, ''));
  // Refuse anything that escapes dist/.
  if (abs !== ROOT && !abs.startsWith(ROOT + path.sep)) return null;
  try {
    const st = fs.statSync(abs);
    if (st.isDirectory()) {
      const idx = path.join(abs, 'index.html');
      return fs.existsSync(idx) ? idx : null;
    }
    return abs;
  } catch {
    return null;
  }
}

// Loom's WebAssembly build. Unlike Vite's output its filenames carry no content
// hash (the player, the scene and its assets are rebuilt in place), so it must not
// be cached as immutable or a rebuilt scene would never reach anyone who had
// already loaded the old one.
const ENGINE_DIR = path.join(ROOT, 'engine-build') + path.sep;

const MIN_COMPRESS_BYTES = 1024;
// Measured on the 35 MB Trust No One wasm: q9 is 3.9 s and 7.9 MB, q11 takes minutes.
const BROTLI_QUALITY = 9;
const BROTLI_WINDOW_BITS = 24;
const GZIP_LEVEL = 9;
const COMPRESSIBLE = new Set([
  '.wasm', '.data', '.js', '.mjs', '.css', '.html', '.json', '.svg', '.txt', '.shader',
]);
const ENCODING_EXT = { br: '.br', gzip: '.gz' };

// Compressed copies are built once per file version and live outside dist/, so
// resolve() can never serve them as a route.
const CACHE_DIR = process.env.SITE_CACHE || path.join(os.tmpdir(), 'serve-site-cache');
const building = new Set();

function isCompressible(file, size) {
  const ext = path.extname(file).toLowerCase();
  return COMPRESSIBLE.has(ext) && size >= MIN_COMPRESS_BYTES;
}

// The encodings an Accept-Encoding header allows, best first (br, then gzip), honouring q=0.
function acceptedEncodings(header) {
  if (!header) return [];
  const q = {};
  for (const part of String(header).split(',')) {
    const [name, ...params] = part.trim().toLowerCase().split(';');
    const m = params.map((p) => p.trim()).find((p) => p.startsWith('q='));
    q[name.trim()] = m ? Number(m.slice(2)) : 1;
  }
  const ok = (n) => (q[n] !== undefined ? q[n] : q['*'] || 0) > 0;
  return ['br', 'gzip'].filter(ok);
}

function etagFor(st, encoding) {
  const base = st.size.toString(16) + '-' + Math.floor(st.mtimeMs).toString(16);
  return '"' + base + (encoding ? ENCODING_EXT[encoding] : '') + '"';
}

function baseTag(tag) {
  return tag.trim().replace(/^W\//, '').replace(/\.(br|gz)"$/, '"');
}

// True when the request's validators show the client already holds this version.
// If-None-Match wins over If-Modified-Since, per RFC 9110.
function isFresh(headers, st) {
  const inm = headers['if-none-match'];
  if (inm) {
    if (inm.trim() === '*') return true;
    const mine = etagFor(st);
    return inm.split(',').some((t) => baseTag(t) === mine);
  }
  const ims = Date.parse(headers['if-modified-since']);
  return !Number.isNaN(ims) && Math.floor(st.mtimeMs / 1000) * 1000 <= ims;
}

// One folder per source file, holding <mtime>-<size>.br|.gz for its versions.
function cachePathFor(file, st, encoding) {
  const dir = crypto.createHash('sha1').update(file).digest('hex');
  return path.join(CACHE_DIR, dir, Math.floor(st.mtimeMs) + '-' + st.size + ENCODING_EXT[encoding]);
}

// Drops the folder's copies of older versions once a new one is complete. Both
// encodings of the current version and anything still being written stay; if a
// newer version has landed meanwhile, this one is the stale copy.
async function pruneOlder(dest) {
  const dir = path.dirname(dest);
  const version = (name) => name.slice(0, name.lastIndexOf('.'));
  const mtimeOf = (name) => Number(name.slice(0, name.indexOf('-')));
  const mine = path.basename(dest);
  const stale = [];
  for (const name of await fs.promises.readdir(dir)) {
    if (name.endsWith('.tmp') || version(name) === version(mine)) continue;
    stale.push(mtimeOf(name) > mtimeOf(mine) ? mine : name);
  }
  await Promise.all(stale.map((name) => fs.promises.unlink(path.join(dir, name)).catch(() => {})));
}

function buildCompressed(file, dest, encoding) {
  if (building.has(dest)) return;
  building.add(dest);
  const tmp = dest + '.' + process.pid + '.tmp';
  const squeeze = encoding === 'br'
    ? zlib.createBrotliCompress({
      params: {
        [zlib.constants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY,
        [zlib.constants.BROTLI_PARAM_LGWIN]: BROTLI_WINDOW_BITS,
      },
    })
    : zlib.createGzip({ level: GZIP_LEVEL });
  fs.promises.mkdir(path.dirname(dest), { recursive: true })
    .then(() => pipeline(fs.createReadStream(file), squeeze, fs.createWriteStream(tmp)))
    .then(() => fs.promises.rename(tmp, dest))
    .then(() => pruneOlder(dest))
    .catch((err) => {
      console.error('compress failed for ' + file + ': ' + err.message);
      fs.promises.unlink(tmp).catch(() => {});
    })
    .finally(() => building.delete(dest));
}

function send(req, res, file, status = 200) {
  const st = fs.statSync(file);
  const h = headersFor(file);
  // Hashed assets are immutable; HTML must revalidate so a redeploy is picked up.
  // Every .json here is state that is rewritten in place under a fixed name:
  // content-overrides.json whenever the host edits some text, and each build's
  // version.json whenever it is rebuilt. They revalidate as index.html does.
  h['Cache-Control'] = file.endsWith('.html') || file.endsWith('.json')
    ? 'no-cache'
    : file.startsWith(ENGINE_DIR)
      ? 'public, max-age=300, must-revalidate'
      : 'public, max-age=31536000, immutable';
  h['Last-Modified'] = st.mtime.toUTCString();
  const squeezable = !h['Content-Encoding'] && isCompressible(file, st.size);
  const accepted = squeezable ? acceptedEncodings(req.headers['accept-encoding']) : [];
  const wanted = accepted[0] || null;
  if (squeezable) h.Vary = 'Accept-Encoding';

  if (status === 200 && isFresh(req.headers, st)) {
    h.ETag = etagFor(st, wanted);
    res.writeHead(304, h);
    return res.end();
  }

  let source = file;
  let size = st.size;
  let encoding = null;
  // Every accepted encoding is built on first sight, so the quick gzip copy can
  // serve while brotli is still being made.
  for (const candidate of accepted) {
    const cached = cachePathFor(file, st, candidate);
    if (encoding) {
      if (!fs.existsSync(cached)) buildCompressed(file, cached, candidate);
      continue;
    }
    try {
      size = fs.statSync(cached).size;
      source = cached;
      encoding = candidate;
      h['Content-Encoding'] = candidate;
    } catch {
      buildCompressed(file, cached, candidate);
    }
  }
  h.ETag = etagFor(st, encoding);
  h['Content-Length'] = size;
  res.writeHead(status, h);
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(source).pipe(res);
}

const server = http.createServer((req, res) => {
  // In-place text editing, answered only for a request off a local socket.
  if (edit.handle(req, res)) return;

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain' });
    return res.end('Method Not Allowed');
  }
  const file = resolve(req.url || '/');
  if (file) return send(req, res, file);

  // SPA fallback, matching netlify.toml's /* -> /index.html 200 rewrite.
  const index = path.join(ROOT, 'index.html');
  if (fs.existsSync(index)) return send(req, res, index);

  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not found (is dist/ built? run: npm run build)');
});

server.listen(PORT, () => {
  console.log(`site server listening on http://127.0.0.1:${PORT} (root: ${ROOT})`);
  // A SITE_ROOT override is a scratch tree; the live builds are not republished into it.
  if (process.env.SITE_ROOT) return;
  import('./tools/live-builds.mjs')
    .then((live) => live.watch(ROOT))
    // Without it the live builds stay as last published, and serving carries on.
    .catch((err) => console.error(`live builds are not watched: ${err.message}`));
});
