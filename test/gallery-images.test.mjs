// The galleries on the Game Jams and Draft League tabs load every shot on the
// tab, so each is a WebP, and each one the page names is in public/.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const SOURCES = ["src/games.ts", "src/draft-league.ts"];
const IMAGE = /"(\/[^"]+\.(?:png|jpe?g|gif|webp|avif))"/gi;
const GALLERY_FOLDERS = ["public/games", "public/draft-league"];

const named = SOURCES.flatMap((source) =>
  [...fs.readFileSync(path.join(ROOT, source), "utf8").matchAll(IMAGE)].map((match) => ({ source, url: match[1] })));

/** True when `file` starts as a WebP does: a RIFF container of type WEBP. */
const isWebp = (file) => {
  const head = fs.readFileSync(file).subarray(0, 12);
  return head.toString("latin1", 0, 4) === "RIFF" && head.toString("latin1", 8, 12) === "WEBP";
};

test("the galleries name their shots", () => {
  for (const source of SOURCES)
    assert.ok(named.some((image) => image.source === source), `${source} names no images`);
});

for (const { source, url } of named) {
  test(`${url}, named in ${source}, is a WebP in public/`, () => {
    assert.match(url, /\.webp$/, `${source} names ${url}, which is not a WebP`);
    const file = path.join(ROOT, "public", url);
    assert.ok(fs.existsSync(file), `${url} is not in public/`);
    assert.ok(isWebp(file), `${url} is not WebP data`);
  });
}

test("no gallery folder keeps a PNG", () => {
  const pngs = GALLERY_FOLDERS.flatMap((folder) =>
    fs.readdirSync(path.join(ROOT, folder), { recursive: true }).filter((file) => /\.png$/i.test(file))
      .map((file) => `${folder}/${file}`));
  assert.deepEqual(pngs, []);
});

test("nothing in src/ names a PNG under the gallery folders", () => {
  const dir = path.join(ROOT, "src");
  for (const file of fs.readdirSync(dir).filter((name) => name.endsWith(".ts")))
    assert.doesNotMatch(fs.readFileSync(path.join(dir, file), "utf8"), /\/(games|draft-league)\/[^"'`]*\.png\b/i, `src/${file} names a PNG`);
});
