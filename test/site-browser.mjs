// What the browser tests share: the site served by Vite on a free port, and a
// window of its own in the shared Chrome on port 9333, driven over CDP. A
// window rather than a tab, so another session's tab never hides this one's
// page and stops its animation frames.

import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createServer } from "vite";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const CHROME = `http://127.0.0.1:${process.env.CDP_PORT ?? "9333"}`;
const CHROME_SCRIPT = path.join(ROOT, "tools", "chrome-desktop.ps1");
const ANSWER_MS = 10_000;
const POLL_MS = 50;

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Serves the site from source with Vite on a free local port. */
export async function startSite() {
  const server = await createServer({
    root: ROOT,
    configFile: path.join(ROOT, "vite.config.ts"),
    logLevel: "silent",
    clearScreen: false,
    server: { host: "127.0.0.1", port: 0, hmr: false, watch: null },
  });
  await server.listen();
  return { url: `http://127.0.0.1:${server.httpServer.address().port}`, close: () => server.close() };
}

async function chromeUp() {
  try {
    await fetch(`${CHROME}/json/version`, { signal: AbortSignal.timeout(ANSWER_MS) });
  } catch {
    await promisify(execFile)("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", CHROME_SCRIPT]);
  }
}

/** Opens a CDP session on `url`, calling `onEvent` with every event it sends. */
function connect(url, onEvent = () => {}) {
  const socket = new WebSocket(url);
  const pending = new Map();
  let nextId = 1;
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    if (!message.id) return onEvent(message);
    const { resolve, reject } = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) reject(new Error(message.error.message));
    else resolve(message.result);
  });
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
  const open = new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve);
    socket.addEventListener("error", reject);
  });
  return { open, call, close: () => socket.close() };
}

/**
 * Opens a page in a new window of the shared Chrome, `width` by `height`. Its
 * `call` sends a CDP command, `on` hears an event, `evaluate` returns what an
 * expression comes to (awaiting a promise), and `close` shuts only this window.
 */
export async function openPage({ width = 1280, height = 720 } = {}) {
  await chromeUp();
  const { webSocketDebuggerUrl } = await (await fetch(`${CHROME}/json/version`)).json();
  const browser = connect(webSocketDebuggerUrl);
  await browser.open;
  const { targetId } = await browser.call("Target.createTarget", { url: "about:blank", newWindow: true });
  browser.close();

  const listeners = new Map();
  const page = connect(`${CHROME.replace("http", "ws")}/devtools/page/${targetId}`, (message) =>
    listeners.get(message.method)?.forEach((listener) => listener(message.params)));
  await page.open;

  const on = (method, listener) => listeners.set(method, [...(listeners.get(method) ?? []), listener]);
  const evaluate = async (expression) => {
    const { result, exceptionDetails } = await page.call("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  };

  await page.call("Page.enable");
  await page.call("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });

  return {
    call: page.call,
    on,
    evaluate,

    /** Loads `url` and waits until `ready`, an expression, is true. */
    async go(url, ready = "document.readyState === 'complete'") {
      await page.call("Page.navigate", { url });
      await this.until(ready);
    },

    /** Waits until `expression` is true in the page, failing after `ms`. */
    async until(expression, ms = ANSWER_MS) {
      const deadline = Date.now() + ms;
      while (!(await evaluate(expression).catch(() => false))) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${expression}`);
        await sleep(POLL_MS);
      }
    },

    async close() {
      page.close();
      await fetch(`${CHROME}/json/close/${targetId}`).catch((err) =>
        console.error(`window ${targetId} did not close: ${err.message}`));
    },
  };
}
