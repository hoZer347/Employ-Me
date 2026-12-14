// A Loom demo costs a renderer's worth of CPU and a few hundred MB for as long
// as its frame is up, and a hidden or offscreen frame is still served animation
// frames. So a demo mounts only near the viewport on the Engine tab, renders
// only while on screen, and is removed once the tab has been left for a while,
// and a shader demo's code box follows its frame across a remount. The demos
// here are stand-ins, served in place of the builds, that count the frames they
// render and the edits they are sent.

import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openPage, sleep, startSite } from "./site-browser.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), "utf8");

const engineTs = read("src", "engine.ts");
const listed = (name) => engineTs.match(new RegExp(String.raw`export const ${name} = \[([\s\S]*?)\] as const`))[1];
const DEMO_SLUGS = [...listed("DEMOS").matchAll(/slug: "([^"]+)"/g)].map((match) => match[1]);
const SHADER_DEMOS = [...listed("SHADER_DEMOS").matchAll(/slug: "([^"]+)",[\s\S]*?file: "([^"]+)"/g)]
  .map((match) => ({ slug: match[1], file: match[2] }));
const DEMOS_BASE = engineTs.match(/export const DEMOS_BASE = "([^"]+)"/)[1];

/** The number `name` is set to in `src/<file>`, or NaN where it has none. */
const constant = (file, name) =>
  Number(read("src", file).match(new RegExp(String.raw`const ${name} = ([\d_]+);`))?.[1].replaceAll("_", ""));

const VIEW_HEIGHT = 240;
const SETTLE_MS = 400;
const RENDER_SAMPLE_MS = 400;
const SHORT_UNMOUNT_MS = 300;
const LEAK_SAMPLE_MS = 1_000;
const SHADER_TEXT = "void main()\n{\n}\n";
const SHADER = SHADER_DEMOS[0];

const ISOLATED = [
  { name: "Cross-Origin-Opener-Policy", value: "same-origin" },
  { name: "Cross-Origin-Embedder-Policy", value: "require-corp" },
  { name: "Cross-Origin-Resource-Policy", value: "same-origin" },
  { name: "Cache-Control", value: "no-store" },
];

// A player that renders on animation frames until paused, as Emscripten's main
// loop does, and tells the page each edit it is sent.
const STAND_IN = `<!doctype html><script>
  window.__frames = 0;
  let running = true;
  const tick = () => {
    if (!running) return;
    window.__frames++;
    requestAnimationFrame(tick);
  };
  window.Module = {
    initialized: true,
    pauseMainLoop() { running = false; },
    resumeMainLoop() {
      if (running) return;
      running = true;
      requestAnimationFrame(tick);
    },
    ccall(name, returns, types, values) { parent.__edits.push({ frame: frameElement.dataset.mark, name, values }); },
  };
  requestAnimationFrame(tick);
</script>`;

// Run in the page before it loads: counts the shader editor's retries, and
// shortens the Engine tab's unmount delay once a test asks it to.
const hooks = (unmountMs, retryMs) => `
  if (window === window.top) {
    window.__edits = [];
    window.__retries = 0;
    window.__shortUnmount = false;
    const realSetTimeout = window.setTimeout.bind(window);
    window.setTimeout = (handler, ms, ...rest) => {
      if (ms === ${retryMs}) window.__retries++;
      if (ms === ${unmountMs} && window.__shortUnmount) ms = ${SHORT_UNMOUNT_MS};
      return realSetTimeout(handler, ms, ...rest);
    };
  }`;

const IN_PAGE = `
  window.__stage = (slug) => document.querySelector("#demo-stage-" + slug);
  window.__frame = (slug) => __stage(slug).querySelector("iframe");
  window.__frameCounts = () => Object.fromEntries([...document.querySelectorAll("[id^='demo-stage-']")]
    .map((stage) => [stage.id.slice("demo-stage-".length), stage.querySelector("iframe")?.contentWindow?.__frames ?? null]));
  window.__scrollTo = (slug) => scrollTo({ top: __stage(slug).getBoundingClientRect().top + scrollY - 100, behavior: "instant" });
  window.__mark = () => document.querySelectorAll("[id^='demo-stage-'] iframe").forEach((frame, i) => {
    frame.dataset.mark ||= String(Date.now()) + i;
  });
  true`;

let site;
let page;

