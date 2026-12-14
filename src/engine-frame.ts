// Puts the Loom scene into an element, and keeps its cost in step with the page.
//
// It goes in an iframe rather than straight onto the page, for a reason the
// games do not have: the engine hard-codes the "#canvas" selector and installs
// its own window-level resize and mouse handlers, both of which would collide
// with the portfolio's own.
//
// A hidden or offscreen iframe is still served animation frames, so left alone
// every demo renders on every tab. framedStage therefore mounts a demo only when
// its stage nears the viewport on the shown tab, pauses the engine's main loop
// unless the stage is on screen, and removes the iframe once the tab has been
// left for UNMOUNT_DELAY_MS, which frees its heap and worker threads.

import { BUILD_FILES, prefetch, shared } from "./demo-loading";
import { ENGINE_BASE, resolveEngineSource } from "./engine";

/** How often to look again for a player that is still starting. */
const STARTED_POLL_MS = 100;

/** How far outside the viewport a stage may be and still be mounted. */
const MOUNT_MARGIN = "100% 0px";

/** How long the tab may be left before its frames are removed. */
const UNMOUNT_DELAY_MS = 30000;

/** How long a demo may take to start before the placeholder says so. */
const STARTUP_NOTICE_MS = 30000;

const PERCENT = 100;

interface PlayerWindow extends Window {
  Module?: {
    initialized?: boolean;
    pauseMainLoop?: () => void;
    resumeMainLoop?: () => void;
  };
  MainLoop?: { scheduler?: unknown };
}

/** Fetches the player every demo shares, once, for all their bars. */
const fetchPlayer = shared(async (progress) => {
  const { sizes } = await resolveEngineSource(ENGINE_BASE);
  await prefetch(BUILD_FILES.map((file) => ({ url: `${ENGINE_BASE}/${file}`, size: sizes[file] })), progress);
});

/** The player has started and its main loop is scheduled, so it can be paused. */
function isRunning(win: PlayerWindow | null): boolean {
  return !!win?.Module?.initialized && (!win.MainLoop || !!win.MainLoop.scheduler);
}

export interface MountedEngine {
  iframe: HTMLIFrameElement;
  /** Resolves once the player in the frame has started its main loop. */
  loaded: Promise<void>;
}

/**
 * Append the engine's iframe to `stage` (which must be a positioned box; the
 * iframe fills it), running the build at `base`, once the player is fetched
 * with `progress` told how far along that is. The frame is inert, so the demo
 * takes no input or focus. Returns the frame and its load promise, so the
 * caller can reach the player and clear its own placeholder. `loaded` never
 * resolves if the frame is removed first.
 */
export async function mountEngineFrame(
  stage: HTMLElement,
  base: string,
  title: string,
  progress: (fraction: number) => void,
): Promise<MountedEngine> {
  const [{ url }] = await Promise.all([resolveEngineSource(base), fetchPlayer(progress)]);

  const iframe = document.createElement("iframe");
  iframe.src = url;
  iframe.title = `${title} engine scene`;
  iframe.className = "absolute inset-0 h-full w-full border-0";
  iframe.setAttribute("scrolling", "no");
  iframe.inert = true;

  stage.appendChild(iframe);

  const loaded = new Promise<void>((resolve) => {
    const poll = () => {
      if (!iframe.isConnected) return;
      if (isRunning(iframe.contentWindow as PlayerWindow | null)) resolve();
      else window.setTimeout(poll, STARTED_POLL_MS);
    };
    poll();
  });

  return { iframe, loaded };
}

export interface FramedMount extends MountedEngine {
  /** Called when the frame is removed, to undo anything attached to it. */
  dispose?: () => void;
}

export type MountFrame = (
  stage: HTMLElement,
  progress: (fraction: number) => void,
) => Promise<FramedMount>;

/** Pauses or resumes the main loop of the player in `iframe`, if it has one. */
function setEngineRunning(iframe: HTMLIFrameElement, running: boolean): void {
  const player = (iframe.contentWindow as PlayerWindow | null)?.Module;
  if (running) player?.resumeMainLoop?.();
  else player?.pauseMainLoop?.();
}

/**
 * The lifecycle of one framed build in `stage`, whose `.js-frame-status` child
 * and its `.js-frame-progress` bar are its placeholder. Tell it when its tab is
 * shown or left with the returned function.
 */
export function framedStage(stage: HTMLElement, mount: MountFrame): (shown: boolean) => void {
  const status = stage.querySelector<HTMLElement>(".js-frame-status")!;
  const placeholder = status.innerHTML;

  let tabShown = false;
  let near = false;
  let onScreen = false;
  let generation = 0;
  let mounting = false;
  let mounted: FramedMount | null = null;
  let ready = false;
  let applied = true;
  let unmountTimer = 0;
  let noticeTimer = 0;

  const apply = () => {
    if (!mounted || !ready) return;
    const running = tabShown && onScreen;
    if (running === applied) return;
    applied = running;
    setEngineRunning(mounted.iframe, running);
  };

  const progress = (fraction: number) => {
    const bar = status.querySelector<HTMLElement>(".js-frame-progress");
    if (!bar) return;
    bar.style.width = `${fraction * PERCENT}%`;
    bar.classList.toggle("animate-pulse", fraction >= 1);
  };

  const start = async () => {
    mounting = true;
    const mine = ++generation;
    const result = await mount(stage, progress);
    if (mine !== generation) {
      result.dispose?.();
      result.iframe.remove();
      return;
    }
    mounting = false;
    mounted = result;
    void result.loaded.then(() => {
      if (mine !== generation) return;
      window.clearTimeout(noticeTimer);
      status.remove();
      ready = true;
      applied = true;
      apply();
    });
    noticeTimer = window.setTimeout(() => {
      if (!status.isConnected) return;
      status.innerHTML = `<p class="text-sm text-slate-300">Still starting up.</p>`;
    }, STARTUP_NOTICE_MS);
  };

  const unmount = () => {
    generation++;
    window.clearTimeout(noticeTimer);
    mounting = false;
    if (mounted) {
      mounted.dispose?.();
      mounted.iframe.remove();
      mounted = null;
    }
    ready = false;
    status.innerHTML = placeholder;
    progress(0);
    stage.prepend(status);
  };

  const tryMount = () => {
    if (tabShown && near && !mounted && !mounting) void start();
  };

  new IntersectionObserver((entries) => {
    near = entries[entries.length - 1].isIntersecting;
    tryMount();
  }, { rootMargin: MOUNT_MARGIN }).observe(stage);

  new IntersectionObserver((entries) => {
    onScreen = entries[entries.length - 1].isIntersecting;
    apply();
  }).observe(stage);

  return (shown) => {
    tabShown = shown;
    if (shown) {
      window.clearTimeout(unmountTimer);
      unmountTimer = 0;
      tryMount();
    } else if (!unmountTimer) {
      unmountTimer = window.setTimeout(() => {
        unmountTimer = 0;
        unmount();
      }, UNMOUNT_DELAY_MS);
    }
    apply();
  };
}
