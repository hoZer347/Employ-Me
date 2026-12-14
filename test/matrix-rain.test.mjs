// The rain behind every tab falls at the same speed on any screen, draws at
// most thirty times a second, stops while the page is hidden, and holds still
// for anyone who asks for reduced motion. Its frames are read off the canvas:
// each clears it, then draws a head glyph per drop with a nine-argument
// drawImage.

import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { openPage, sleep, startSite } from "./site-browser.mjs";

const MAX_FPS = 30;
const FPS_SLACK = 1.5;
const SLOW_SCREEN_MS = 50;
const SAMPLE_MS = 2_000;
const SAMPLE_TRIES = 3;
const SETTLE_MS = 500;
const SPEED_RATIO_LIMIT = 1.3;
const MS_PER_SECOND = 1000;

// Run in the page before it loads: records the rain's frames, lets a test fake
// a slow screen by holding animation frames back, and fake the page's
// visibility, and notes when the page was really hidden.
const HOOKS = `
  if (window === window.top) {
    window.__rain = [];
    let frame = null;
    const proto = CanvasRenderingContext2D.prototype;
    const clearRect = proto.clearRect;
    const drawImage = proto.drawImage;
    proto.clearRect = function (...args) {
      if (this.canvas.id === "matrix") {
        frame = { t: performance.now(), heads: [] };
        window.__rain.push(frame);
      }
      return clearRect.apply(this, args);
    };
    proto.drawImage = function (...args) {
      if (args.length === 9 && frame && this.canvas.id === "matrix") frame.heads.push(args[6]);
      return drawImage.apply(this, args);
    };

    window.__frameMs = 0;
    const request = window.requestAnimationFrame.bind(window);
    const cancel = window.cancelAnimationFrame.bind(window);
    const waiting = new Map();
    let nextId = 1;
    let delivered = -Infinity;
    window.requestAnimationFrame = (callback) => {
      const id = nextId++;
      const step = (t) => {
        if (t !== delivered && t - delivered < window.__frameMs) {
          waiting.set(id, request(step));
          return;
        }
        delivered = t;
        waiting.delete(id);
        callback(t);
      };
      waiting.set(id, request(step));
      return id;
    };
    window.cancelAnimationFrame = (id) => {
      if (waiting.has(id)) cancel(waiting.get(id));
      waiting.delete(id);
    };

    let hidden = null;
    const realHidden = Object.getOwnPropertyDescriptor(Document.prototype, "hidden").get;
    window.__realHidden = () => realHidden.call(document);
    window.__wasHidden = false;
    document.addEventListener("visibilitychange", () => {
      if (window.__realHidden()) window.__wasHidden = true;
    });
    for (const [name, value] of [["hidden", () => hidden], ["visibilityState", () => (hidden ? "hidden" : "visible")]]) {
      const real = Object.getOwnPropertyDescriptor(Document.prototype, name).get;
      Object.defineProperty(Document.prototype, name, {
        configurable: true,
        get() { return hidden === null ? real.call(this) : value(); },
      });
    }
    window.__setHidden = (on) => {
      hidden = on;
      document.dispatchEvent(new Event("visibilitychange"));
    };
  }`;

let site;
const pages = [];

before(async () => {
  site = await startSite();
});

after(async () => {
  for (const page of pages) await page.close();
  await site?.close();
});

/** A page of the site with the hooks in, under `media` features. */
async function rainPage(media = []) {
  const page = await openPage();
  pages.push(page);
  await page.call("Page.addScriptToEvaluateOnNewDocument", { source: HOOKS });
  await page.call("Emulation.setEmulatedMedia", { features: media });
  await page.go(`${site.url}/#main`, "document.readyState === 'complete' && !!document.querySelector('#matrix')");
  await sleep(SETTLE_MS);
  return page;
}

/**
 * The rain's frames over `ms`, sampled again if another test's window really
 * hid the page meanwhile, which rightly stops the rain.
 */
async function frames(page, ms = SAMPLE_MS) {
  for (let tries = 1; ; tries++) {
    await page.call("Page.bringToFront");
    await page.until("!__realHidden()");
    await page.evaluate("__rain = []; __wasHidden = false");
    await sleep(ms);
    const { drawn, wasHidden } = await page.evaluate("({ drawn: __rain, wasHidden: __wasHidden })");
    if (!wasHidden || tries === SAMPLE_TRIES) return drawn;
  }
}

/** How many frames a second `drawn` came at. */
const fps = (drawn) => ((drawn.length - 1) * MS_PER_SECOND) / (drawn.at(-1).t - drawn[0].t);

/** How far the drops fell a second over `drawn`, on average, leaving out each one's jump back to the top. */
function fallSpeed(drawn) {
  let fallen = 0;
  let drops = 0;
  for (let i = 1; i < drawn.length; i++) {
    const [from, to] = [drawn[i - 1].heads, drawn[i].heads];
    if (from.length !== to.length) continue;
    to.forEach((y, k) => (fallen += Math.max(0, y - from[k])));
    drops = to.length;
  }
  return (fallen / drops / (drawn.at(-1).t - drawn[0].t)) * MS_PER_SECOND;
}

test("the rain draws at most thirty frames a second", async () => {
  const page = await rainPage();
  const drawn = await frames(page);
  assert.ok(drawn.length > 1, "the rain is not drawing");
  assert.ok(fps(drawn) <= MAX_FPS + FPS_SLACK, `the rain drew ${fps(drawn).toFixed(1)} frames a second`);
});

test("the rain falls as fast on a slow screen as on a fast one", async () => {
  const page = await rainPage();
  const fast = fallSpeed(await frames(page));
  await page.evaluate(`__frameMs = ${SLOW_SCREEN_MS}`);
  const slow = fallSpeed(await frames(page));
  const ratio = Math.max(fast, slow) / Math.min(fast, slow);
  assert.ok(ratio < SPEED_RATIO_LIMIT,
    `${fast.toFixed(0)} px/s on this screen, ${slow.toFixed(0)} px/s at ${MS_PER_SECOND / SLOW_SCREEN_MS} Hz`);
});

test("the rain stops while the page is hidden and starts again when it is shown", async () => {
  const page = await rainPage();
  await page.evaluate("__setHidden(true)");
  assert.equal((await frames(page, SETTLE_MS)).length, 0, "the rain drew while the page was hidden");
  await page.evaluate("__setHidden(false)");
  assert.ok((await frames(page, SETTLE_MS)).length > 1, "the rain did not start again");
});

test("under prefers-reduced-motion the rain is drawn once and holds still", async () => {
  const page = await rainPage([{ name: "prefers-reduced-motion", value: "reduce" }]);
  assert.ok(await page.evaluate(`(() => {
    const canvas = document.querySelector("#matrix");
    const pixels = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data;
    return pixels.some((value, i) => i % 4 === 3 && value > 0);
  })()`), "the rain was not drawn");
  assert.equal((await frames(page)).length, 0, "the rain moved under reduced motion");
});