before(async () => {
  site = await startSite();
  page = await openPage({ height: VIEW_HEIGHT });

  const unmountMs = constant("engine-frame.ts", "UNMOUNT_DELAY_MS");
  const retryMs = constant("shader-editor.ts", "RETRY_MS");
  await page.call("Page.addScriptToEvaluateOnNewDocument", { source: hooks(unmountMs, retryMs) });

  const shaderFiles = Object.fromEntries(SHADER_DEMOS.map((demo) => [`${demo.slug}/${demo.file}`, SHADER_TEXT]));
  page.on("Fetch.requestPaused", ({ requestId, request }) => {
    const rel = new URL(request.url).pathname.slice(DEMOS_BASE.length + 1);
    const body = rel.endsWith("/index.html") ? STAND_IN
      : rel.endsWith("/version.json") ? JSON.stringify({ build: "stand-in", sizes: {} })
        : shaderFiles[rel] ?? "";
    void page.call("Fetch.fulfillRequest", {
      requestId,
      responseCode: 200,
      responseHeaders: [...ISOLATED, { name: "Content-Type", value: rel.endsWith(".html") ? "text/html" : "text/plain" }],
      body: Buffer.from(body).toString("base64"),
    });
  });
  await page.call("Fetch.enable", { patterns: [{ urlPattern: `*${DEMOS_BASE}/*` }] });

  await page.go(`${site.url}/#engine`, "document.readyState === 'complete' && !!document.querySelector('[id^=demo-stage-]')");
  await page.evaluate(IN_PAGE);
});

after(async () => {
  await page?.close();
  await site?.close();
});

/** Which demos render over a short while: true or false for each mounted one, null for the rest. */
async function rendering() {
  await page.call("Page.bringToFront");
  const first = await page.evaluate("__frameCounts()");
  await sleep(RENDER_SAMPLE_MS);
  const then = await page.evaluate("__frameCounts()");
  return Object.fromEntries(Object.entries(then).map(([slug, frames]) =>
    [slug, frames === null || first[slug] === null ? null : frames > first[slug]]));
}

const scrollTo = async (slug) => {
  await page.evaluate(`__scrollTo(${JSON.stringify(slug)})`);
  await sleep(SETTLE_MS);
};

const lastSlug = () => page.evaluate(`[...document.querySelectorAll("[id^='demo-stage-']")]
  .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top).at(-1).id.slice("demo-stage-".length)`);

test("the Engine tab mounts a demo only once its stage nears the viewport", async () => {
  const first = DEMO_SLUGS[0];
  const last = await lastSlug();
  await page.until(`!!__frame(${JSON.stringify(first)})`);
  const top = await page.evaluate(`__stage(${JSON.stringify(last)}).getBoundingClientRect().top`);
  assert.ok(top > VIEW_HEIGHT * 4, `the last stage is only ${top}px down, too near to tell`);
  await sleep(SETTLE_MS);
  assert.equal(await page.evaluate(`!!__frame(${JSON.stringify(last)})`), false, `${last} mounted while far offscreen`);

  await scrollTo(last);
  await page.until(`!!__frame(${JSON.stringify(last)})`);
});

test("a mounted demo renders only while its stage is on screen", async () => {
  const first = DEMO_SLUGS[0];
  const last = await lastSlug();
  await scrollTo(first);
  let now = await rendering();
  assert.equal(now[first], true, `${first} is on screen and not rendering`);
  assert.equal(now[last], false, `${last} is offscreen and rendering`);

  await scrollTo(last);
  now = await rendering();
  assert.equal(now[last], true, `${last} is on screen and not rendering`);
  assert.equal(now[first], false, `${first} is offscreen and rendering`);
});

test("leaving the Engine tab pauses every demo, and coming back resumes them in the same frames", async () => {
  await page.evaluate("__mark()");
  const marks = await page.evaluate("[...document.querySelectorAll('[id^=demo-stage-] iframe')].map((f) => f.dataset.mark)");
  assert.ok(marks.length > 0, "no demo is mounted");

  await page.evaluate("location.hash = 'main'");
  await sleep(SETTLE_MS);
  for (const [slug, on] of Object.entries(await rendering()))
    assert.notEqual(on, true, `${slug} renders while the Engine tab is hidden`);

  await page.evaluate("location.hash = 'engine'");
  await sleep(SETTLE_MS);
  const back = await page.evaluate("[...document.querySelectorAll('[id^=demo-stage-] iframe')].map((f) => f.dataset.mark)");
  assert.deepEqual(back, marks, "coming back within the delay remounted the demos");
  assert.equal((await rendering())[DEMO_SLUGS[0]], true, "the demo on screen did not resume");
});

