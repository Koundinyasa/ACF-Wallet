import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { hideBootWhenReady } from "../src/boot";

/**
 * The startup screen (src/boot.ts): fades out once the first wallet screen is drawn, never sooner
 * than 700ms, never later than 8s. The page is faked: these tests run without a browser.
 */
let observerCallback: (() => void) | null = null;

class FakeObserver {
  constructor(cb: () => void) {
    observerCallback = cb;
  }
  observe() {}
  disconnect() {
    observerCallback = null;
  }
}

function fakePage() {
  const classes = new Set<string>();
  const boot = {
    classList: { add: (c: string) => classes.add(c) },
    addEventListener: vi.fn(),
    remove: vi.fn(),
  };
  const app = { childElementCount: 0 };
  /** The wallet screens draw their first screen. */
  const draw = () => {
    app.childElementCount = 1;
    observerCallback?.();
  };
  const fading = () => classes.has("done");
  return { boot, app, draw, fading };
}

const start = (page: ReturnType<typeof fakePage>) =>
  hideBootWhenReady(page.boot as unknown as HTMLElement, page.app as unknown as HTMLElement);

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("MutationObserver", FakeObserver);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  observerCallback = null;
});

describe("startup screen", () => {
  test("stays up at least 700ms, even when the first screen draws at once", () => {
    const page = fakePage();
    start(page);
    page.draw();
    vi.advanceTimersByTime(699);
    expect(page.fading()).toBe(false);
    vi.advanceTimersByTime(1);
    expect(page.fading()).toBe(true);
  });

  test("fades out as soon as the first screen draws, after 700ms", () => {
    const page = fakePage();
    start(page);
    vi.advanceTimersByTime(1_500);
    expect(page.fading()).toBe(false);
    page.draw();
    vi.advanceTimersByTime(0);
    expect(page.fading()).toBe(true);
  });

  test("is removed from the page when the fade ends", () => {
    const page = fakePage();
    start(page);
    page.draw();
    vi.advanceTimersByTime(700);
    const [event, onEnd] = page.boot.addEventListener.mock.calls[0]!;
    expect(event).toBe("transitionend");
    (onEnd as () => void)();
    expect(page.boot.remove).toHaveBeenCalledOnce();
  });

  test("never stays longer than 8 seconds, even if nothing draws", () => {
    const page = fakePage();
    start(page);
    vi.advanceTimersByTime(7_999);
    expect(page.fading()).toBe(false);
    vi.advanceTimersByTime(1); // 8s: the limit is reached
    vi.advanceTimersByTime(1); // the fade starts on the next tick (a 0ms timer runs after 1ms)
    expect(page.fading()).toBe(true);
  });

  test("a screen already drawn before it starts watching still counts", () => {
    const page = fakePage();
    page.app.childElementCount = 1;
    start(page);
    vi.advanceTimersByTime(700);
    expect(page.fading()).toBe(true);
  });

  test("without the startup screen in the page, does nothing", () => {
    expect(() => hideBootWhenReady(null, null)).not.toThrow();
  });
});
