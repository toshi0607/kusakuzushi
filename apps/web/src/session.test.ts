/**
 * @vitest-environment jsdom
 *
 * Covers the input wiring in `createSession`, which the rail's own unit
 * tests cannot see: which surface owns touch, and where the arrow keys
 * start from, plus the result overlay's actions. jsdom has no 2D canvas
 * context and no rAF worth the name, so this stubs both — enough to run a
 * real `Game` and read the paddle back out of it. Mirrors the harness in
 * apps/extension/src/game-runtime.test.ts.
 */

import type { ContributionGrid } from "@kusakuzushi/core";
import { clearMessageFor, DEFAULT_CONFIG, LIGHT_THEME, toGrid } from "@kusakuzushi/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createSession } from "./session";
import { saveResultImage } from "./share";
import { WEB_DARK_THEME } from "./theme";

// Saving draws a card and opens a download or a share sheet; here only what
// the result screen hands over is of interest.
vi.mock("./share", () => ({ saveResultImage: vi.fn(() => Promise.resolve()) }));

/** A 480px-wide board at x=0: half the canvas resolution, so 1px = 2 canvas px. */
const BOARD = { left: 0, top: 0, width: 480, height: 240 };
const RAIL = { left: 0, top: 248, width: 480, height: 56 };
const PADDLE_HALF = DEFAULT_CONFIG.paddleWidth / 2;

type FakeRaf = { drain: (now: number) => void };

function stubCanvasContext(): void {
  const ctx = {
    clearRect: vi.fn(),
    fillRect: vi.fn(),
    beginPath: vi.fn(),
    arc: vi.fn(),
    fill: vi.fn(),
    fillText: vi.fn(),
    roundRect: vi.fn(),
    fillStyle: "",
    globalAlpha: 1,
    font: "",
    textAlign: "",
    textBaseline: "",
  } as unknown as CanvasRenderingContext2D;
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(ctx);
}

function stubRaf(): FakeRaf {
  let nextId = 1;
  const callbacks = new Map<number, FrameRequestCallback>();
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb: FrameRequestCallback) => {
    const id = nextId++;
    callbacks.set(id, cb);
    return id;
  });
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id: number) => {
    callbacks.delete(id);
  });
  return {
    drain(now: number): void {
      const pending = [...callbacks.entries()];
      callbacks.clear();
      for (const [, cb] of pending) cb(now);
    },
  };
}

function rect(box: { left: number; top: number; width: number; height: number }): DOMRect {
  return {
    ...box,
    right: box.left + box.width,
    bottom: box.top + box.height,
    x: box.left,
    y: box.top,
    toJSON: () => ({}),
  } as DOMRect;
}

/**
 * The rail's width is what tells the board whether to hand over touch, and
 * in jsdom every element measures 0 — so the rail is sized explicitly, and
 * `railVisible: false` reproduces a device whose media query left it hidden.
 */
function stubGeometry(railVisible: boolean): void {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    if (this.classList.contains("game-canvas")) return rect(BOARD);
    if (this.classList.contains("paddle-rail")) {
      return railVisible ? rect(RAIL) : rect({ ...RAIL, width: 0, height: 0 });
    }
    return rect({ left: 0, top: 0, width: 0, height: 0 });
  });
}

/** jsdom ships no `matchMedia` at all, so the whole thing is provided here. */
function stubMatchMedia(coarsePointer: boolean): void {
  const media = (query: string): MediaQueryList =>
    ({
      matches: query === "(pointer: coarse)" ? coarsePointer : false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }) as MediaQueryList;
  Object.defineProperty(window, "matchMedia", { value: media, configurable: true, writable: true });
}

function grassGrid(): ContributionGrid {
  const cells = Array.from({ length: 28 }, (_, i) => ({
    date: `2024-01-${String(i + 7).padStart(2, "0")}`,
    count: 1,
    level: 1 as const,
  }));
  return toGrid("toshi0607", cells);
}

type Harness = {
  container: HTMLElement;
  raf: FakeRaf;
  destroy: () => void;
};