test("a demo left off the Engine tab for the delay is removed and its placeholder comes back", async () => {
  await page.evaluate("__shortUnmount = true; location.hash = 'main'");
  await sleep(SHORT_UNMOUNT_MS + SETTLE_MS);
  await page.evaluate("__shortUnmount = false");
  assert.equal(await page.evaluate("document.querySelectorAll('[id^=demo-stage-] iframe').length"), 0,
    "a demo is still mounted after the delay");
  assert.equal(await page.evaluate("[...document.querySelectorAll('[id^=demo-stage-]')].every((stage) => stage.querySelector('.js-frame-status .js-frame-progress'))"), true,
    "a stage did not get its placeholder back");

  await page.evaluate("location.hash = 'engine'");
  await page.until(`!!__frame(${JSON.stringify(DEMO_SLUGS[0])})`);
});

test("a remounted shader demo's code box keeps its edit, sends it to the new player once, and reaches the old one not at all", async () => {
  const slug = JSON.stringify(SHADER.slug);
  const box = `document.querySelector("#shader-code-" + ${slug})`;
  const edits = () => page.evaluate("__edits.filter((edit) => edit.name === 'loom_edit_shader')");
  const edit = async (text) => {
    await page.evaluate(`${box}.value += ${JSON.stringify(text)}; ${box}.dispatchEvent(new Event("input")); true`);
    await sleep(SETTLE_MS * 2);
  };
  const mounted = async () => {
    await scrollTo(SHADER.slug);
    await page.until(`!!__frame(${slug})?.contentWindow?.Module && !__stage(${slug}).querySelector(".js-frame-status")`);
    await page.evaluate("__mark()");
    return page.evaluate(`__frame(${slug}).dataset.mark`);
  };

  const before = await mounted();
  await page.until(`${box}.value.startsWith(${JSON.stringify(SHADER_TEXT)})`);
  await page.evaluate("__edits.length = 0");
  await edit("// one\n");
  let sent = await edits();
  assert.equal(sent.length, 1, "an edit did not reach the player exactly once");
  assert.equal(sent[0].frame, before);

  await page.evaluate("__shortUnmount = true; location.hash = 'main'");
  await sleep(SHORT_UNMOUNT_MS + SETTLE_MS);
  await page.evaluate("__shortUnmount = false; __edits.length = 0; location.hash = 'engine'");
  const remounted = await mounted();
  assert.notEqual(remounted, before, "the shader demo was not remounted");
  await sleep(SETTLE_MS);
  const text = await page.evaluate(`${box}.value`);
  assert.ok(text.endsWith("// one\n"), "the remount lost the edit in the code box");
  sent = await edits();
  assert.equal(sent.length, 1, "the kept edit did not reach the new player exactly once");
  assert.notEqual(sent[0].frame, before, "the kept edit went to the removed player");
  assert.deepEqual(sent[0].values, [SHADER.file, text]);

  await page.evaluate("__edits.length = 0");
  await edit("// two\n");
  sent = await edits();
  assert.equal(sent.length, 1, "an edit after the remount did not reach the player exactly once");
  assert.equal(sent[0].frame, remounted);

  const tabs = (await page.evaluate(`${box}.value`)).split("\t").length;
  await page.evaluate(`${box}.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", cancelable: true })); true`);
  assert.equal((await page.evaluate(`${box}.value`)).split("\t").length, tabs + 1, "Tab indented more than once");

  await page.evaluate(`__frame(${slug}).contentWindow.dispatchEvent(new CustomEvent("loomshader",
    { detail: { path: ${JSON.stringify(SHADER.file)}, error: "stand-in error" } })); true`);
  assert.equal(await page.evaluate(`document.querySelector("#shader-error-" + ${slug}).textContent`), "stand-in error");

  await sleep(SETTLE_MS * 2);
  await page.evaluate("__retries = 0");
  await sleep(LEAK_SAMPLE_MS);
  assert.equal(await page.evaluate("__retries"), 0, "an editor detached from a removed frame still looks for its player");
});