/**
 * A board with no live bricks but a stated year total: the game reaches
 * `clear` on the first frame after launch (`bricks.every(...)` over an empty
 * array), which is the only way to see the result overlay without simulating
 * a whole play-through.
 */
function clearedGrid(total: number): ContributionGrid {
  const cells = Array.from({ length: 28 }, (_, i) => ({
    date: `2024-01-${String(i + 7).padStart(2, "0")}`,
    count: 0,
    level: 0 as const,
  }));
  return { ...toGrid("toshi0607", cells), total };
}

type MountOptions = { railVisible?: boolean; coarsePointer?: boolean; grid?: ContributionGrid };

function mountSession(options: MountOptions = {}): Harness {
  const { railVisible = true, coarsePointer = true, grid = grassGrid() } = options;
  stubCanvasContext();
  stubGeometry(railVisible);
  const raf = stubRaf();

  stubMatchMedia(coarsePointer);

  const container = document.createElement("div");
  document.body.appendChild(container);
  const { destroy } = createSession(container, "toshi0607", grid, () => LIGHT_THEME, {
    onRestart: () => {},
  });
  raf.drain(0);
  return { container, raf, destroy };
}

function pointer(type: string, clientX: number, pointerType: string): MouseEvent {
  const event = new MouseEvent(type, { clientX, bubbles: true, cancelable: true });
  Object.defineProperty(event, "pointerId", { value: 1 });
  Object.defineProperty(event, "pointerType", { value: pointerType });
  return event;
}

/** The paddle's centre, read back out of what the session actually drew. */
function paddleCenter(container: HTMLElement): number {
  const handle = container.querySelector<HTMLElement>(".paddle-rail-handle");
  return (Number.parseFloat(handle?.style.left ?? "0") / 100) * DEFAULT_CONFIG.canvasWidth;
}

function isLaunched(container: HTMLElement): boolean {
  const guide = container.querySelector<HTMLElement>(".guide-overlay");
  return guide?.hidden === true;
}

describe("createSession input wiring", () => {
  let harness: Harness | null = null;

  beforeEach(() => {
    document.body.replaceChildren();
    harness = null;
  });

  afterEach(() => {
    harness?.destroy();
    vi.restoreAllMocks();
  });

  it("hands touch to the rail: the board neither steers nor launches", () => {
    // #given
    harness = mountSession();
    const canvas = harness.container.querySelector<HTMLCanvasElement>(".game-canvas");

    // #when — a finger lands on the right half of the board
    canvas?.dispatchEvent(pointer("pointermove", 384, "touch"));
    canvas?.dispatchEvent(pointer("pointerdown", 384, "touch"));
    harness.raf.drain(16);

    // #then
    expect(paddleCenter(harness.container)).toBe(DEFAULT_CONFIG.canvasWidth / 2);
    expect(isLaunched(harness.container)).toBe(false);
  });

  it("keeps the board live for a mouse", () => {
    // #given
    harness = mountSession();
    const canvas = harness.container.querySelector<HTMLCanvasElement>(".game-canvas");

    // #when
    canvas?.dispatchEvent(pointer("pointermove", 120, "mouse"));
    canvas?.dispatchEvent(pointer("pointerdown", 120, "mouse"));
    harness.raf.drain(16);

    // #then
    expect(paddleCenter(harness.container)).toBeCloseTo(240, 5);
    expect(isLaunched(harness.container)).toBe(true);
  });

  it("keeps the board live for touch when the rail is not on screen", () => {
    // #given — a touchscreen laptop: `pointer: fine`, so the media query
    // leaves the rail hidden. Without this fallback, touch would be dead.
    harness = mountSession({ railVisible: false, coarsePointer: false });
    const canvas = harness.container.querySelector<HTMLCanvasElement>(".game-canvas");

    // #when
    canvas?.dispatchEvent(pointer("pointermove", 120, "touch"));
    canvas?.dispatchEvent(pointer("pointerdown", 120, "touch"));
    harness.raf.drain(16);

    // #then
    expect(isLaunched(harness.container)).toBe(true);
  });

  it("steers from the rail and launches when the finger lifts", () => {
    // #given
    harness = mountSession();
    const rail = harness.container.querySelector<HTMLElement>(".paddle-rail");

    // #when
    rail?.dispatchEvent(pointer("pointerdown", 360, "touch"));
    harness.raf.drain(16);

    // #then
    expect(paddleCenter(harness.container)).toBeCloseTo(720, 5);
    expect(isLaunched(harness.container)).toBe(false);

    // #when
    window.dispatchEvent(pointer("pointerup", 360, "touch"));
    harness.raf.drain(32);

    // #then
    expect(isLaunched(harness.container)).toBe(true);
  });

  it("names the surface that answers: the rail on touch, click/Space otherwise", () => {
    // #given / #when
    harness = mountSession({ coarsePointer: true });

    // #then
    expect(harness.container.querySelector(".guide-overlay")?.textContent).toBe("下のバーで発射");

    // #given / #when
    harness.destroy();
    vi.restoreAllMocks();
    harness = mountSession({ coarsePointer: false, railVisible: false });

    // #then
    expect(harness.container.querySelector(".guide-overlay")?.textContent).toBe(
      "クリック / Space で発射",
    );
  });

  it("reverses direction immediately after the paddle has been held against a wall", () => {
    // #given — ArrowRight held long past the track's right end. If the key
    // cursor were clamped to [0, canvasWidth] instead of the paddle centre's
    // own range, it would keep walking to 960 while the paddle sits at 920
    harness = mountSession();
    window.dispatchEvent(new KeyboardEvent("keydown", { code: "ArrowRight" }));
    let now = 0;
    for (let i = 0; i < 25; i++) {
      now += 100;
      harness.raf.drain(now);
    }
    const atWall = paddleCenter(harness.container);

    // #when — one frame of ArrowLeft (100ms x 480px/s = 48px of travel)
    window.dispatchEvent(new KeyboardEvent("keyup", { code: "ArrowRight" }));
    window.dispatchEvent(new KeyboardEvent("keydown", { code: "ArrowLeft" }));
    now += 100;
    harness.raf.drain(now);

    // #then
    // precision 3, not 5: jsdom 31+ rounds style value serialization
    expect(atWall).toBeCloseTo(DEFAULT_CONFIG.canvasWidth - PADDLE_HALF, 3);
    expect(paddleCenter(harness.container)).toBeLessThan(atWall - 40);
  });

  it("tears down every listener it added", () => {
    // #given
    harness = mountSession();
    const canvas = harness.container.querySelector<HTMLCanvasElement>(".game-canvas");

    // #when
    harness.destroy();
    canvas?.dispatchEvent(pointer("pointerdown", 120, "mouse"));
    window.dispatchEvent(new KeyboardEvent("keydown", { code: "Space" }));

    // #then
    expect(harness.container.querySelector(".play-stack")).toBeNull();
    expect(document.body.querySelector(".paddle-rail")).toBeNull();
  });
});

describe("createSession clear overlay", () => {
  let harness: Harness | null = null;

  beforeEach(() => {
    document.body.replaceChildren();
    harness = null;
  });

  afterEach(() => {
    harness?.destroy();
    vi.restoreAllMocks();
  });

  /** Plays one frame past launch on a board that clears immediately. */
  function tauntTextFor(total: number): string {
    harness = mountSession({ grid: clearedGrid(total) });
    window.dispatchEvent(new KeyboardEvent("keydown", { code: "Space" }));
    harness.raf.drain(16);
    return harness.container.querySelector<HTMLElement>(".result-taunt")?.textContent ?? "";
  }

  it("shows the clear one-liner that matches the year's size", () => {
    // #given a board cleared on a 3,000-contribution year
    // #when
    const text = tauntTextFor(3000);
    // #then
    expect(text).toBe(clearMessageFor(3000));
  });

  it("says something different for a sparse year than for a dense one", () => {
    // #given the same clear on a 50-contribution year
    // #when
    const sparse = tauntTextFor(50);
    harness?.destroy();
    const dense = tauntTextFor(3000);
    // #then
    expect(sparse).not.toBe(dense);
    expect(sparse).not.toBe("");
  });

  it("keeps the heading naming the state, even though the taunt is the loud part", () => {
    // #given a cleared board (the taunt takes over visually — see style.css)
    tauntTextFor(3000);
    // #when
    const heading = harness?.container.querySelector<HTMLElement>(".result-overlay h2");
    // #then the accessible heading still says what happened
    expect(heading?.textContent).toBe("完全刈り取り");
  });

  it("leaves the one-liner off the gameOver screen", () => {
    // #given a real board, played so every ball is missed: the paddle parks
    // at the left wall to launch, then runs to the right wall while the ball
    // is in flight, so each life ends in a miss rather than a rally
    harness = mountSession();
    const canvas = harness.container.querySelector<HTMLCanvasElement>(".game-canvas");
    const overlay = harness.container.querySelector<HTMLElement>(".result-overlay");

    // #when
    let now = 0;
    for (let i = 0; i < 400 && overlay?.hidden !== false; i++) {
      if (isLaunched(harness.container)) {
        canvas?.dispatchEvent(pointer("pointermove", 470, "mouse"));
      } else {
        canvas?.dispatchEvent(pointer("pointermove", 10, "mouse"));
        window.dispatchEvent(new KeyboardEvent("keydown", { code: "Space" }));
      }
      now += 50;
      harness.raf.drain(now);
    }

    // #then
    expect(overlay?.querySelector("h2")?.textContent).toBe("ゲームオーバー");
    expect(overlay?.querySelector(".result-taunt")).toBeNull();
  });
});

describe("createSession result actions", () => {
  let harness: Harness | null = null;

  beforeEach(() => {
    document.body.replaceChildren();
    harness = null;
  });

  afterEach(() => {
    harness?.destroy();
    vi.restoreAllMocks();
  });

  it("hands the save button the same post text and link as the X button", () => {
    // #given a cleared board on the result screen
    vi.mocked(saveResultImage).mockClear();
    harness = mountSession({ grid: clearedGrid(3000) });
    window.dispatchEvent(new KeyboardEvent("keydown", { code: "Space" }));
    harness.raf.drain(16);
    // #when
    const saveButton = [...harness.container.querySelectorAll<HTMLButtonElement>(".result-actions button")].find(
      (button) => button.textContent === "画像を保存",
    );
    saveButton?.click();
    // #then
    const href = harness.container.querySelector<HTMLAnchorElement>("a.share-button")?.href;
    const searchParams = new URL(href!).searchParams;
    const text = searchParams.get("text");
    const url = searchParams.get("url");
    expect(vi.mocked(saveResultImage).mock.calls.map((call) => call[3])).toEqual([{ text, url }]);
  });

  it("paints the saved card's board in the night theme while the screen is light", () => {
    // #given a cleared board on a light screen (mountSession plays in
    // LIGHT_THEME). Every canvas shares the one stub context, and on a board
    // with no bricks a frame's only `fillRect` is its background.
    harness = mountSession({ grid: clearedGrid(3000) });
    window.dispatchEvent(new KeyboardEvent("keydown", { code: "Space" }));
    harness.raf.drain(16);
    const ctx = document.createElement("canvas").getContext("2d");
    const backgrounds: unknown[] = [];
    vi.spyOn(ctx!, "fillRect").mockImplementation(() => {
      backgrounds.push(ctx!.fillStyle);
    });
    // #when
    const saveButton = [...harness.container.querySelectorAll<HTMLButtonElement>(".result-actions button")].find(
      (button) => button.textContent === "画像を保存",
    );
    saveButton?.click();
    // #then the card's ink is near-white, so the board under it must be the dark one
    expect(backgrounds).toEqual([WEB_DARK_THEME.colors[0]]);
  });
});
