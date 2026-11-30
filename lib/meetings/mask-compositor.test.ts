// What the masking chain actually does to a frame.
//
// These used to be two describes in backgrounds.test.ts that read
// `background-processor.ts` as text, because the chain lived on a class that
// built its own canvases and reached MediaPipe through a dynamic import jsdom
// cannot resolve. They admitted their own weakness: "This catches the revert; it
// does not prove the call runs."
//
// The chain now takes its surfaces from a factory and its mask as a plain array,
// so it runs here in full against a recording context. What that buys is the one
// property a regex could never reach: that no step RAISES coverage inside an
// enclosed gap. `destination-in` keeps the camera frame where the mask covers,
// so coverage in the gap between two colleagues is a strip of their real room
// reaching the outgoing track while they have an effect switched on -- which is
// exactly the bug this chain shipped, and exactly what a source match for
// "calls quietCoverageGaps before dilateCeiling" cannot tell you has stopped.

import {
  MaskCompositor,
  type Drawable,
  type SurfaceFactory,
} from "./mask-compositor";
import { PERSON_LABEL, coverageFromConfidence, maskFeatherPx, maskGrid, sharpenEdge } from "./backgrounds";

/** One recorded context call, tagged with which surface it was made on. */
interface Call {
  surface: string;
  op: string;
  args: readonly unknown[];
}

interface Recorder {
  factory: SurfaceFactory;
  calls: Call[];
  /** What the camera shows at grid size, as luma, for `getImageData` on the
   *  segmenter's input surface. Flat grey unless a test sets it: a still camera. */
  camera: (x: number, y: number) => number;
  /** Surfaces in creation order, which is how the tests name them. */
  names: string[];
  sizes: Record<string, { width: number; height: number; alpha: boolean }>;
  /** Every alpha channel handed to putImageData, snapshotted. */
  masks: Uint8ClampedArray[];
  ops(surface: string): string[];
}

/**
 * The eight surfaces `create` builds, in the order it builds them.
 *
 * Named here so the assertions below can say "the scratch surface" instead of
 * "s1", and pinned by its own test, so a reordering inside `create` fails loudly
 * rather than quietly re-pointing every other test in this file at the wrong
 * canvas.
 */
const SURFACES = ["output", "scratch", "mask", "segInput", "feathered", "backdrop", "veil", "veilBlur"] as const;

function recorder(mode: { filter?: boolean } = {}): Recorder {
  const calls: Call[] = [];
  const names: string[] = [];
  const sizes: Recorder["sizes"] = {};
  const masks: Uint8ClampedArray[] = [];
  // Filled in below, read lazily by the contexts the factory hands out.
  let recorderRef: Recorder;

  const factory: SurfaceFactory = (width, height, opts) => {
    const name = names.length < SURFACES.length ? SURFACES[names.length] : `extra${names.length}`;
    names.push(name);
    sizes[name] = { width, height, alpha: opts.alpha };

    const surface = { width, height };
    const log = (op: string, ...args: unknown[]) => { calls.push({ surface: name, op, args }); };

    const ctx = {
      save: () => log("save"),
      restore: () => log("restore"),
      clearRect: (...a: unknown[]) => log("clearRect", ...a),
      beginPath: () => log("beginPath"),
      moveTo: (...a: unknown[]) => log("moveTo", ...a),
      lineTo: (...a: unknown[]) => log("lineTo", ...a),
      stroke: () => log("stroke"),
      fillRect: (...a: unknown[]) => log("fillRect", ...a),
      drawImage: (src: unknown, ...a: unknown[]) => {
        // Recorded by NAME, not by identity: what matters is which surface was
        // drawn where, and an object reference in a failure message is unreadable.
        const label = typeof src === "string" ? src
          : names.find((n) => sizes[n] && src === surfaceOf(n)) ?? "?";
        log("drawImage", label, ...a);
      },
      createImageData: (w: number, h: number) => ({
        width: w, height: h, data: new Uint8ClampedArray(w * h * 4),
      }),
      getImageData: (_x: number, _y: number, w: number, h: number) => {
        // The camera, as the compositor reads it back from the segmenter's
        // input surface: whatever `rec.camera` says, in every channel.
        const data = new Uint8ClampedArray(w * h * 4);
        for (let y = 0, p = 0; y < h; y++) {
          for (let x = 0; x < w; x++, p += 4) {
            const v = recorderRef.camera(x, y);
            data[p] = v; data[p + 1] = v; data[p + 2] = v; data[p + 3] = 255;
          }
        }
        log("getImageData");
        return { width: w, height: h, data };
      },
      putImageData: (image: { width: number; height: number; data: Uint8ClampedArray }) => {
        // Snapshotted: the compositor reuses one ImageData for the life of a
        // grid, so holding the reference would give every frame the last frame's
        // bytes.
        const alpha = new Uint8ClampedArray(image.width * image.height);
        for (let i = 0, p = 3; i < alpha.length; i++, p += 4) alpha[i] = image.data[p];
        masks.push(alpha);
        log("putImageData");
      },
      createLinearGradient: () => ({ addColorStop: () => {} }),
      createRadialGradient: () => ({ addColorStop: () => {} }),
      set globalCompositeOperation(value: string) { log("composite", value); },
      get globalCompositeOperation() { return "source-over"; },
      fillStyle: "" as unknown,
      strokeStyle: "" as unknown,
      lineWidth: 1,
    };

    // `filter` is an accessor the chain sets, except on a recorder standing in
    // for Safari before 18, where the context has no such property at all --
    // not on the prototype, so `"filter" in ctx` is false -- and an assignment
    // would be an expando nothing reads.
    if (mode.filter !== false) {
      Object.defineProperty(ctx, "filter", {
        configurable: true,
        get: () => "none",
        set: (value: string) => log("filter", value),
      });
    }

    const drawable = { surface, ctx } as unknown as Drawable;
    built.set(name, drawable.surface);
    return drawable;
  };

  const built = new Map<string, unknown>();
  const surfaceOf = (name: string) => built.get(name);

  recorderRef = {
    factory, calls, names, sizes, masks,
    camera: () => 128,
    ops: (surface) => calls.filter((c) => c.surface === surface).map((c) => c.op),
  };
  return recorderRef;
}

/** A frame the chain can draw. Its identity is a string so the log is readable. */
function frame(width: number, height: number) {
  return { source: "camera" as unknown as CanvasImageSource, width, height };
}

/**
 * A confidence mask at grid resolution, filled by a predicate.
 *
 * Grid resolution so `sampleCoverageFromConfidence` takes its fast path and the
 * cell at (x, y) is the cell the test put there -- the resampling path is pinned
 * in backgrounds.test.ts and is not what these tests are about.
 */
function confidenceAt(
  width: number,
  height: number,
  value: (x: number, y: number) => number,
): { kind: "confidence"; data: Float32Array; width: number; height: number } {
  const data = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) data[y * width + x] = value(x, y);
  }
  return { kind: "confidence", data, width, height };
}

/**
 * Confidence in the uncertainty band, chosen so the tests are not vacuous.
 *
 * 0.17 ramps to coverage 89: under `GAP_QUIET_CEILING` (96), so quieting applies
 * to it, and close enough to the midpoint that `sharpenEdge` at EDGE_CONTRAST 3
 * leaves 12 rather than clamping it to zero. A fainter value reaches the mask
 * as 0 whether it was quieted or not, and every assertion about the gap then
 * passes on a chain that never quieted anything. (It was 0.13 when the ramp
 * started at 0.04 and the contrast was 2; both moved, and this with them. The
 * assertions below pin the two properties rather than the number.)
 */
const FAINT = 0.17;
const SOLID = 1;

describe("the surfaces the chain builds", () => {
  it("builds them in the order the tests name them", () => {
    const rec = recorder();
    const grid = maskGrid(64, 48);
    expect(MaskCompositor.create(rec.factory, 64, 48)).not.toBeNull();

    expect(rec.names).toEqual([...SURFACES]);
    expect(rec.sizes.output).toEqual({ width: 64, height: 48, alpha: false });
    expect(rec.sizes.scratch).toEqual({ width: 64, height: 48, alpha: true });
    expect(rec.sizes.mask).toEqual({ width: grid.width, height: grid.height, alpha: true });
    expect(rec.sizes.segInput).toEqual({ width: grid.width, height: grid.height, alpha: false });
    expect(rec.sizes.feathered).toEqual({ width: grid.width, height: grid.height, alpha: true });
    expect(rec.sizes.backdrop).toEqual({ width: 32, height: 24, alpha: false });
    // The veil is built through alpha: the person is cut out of one surface and
    // the other's blur has to carry how much of each pixel was room.
    expect(rec.sizes.veil).toEqual({ width: 32, height: 24, alpha: true });
    expect(rec.sizes.veilBlur).toEqual({ width: 32, height: 24, alpha: true });
  });

  /**
   * A browser that refuses a context is a fallback, not an exception. There is a
   * real cause: a page that has exhausted its WebGL/2D context pool, which a call
   * with a dozen tiles and a screen share can reach.
   */
  it("reports that it cannot run rather than throwing", () => {
    const refuseThird: SurfaceFactory = (() => {
      let n = 0;
      return () => (n++ === 2 ? null : { surface: { width: 0, height: 0 }, ctx: {} } as unknown as Drawable);
    })();
    expect(MaskCompositor.create(refuseThird, 64, 48)).toBeNull();
  });
});

describe("the composite keeps the frame where the mask covers", () => {
  it("paints the background first, then the masked person over it", () => {
    const rec = recorder();
    const c = MaskCompositor.create(rec.factory, 64, 48)!;
    const grid = c.grid;
    c.setEffect({ kind: "template", id: "neural" });
    c.compose(frame(64, 48), confidenceAt(grid.width, grid.height, () => SOLID));

    // On the scratch surface: the camera frame, then `destination-in` with the
    // feathered mask. That operator is the whole reason coverage in a gap leaks
    // the room -- it KEEPS what the mask covers -- so the order is asserted
    // rather than described.
    const scratch = rec.calls.filter((call) => call.surface === "scratch");
    const composite = scratch.findIndex((call) => call.op === "composite" && call.args[0] === "destination-in");
    const camera = scratch.findIndex((call) => call.op === "drawImage" && call.args[0] === "camera");
    const mask = scratch.findIndex((call) => call.op === "drawImage" && call.args[0] === "feathered");
    expect(camera).toBeGreaterThanOrEqual(0);
    expect(composite).toBeGreaterThan(camera);
    expect(mask).toBeGreaterThan(composite);

    // And on the output: something that is not the camera, then the scratch.
    const output = rec.calls.filter((call) => call.surface === "output" && call.op === "drawImage");
    expect(output.map((call) => call.args[0])).toEqual(["extra8", "scratch"]);
  });

  it("softens the mask at grid size, by a distance measured in frame pixels", () => {
    const rec = recorder();
    const c = MaskCompositor.create(rec.factory, 1280, 720)!;
    const grid = c.grid;
    c.compose(frame(1280, 720), confidenceAt(grid.width, grid.height, () => SOLID));

    const blur = rec.calls.find((call) => call.surface === "feathered" && call.op === "filter");
    // maskFeatherPx(1280) frame pixels, over a grid 2.66 frame pixels across.
    expect(maskFeatherPx(1280)).toBe(3);
    expect(blur?.args[0]).toBe(`blur(${maskFeatherPx(1280) / grid.scale}px)`);
  });

  /**
   * With an effect on and no mask to apply it with, the room goes out of focus
   * rather than sharp.
   *
   * This test used to assert the opposite, and the comment it was asserting said
   * why: a black frame is video nobody can see, so the unprocessed camera is the
   * honest thing to show. The first half of that still holds; the second half was
   * answering the wrong question. For the few seconds the 12MB runtime takes to
   * arrive, and on every frame the model returns nothing for, what went out was
   * the sharp room — which is the one thing somebody who turned a background on
   * asked not to send. Out of focus keeps a moving person on screen and makes
   * what is behind them unreadable, and needs neither a model nor artwork.
   */
  it("veils the room when there is no mask yet", () => {
    const rec = recorder();
    const c = MaskCompositor.create(rec.factory, 64, 48)!;
    c.setEffect({ kind: "blur", strength: "heavy" });
    c.passThrough(frame(64, 48));

    // No person is composited -- there is no mask to do it with -- and for the
    // same reason nobody is cut out of the room: it is the whole frame, blurred.
    expect(rec.ops("scratch")).toEqual([]);
    expect(rec.ops("veil")).toEqual([]);
    expect(rec.ops("veilBlur")).toEqual([]);
    const backdrop = rec.calls.filter((call) => call.surface === "backdrop");
    expect(backdrop.some((call) => call.op === "filter" && String(call.args[0]).startsWith("blur("))).toBe(true);
    // And what reaches the output is that surface, not the camera.
    expect(rec.calls.filter((call) => call.surface === "output" && call.op === "drawImage"))
      .toEqual([{ surface: "output", op: "drawImage", args: ["backdrop", 0, 0, 64, 48] }]);
  });

  /**
   * Where the context has no `filter` — Safari before 18 — the room is still
   * veiled, by scaling through a small surface rather than by a filter that
   * would have been silently ignored. The person who asked for a blur must not
   * send a sharp room because of which browser they opened.
   */
  it("still veils the room on a context without filters", () => {
    // A frame big enough for the heavy blur's radius to be several pixels
    // once scaled to the backdrop; at 64px it rounds to one and is a plain draw.
    const rec = recorder({ filter: false });
    const c = MaskCompositor.create(rec.factory, 640, 480)!;
    c.setEffect({ kind: "blur", strength: "heavy" });
    c.passThrough(frame(640, 480));

    // No filter was set anywhere -- there is nothing to set it on.
    expect(rec.calls.some((call) => call.op === "filter")).toBe(false);
    // The camera went DOWN into a small scratch surface, which came back up
    // onto the backdrop scaled over the whole frame (the 9-argument draw).
    const scratchName = rec.names.find((n) => n.startsWith("extra"))!;
    expect(scratchName).toBeDefined();
    expect(rec.sizes[scratchName].width).toBeLessThan(rec.sizes.backdrop.width);
    expect(rec.ops(scratchName)).toEqual(["clearRect", "drawImage"]);
    const backdropDraws = rec.calls.filter((call) => call.surface === "backdrop" && call.op === "drawImage");
    expect(backdropDraws).toHaveLength(1);
    expect(backdropDraws[0].args[0]).toBe(scratchName);
    expect(backdropDraws[0].args).toHaveLength(9);
    // And the output is the veiled backdrop, not the camera.
    expect(rec.calls.filter((call) => call.surface === "output" && call.op === "drawImage"))
      .toEqual([{ surface: "output", op: "drawImage", args: ["backdrop", 0, 0, 640, 480] }]);
  });

  /**
   * And with no effect on, nothing is veiled. Somebody who has not asked for a
   * background gets their camera, which is also what the waiting-room preview and
   * every unprocessed path depends on.
   */
  it("draws the plain camera when no effect is on", () => {
    const rec = recorder();
    const c = MaskCompositor.create(rec.factory, 64, 48)!;
    c.passThrough(frame(64, 48));

    expect(rec.calls.filter((call) => call.surface === "output"))
      .toEqual([{ surface: "output", op: "drawImage", args: ["camera", 0, 0, 64, 48] }]);
    expect(rec.calls.filter((call) => call.surface === "backdrop")).toEqual([]);
  });
});

/**
 * The two shape passes, through the real chain.
 *
 * mask-structure.test.ts proves the rules; this proves the compositor runs them,
 * in the order that keeps them honest, and that what comes out the far end of the
 * blend and the edge tightening still has the hole closed and the chair kept.
 */
describe("what the person is touching, and what is inside them", () => {
  const WIDTH = 160;
  const HEIGHT = 120;
  const CHAIR = 0.16;   // the confidence backgrounds.ts measured for a chair edge

  /** Somebody in a chair, with a hole in their chest and a shelf across the room. */
  const seated = () => confidenceAt(WIDTH, HEIGHT, (x, y) => {
    if (x >= 78 && x <= 80 && y >= 70 && y <= 72) return 0.03;      // the hole
    if (x >= 60 && x <= 100 && y >= 40 && y <= 110) return SOLID;   // torso
    if (x >= 46 && x <= 59 && y >= 50 && y <= 110) return CHAIR;    // chair back
    if (x >= 5 && x <= 20 && y >= 5 && y <= 25) return CHAIR;       // a shelf, far off
    return 0;
  });

  const alphaAt = (mask: Uint8ClampedArray, x: number, y: number) => mask[y * WIDTH + x];

  it("is measuring a mask that really had a hole and a chair in it", () => {
    // Otherwise everything below passes on a frame with nothing to find.
    expect(coverageFromConfidence(0.03)).toBe(0);
    expect(coverageFromConfidence(CHAIR)).toBeGreaterThan(0);
    expect(coverageFromConfidence(CHAIR)).toBeLessThan(200);
  });

  it("closes the hole, keeps the chair, and leaves the far shelf hidden", () => {
    const rec = recorder();
    const c = MaskCompositor.create(rec.factory, WIDTH, HEIGHT)!;
    expect(c.grid).toEqual({ width: WIDTH, height: HEIGHT, scale: 1 });
    c.setEffect({ kind: "blur", strength: "heavy" });
    c.compose(frame(WIDTH, HEIGHT), seated());

    const mask = rec.masks[0];
    expect(alphaAt(mask, 79, 71)).toBe(255);          // the hole, filled
    expect(alphaAt(mask, 52, 80)).toBeGreaterThan(200); // the chair, kept
    expect(alphaAt(mask, 12, 15)).toBe(0);            // the shelf, hidden
    expect(alphaAt(mask, 140, 10)).toBe(0);           // and the wall
  });
});

/**
 * The property the whole gap change turns on.
 *
 * A 64px frame is used deliberately: at that size the dilation radii round down
 * to a falloff that spreads nothing, so what reaches the mask is the quieting and
 * the ceiling alone, with no growth to confuse the reading. The 1280px case below
 * is where growth is real.
 */
describe("nothing raises coverage inside an enclosed gap", () => {
  const WIDTH = 64;
  const HEIGHT = 48;
  const ROW = 10;
  const LEFT = [10, 20] as const;
  const RIGHT = [26, 36] as const;
  const GAP = [21, 25] as const;

  /**
   * Two people in a band three rows tall with a faint, wandering strip of room
   * between them. Three rows rather than one: the sharpen reads the history
   * averaged over a 3x3 box, and a person one cell tall would be averaged against
   * the empty rows either side of them into nothing.
   */
  const twoPeople = () => confidenceAt(WIDTH, HEIGHT, (x, y) => {
    if (y < ROW - 1 || y > ROW + 1) return 0;
    if (x >= LEFT[0] && x <= LEFT[1]) return SOLID;
    if (x >= RIGHT[0] && x <= RIGHT[1]) return SOLID;
    if (x >= GAP[0] && x <= GAP[1]) return FAINT;
    return 0;
  });

  it("starts from a mask that really does have coverage in the gap", () => {
    // Otherwise the test below passes on a mask that never leaked.
    expect(coverageFromConfidence(FAINT)).toBeGreaterThan(0);
    expect(coverageFromConfidence(FAINT)).toBeLessThan(96);
    // And it would survive the sharpen, so a gap this chain failed to quiet
    // would show. Computed through the real function so the contrast cannot
    // drift away from this check.
    expect(sharpenEdge(new Uint8ClampedArray(1), Uint8ClampedArray.of(coverageFromConfidence(FAINT)))[0]).toBeGreaterThan(0);
  });

  it("hands the compositor's mask zero alpha across the gap", () => {
    const rec = recorder();
    const c = MaskCompositor.create(rec.factory, WIDTH, HEIGHT)!;
    expect(c.grid).toEqual({ width: WIDTH, height: HEIGHT, scale: 1 });
    c.compose(frame(WIDTH, HEIGHT), twoPeople());

    const alpha = rec.masks.at(-1)!;
    for (let x = GAP[0]; x <= GAP[1]; x++) {
      expect(alpha[ROW * WIDTH + x]).toBe(0);
    }
  });

  it("keeps both people, so the gap was quieted and not the mask", () => {
    const rec = recorder();
    const c = MaskCompositor.create(rec.factory, WIDTH, HEIGHT)!;
    c.compose(frame(WIDTH, HEIGHT), twoPeople());

    const alpha = rec.masks.at(-1)!;
    expect(alpha[ROW * WIDTH + LEFT[0] + 1]).toBe(255);
    expect(alpha[ROW * WIDTH + RIGHT[0] + 1]).toBe(255);
  });

  /**
   * The ordering the deleted source test was reaching for, as behaviour.
   *
   * Quieting runs before the growth ceiling is built, so the cells it zeroes are
   * closed to growth too. Were it to run afterwards, the ceiling would record
   * those faint cells as fillable and the side dilation would push the people's
   * 255 back across the gap. This asserts the gap stays empty on a frame wide
   * enough for that growth to be real.
   */
  it("still stays empty at a size where growth would otherwise fill it", () => {
    const rec = recorder();
    const c = MaskCompositor.create(rec.factory, 1280, 720)!;
    const grid = c.grid;
    const gap: [number, number] = [240, 245];
    const row = 100;
    c.compose(frame(1280, 720), confidenceAt(grid.width, grid.height, (x, y) => {
      if (y !== row) return 0;
      if (x >= 200 && x < gap[0]) return SOLID;
      if (x > gap[1] && x <= 300) return SOLID;
      if (x >= gap[0] && x <= gap[1]) return FAINT;
      return 0;
    }));

    const alpha = rec.masks.at(-1)!;
    for (let x = gap[0]; x <= gap[1]; x++) {
      expect(alpha[row * grid.width + x]).toBe(0);
    }
  });

  /**
   * The category path has no graded tail of its own to leak.
   *
   * It is a bare yes/no at a threshold the model chose, so at grid resolution
   * every cell arrives 0 or 255 and there is nothing under the quieting ceiling
   * to find. Quieting still runs on it -- the call sits before the branch that
   * tells the two paths apart -- and this records the reason that is belt and
   * braces rather than load-bearing: anything this path could leak would have to
   * come from a build returning graded values through it.
   */
  it("arrives binary on the category path, with nothing in the gap", () => {
    const rec = recorder();
    const c = MaskCompositor.create(rec.factory, WIDTH, HEIGHT)!;
    // Inverted from what it looks like it should be, and the constant is
    // imported rather than written out so the test cannot drift from it: the
    // shipped model has one class, so the PERSON is label 0 and everything else
    // is 255, MediaPipe's filler for "no category".
    const data = new Uint8Array(WIDTH * HEIGHT).fill(255);
    for (let y = ROW - 1; y <= ROW + 1; y++) {
      for (let x = LEFT[0]; x <= LEFT[1]; x++) data[y * WIDTH + x] = PERSON_LABEL;
      for (let x = RIGHT[0]; x <= RIGHT[1]; x++) data[y * WIDTH + x] = PERSON_LABEL;
      // What a graded build would put here. On this path it is thresholded away.
      for (let x = GAP[0]; x <= GAP[1]; x++) data[y * WIDTH + x] = 40;
    }
    c.compose(frame(WIDTH, HEIGHT), { kind: "category", data, width: WIDTH, height: HEIGHT });

    // The gap arrives with nothing in it, and the people arrive whole. The
    // mask as a whole is no longer binary -- the 3x3 box before the sharpen
    // grades the outer cells of a person against the room -- so the check is on
    // the cells that matter rather than on the set of values.
    const alpha = rec.masks.at(-1)!;
    for (let x = GAP[0]; x <= GAP[1]; x++) expect(alpha[ROW * WIDTH + x]).toBe(0);
    expect(alpha[ROW * WIDTH + LEFT[0] + 1]).toBe(255);
    expect(alpha[ROW * WIDTH + RIGHT[1] - 1]).toBe(255);
  });
});

describe("growth over headwear", () => {
  /**
   * The bottom of the band headwear measures in: a cap, a headwrap or a helmet
   * scores 0.20 to 0.34 (see MASK_SMOOTHING_UNCERTAIN and CONFIDENCE_PERSON in
   * backgrounds.ts). Below it, a value the model gives the room beside a
   * shoulder, which the ramp lets in and nothing may fill.
   */
  const HEADWEAR = 0.20;
  const FAINTER_THAN_HEADWEAR = 0.15;

  it("fills an uncertain band above a solid body", () => {
    const rec = recorder();
    const c = MaskCompositor.create(rec.factory, 1280, 720)!;
    const grid = c.grid;
    const band = [40, 44] as const;
    const body = 45;
    const column = 200;
    c.compose(frame(1280, 720), confidenceAt(grid.width, grid.height, (x, y) => {
      if (x < column || x > column + 40) return 0;
      if (y >= body && y <= body + 40) return SOLID;
      if (y >= band[0] && y <= band[1]) return HEADWEAR;
      return 0;
    }));

    const alpha = rec.masks.at(-1)!;
    expect(alpha[band[1] * grid.width + column + 20]).toBe(255);
  });

  /**
   * And a band fainter than headwear ever measures is raised, not filled. This
   * used to come out at full, and not because of growth: the five-cell band was
   * thick enough for the structure pass to call it a chair, and the same pass
   * was hardening the model's soft boundary into the finger-wide halo. Growth
   * alone may take a cell to twice what the model gave it (GROWTH_HEADROOM),
   * which at 0.13 is well above the midpoint after the sharpen and well short
   * of solid -- faint stays faint, as the room beside a shoulder must.
   */
  it("raises a band fainter than headwear without filling it", () => {
    const rec = recorder();
    const c = MaskCompositor.create(rec.factory, 1280, 720)!;
    const grid = c.grid;
    const band = [40, 44] as const;
    const body = 45;
    const column = 200;
    c.compose(frame(1280, 720), confidenceAt(grid.width, grid.height, (x, y) => {
      if (x < column || x > column + 40) return 0;
      if (y >= body && y <= body + 40) return SOLID;
      if (y >= band[0] && y <= band[1]) return FAINTER_THAN_HEADWEAR;
      return 0;
    }));

    const alpha = rec.masks.at(-1)!;
    // The middle of the band, not its bottom row: the sharpen reads a 3x3 box
    // of the history, and the row touching the solid body is averaged with it.
    const cell = alpha[(band[1] - 2) * grid.width + column + 20];
    // What the ramp alone would leave after the sharpen, and what growth adds.
    const unaided = sharpenEdge(new Uint8ClampedArray(1), Uint8ClampedArray.of(coverageFromConfidence(FAINTER_THAN_HEADWEAR)))[0];
    expect(cell).toBeGreaterThan(unaided);
    expect(cell).toBeLessThan(255);
  });

  /**
   * And the ceiling is applied only on the graded path, which is the other half
   * of the same decision. A category mask has no uncertainty band, so a ceiling
   * built from it would forbid all growth and hand back exactly the missing
   * headwear growth exists to keep. So here growth DOES reach above the body.
   */
  it("grows unconstrained on the category path, which has no uncertainty band", () => {
    const rec = recorder();
    const c = MaskCompositor.create(rec.factory, 1280, 720)!;
    const grid = c.grid;
    const body = 45;
    const column = 200;
    const data = new Uint8Array(grid.width * grid.height).fill(255);
    for (let y = body; y <= body + 40; y++) {
      for (let x = column; x <= column + 40; x++) data[y * grid.width + x] = PERSON_LABEL;
    }
    c.compose(frame(1280, 720), { kind: "category", data, width: grid.width, height: grid.height });

    const alpha = rec.masks.at(-1)!;
    expect(alpha[(body - 1) * grid.width + column + 20]).toBeGreaterThan(0);
  });

  it("does not invent coverage where the model was confident there is none", () => {
    const rec = recorder();
    const c = MaskCompositor.create(rec.factory, 1280, 720)!;
    const grid = c.grid;
    const body = 45;
    const column = 200;
    c.compose(frame(1280, 720), confidenceAt(grid.width, grid.height, (x, y) => (
      x >= column && x <= column + 40 && y >= body && y <= body + 40 ? SOLID : 0
    )));

    const alpha = rec.masks.at(-1)!;
    // One row above the body, where confidence was exactly zero.
    expect(alpha[(body - 1) * grid.width + column + 20]).toBe(0);
  });
});

describe("the mask carried between frames", () => {
  const WIDTH = 64;
  const HEIGHT = 48;
  const all = (v: number) => confidenceAt(WIDTH, HEIGHT, () => v);

  it("seeds from the first frame rather than fading the person in", () => {
    const rec = recorder();
    const c = MaskCompositor.create(rec.factory, WIDTH, HEIGHT)!;
    c.compose(frame(WIDTH, HEIGHT), all(SOLID));
    expect(rec.masks[0][0]).toBe(255);
  });

  it("moves toward the new coverage without jumping to it", () => {
    const rec = recorder();
    const c = MaskCompositor.create(rec.factory, WIDTH, HEIGHT)!;
    // The camera changes between the two frames -- somebody really left -- so
    // the blend runs at its moving rate, and still does not snap.
    rec.camera = () => 40;
    c.prepareSegmentInput(frame(WIDTH, HEIGHT));
    c.compose(frame(WIDTH, HEIGHT), all(SOLID));
    rec.camera = () => 200;
    c.prepareSegmentInput(frame(WIDTH, HEIGHT));
    c.compose(frame(WIDTH, HEIGHT), all(0));

    // The whole point of the blend: a pixel the model reversed on does not snap.
    expect(rec.masks[1][0]).toBeGreaterThan(0);
    expect(rec.masks[1][0]).toBeLessThan(255);
  });

  /**
   * And with the camera STILL, the model changing its mind about the whole
   * frame is treated as what it is: the model, not the person. The mask holds.
   * This is the rule the flutter fix rests on; see `cameraMotion`.
   */
  it("holds the mask where the camera itself has not changed", () => {
    const rec = recorder();
    const c = MaskCompositor.create(rec.factory, WIDTH, HEIGHT)!;
    c.prepareSegmentInput(frame(WIDTH, HEIGHT));
    c.compose(frame(WIDTH, HEIGHT), all(SOLID));
    c.prepareSegmentInput(frame(WIDTH, HEIGHT));
    c.compose(frame(WIDTH, HEIGHT), all(0));

    expect(rec.masks[1][0]).toBe(255);
  });

  it("reads motion off the mask when the camera cannot be read", () => {
    const rec = recorder();
    const c = MaskCompositor.create(rec.factory, WIDTH, HEIGHT)!;
    // No prepareSegmentInput, so no camera was read: the fallback blends by the
    // mask's own motion, as before, and a whole-frame reversal moves.
    c.compose(frame(WIDTH, HEIGHT), all(SOLID));
    c.compose(frame(WIDTH, HEIGHT), all(0));
    expect(rec.masks[1][0]).toBeLessThan(255);
  });

  it("forgets it on reset, so a resumed effect starts from the live mask", () => {
    const rec = recorder();
    const c = MaskCompositor.create(rec.factory, WIDTH, HEIGHT)!;
    c.compose(frame(WIDTH, HEIGHT), all(SOLID));
    c.reset();
    c.compose(frame(WIDTH, HEIGHT), all(0));

    expect(rec.masks[1][0]).toBe(0);
  });

  it("forgets it when the camera changes shape", () => {
    const rec = recorder();
    const c = MaskCompositor.create(rec.factory, WIDTH, HEIGHT)!;
    c.compose(frame(WIDTH, HEIGHT), all(SOLID));

    // A device switch. Every grid-sized buffer is re-fitted, and a history
    // measured against the old grid would blend only its first cells.
    c.prepareSegmentInput(frame(96, 72));
    expect(c.grid).toEqual({ width: 96, height: 72, scale: 1 });
    expect(rec.sizes).toBeDefined();

    c.compose(frame(96, 72), confidenceAt(96, 72, () => 0));
    expect(rec.masks[1]).toHaveLength(96 * 72);
    expect(rec.masks[1][0]).toBe(0);
  });
});

/**
 * A decode is slow enough that the choice behind it can be stale by the time it
 * lands: somebody uploads a picture and switches to blur while it is still
 * decoding. Whatever arrives then is a bitmap holding decoded pixels that
 * nothing will ever draw, and the sender -- a worker postMessage, in the route
 * being built -- has no reference left to close it with. So the contract is
 * unconditional: hand this a bitmap and it owns it, including when it cannot use
 * it.
 */
describe("the bitmaps handed to it", () => {
  const bitmap = () => {
    const close = jest.fn();
    return { image: { width: 8, height: 8, close } as unknown as ImageBitmap, close };
  };

  it("closes one it cannot use", () => {
    const rec = recorder();
    const c = MaskCompositor.create(rec.factory, 64, 48)!;
    const late = bitmap();
    c.setEffect({ kind: "blur", strength: "heavy" }, late.image);
    expect(late.close).toHaveBeenCalledTimes(1);
  });

  it("keeps one it can", () => {
    const rec = recorder();
    const c = MaskCompositor.create(rec.factory, 64, 48)!;
    const kept = bitmap();
    c.setEffect({ kind: "custom", id: "u1" }, kept.image);
    expect(kept.close).not.toHaveBeenCalled();

    // And draws it, rather than falling through to the camera.
    c.compose(frame(64, 48), confidenceAt(64, 48, () => SOLID));
    const background = rec.calls.find((call) => call.surface === "output" && call.op === "drawImage");
    expect(background?.args[0]).not.toBe("camera");
  });

  it("closes the one it was keeping when the effect moves off custom", () => {
    const rec = recorder();
    const c = MaskCompositor.create(rec.factory, 64, 48)!;
    const kept = bitmap();
    c.setEffect({ kind: "custom", id: "u1" }, kept.image);
    c.setEffect({ kind: "blur", strength: "heavy" });
    expect(kept.close).toHaveBeenCalledTimes(1);
  });

  it("closes the one it was keeping when a replacement arrives", () => {
    const rec = recorder();
    const c = MaskCompositor.create(rec.factory, 64, 48)!;
    const first = bitmap();
    const second = bitmap();
    c.setEffect({ kind: "custom", id: "u1" }, first.image);
    c.setEffect({ kind: "custom", id: "u2" }, second.image);
    expect(first.close).toHaveBeenCalledTimes(1);
    expect(second.close).not.toHaveBeenCalled();
  });

  it("closes it on destroy", () => {
    const rec = recorder();
    const c = MaskCompositor.create(rec.factory, 64, 48)!;
    const kept = bitmap();
    c.setEffect({ kind: "custom", id: "u1" }, kept.image);
    c.destroy();
    expect(kept.close).toHaveBeenCalledTimes(1);
  });

  /**
   * A bitmap transferred over `postMessage` is detached at the sender, and
   * `close()` on a detached one can throw. A throw here would abandon the rest
   * of an effect change half-applied.
   */
  it("survives a bitmap that throws on close", () => {
    const rec = recorder();
    const c = MaskCompositor.create(rec.factory, 64, 48)!;
    const detached = { width: 8, height: 8, close: () => { throw new Error("detached"); } } as unknown as ImageBitmap;
    expect(() => c.setEffect({ kind: "blur", strength: "heavy" }, detached)).not.toThrow();

    c.setEffect({ kind: "custom", id: "u1" }, detached);
    expect(() => c.setEffect({ kind: "blur", strength: "heavy" })).not.toThrow();
    expect(() => c.destroy()).not.toThrow();
  });
});

describe("what is painted behind the person", () => {
  it("blurs the room on a smaller surface and scales it up", () => {
    const rec = recorder();
    const c = MaskCompositor.create(rec.factory, 1280, 720)!;
    const grid = c.grid;
    c.setEffect({ kind: "blur", strength: "heavy" });
    c.compose(frame(1280, 720), confidenceAt(grid.width, grid.height, () => SOLID));

    const backdrop = rec.calls.filter((call) => call.surface === "backdrop");
    expect(backdrop.some((call) => call.op === "filter" && String(call.args[0]).startsWith("blur("))).toBe(true);
    // Overdrawn past its own edges, because a blur samples outside its source and
    // would otherwise leave a pale border around the whole frame.
    const draw = backdrop.find((call) => call.op === "drawImage");
    expect(Number(draw?.args[1])).toBeLessThan(0);
    expect(Number(draw?.args[2])).toBeLessThan(0);
  });

  /**
   * The duplicate. A blur of the whole frame smears the person outward by its
   * radius, so the "room" for that width outside the silhouette was a soft copy
   * of their own head and shoulders. The room is now blurred with the person cut
   * out of it, by the same mask that keeps them on top.
   */
  it("blurs the room with the person cut out of it", () => {
    const rec = recorder();
    const c = MaskCompositor.create(rec.factory, 1280, 720)!;
    const grid = c.grid;
    c.setEffect({ kind: "blur", strength: "heavy" });
    c.compose(frame(1280, 720), confidenceAt(grid.width, grid.height, () => SOLID));

    // The veil: the camera, then the person taken out of it -- with the mask as
    // it is and with the mask spread a little, so the hair edge goes too.
    const veil = rec.calls.filter((call) => call.surface === "veil");
    const camera = veil.findIndex((call) => call.op === "drawImage" && call.args[0] === "camera");
    const cut = veil.findIndex((call) => call.op === "composite" && call.args[0] === "destination-out");
    const masks = veil.filter((call) => call.op === "drawImage" && call.args[0] === "feathered");
    expect(camera).toBeGreaterThanOrEqual(0);
    expect(cut).toBeGreaterThan(camera);
    expect(masks).toHaveLength(2);
    expect(veil.some((call) => call.op === "filter" && String(call.args[0]).startsWith("blur("))).toBe(true);

    // Its blur, then drawn onto itself to bring the alpha back up.
    const blurred = rec.calls.filter((call) => call.surface === "veilBlur");
    const draws = blurred.filter((call) => call.op === "drawImage").map((call) => call.args[0]);
    expect(draws[0]).toBe("veil");
    expect(draws.slice(1)).toEqual(["veilBlur", "veilBlur", "veilBlur"]);

    // And over the floor: the backdrop draws the whole frame blurred, then the
    // person-free room on top.
    const backdrop = rec.calls.filter((call) => call.surface === "backdrop" && call.op === "drawImage");
    expect(backdrop.map((call) => call.args[0])).toEqual(["camera", "veilBlur"]);
  });

  /**
   * Which means the mask has to exist before the background is painted. It used
   * to be the other way round, and a test that only read the output's draw order
   * would not notice the cut being made with last frame's mask.
   */
  it("cuts the person out with this frame's mask, not last frame's", () => {
    const rec = recorder();
    const c = MaskCompositor.create(rec.factory, 64, 48)!;
    c.setEffect({ kind: "blur", strength: "heavy" });
    c.compose(frame(64, 48), confidenceAt(64, 48, () => SOLID));

    const maskReady = rec.calls.findIndex((call) => call.surface === "feathered" && call.op === "drawImage");
    const cut = rec.calls.findIndex((call) => call.surface === "veil" && call.op === "drawImage" && call.args[0] === "feathered");
    expect(maskReady).toBeGreaterThanOrEqual(0);
    expect(cut).toBeGreaterThan(maskReady);
  });

  it("does not build a veil for a template, which has no room in it", () => {
    const rec = recorder();
    const c = MaskCompositor.create(rec.factory, 64, 48)!;
    c.setEffect({ kind: "template", id: "neural" });
    c.compose(frame(64, 48), confidenceAt(64, 48, () => SOLID));
    expect(rec.ops("veil")).toEqual([]);
  });

  /**
   * An effect whose artwork has not arrived, or has gone. Never a blank rectangle
   * where a person was — and no longer the sharp room either, which was what this
   * test used to pin. The uploaded image may be seconds away or may have failed
   * for good, and in both cases the person is still composited over something
   * that is not a readable picture of their room.
   */
  it("veils the room when a custom image has not arrived", () => {
    const rec = recorder();
    const c = MaskCompositor.create(rec.factory, 64, 48)!;
    c.setEffect({ kind: "custom", id: "u1" }, null);
    c.compose(frame(64, 48), confidenceAt(64, 48, () => SOLID));

    const background = rec.calls.find((call) => call.surface === "output" && call.op === "drawImage");
    expect(background?.args[0]).toBe("backdrop");
    const backdrop = rec.calls.filter((call) => call.surface === "backdrop");
    expect(backdrop.some((call) => call.op === "filter" && String(call.args[0]).startsWith("blur("))).toBe(true);
  });

  it("paints a template once per frame size", () => {
    const rec = recorder();
    const c = MaskCompositor.create(rec.factory, 64, 48)!;
    c.setEffect({ kind: "template", id: "neural" });
    const mask = confidenceAt(64, 48, () => SOLID);
    c.compose(frame(64, 48), mask);
    const afterFirst = rec.calls.filter((call) => call.surface === "extra8" && call.op === "fillRect").length;
    c.compose(frame(64, 48), mask);
    const afterSecond = rec.calls.filter((call) => call.surface === "extra8" && call.op === "fillRect").length;

    expect(afterFirst).toBeGreaterThan(0);
    expect(afterSecond).toBe(afterFirst);
  });
});

/**
 * The two medians, through the real chain.
 *
 * mask-structure.test.ts proves each one; this proves the compositor runs them in
 * the order that makes them work, and that what reaches the mask is firm.
 */
describe("a mask with no spots in it", () => {
  const WIDTH = 64;
  const HEIGHT = 48;

  /** A solid person with single-cell pinholes in them, and specks of room about. */
  const spotty = () => confidenceAt(WIDTH, HEIGHT, (x, y) => {
    const inside = x >= 20 && x <= 44 && y >= 10 && y <= 38;
    // Pinholes on a lattice inside the person, one cell each.
    if (inside && x % 6 === 2 && y % 6 === 2) return 0;
    if (inside) return SOLID;
    // Specks of room the model half-believes, one cell each.
    if (!inside && x % 7 === 3 && y % 7 === 3) return SOLID;
    return 0;
  });

  it("hands over a person with no holes and a room with no specks", () => {
    const rec = recorder();
    const c = MaskCompositor.create(rec.factory, WIDTH, HEIGHT)!;
    expect(c.grid).toEqual({ width: WIDTH, height: HEIGHT, scale: 1 });
    c.setEffect({ kind: "blur", strength: "heavy" });
    c.compose(frame(WIDTH, HEIGHT), spotty());

    const mask = rec.masks[0];
    const at = (x: number, y: number) => mask[y * WIDTH + x];
    // A pinhole at (26,16) and a speck at (3,3) and (10,10), by the lattices above.
    expect(at(26, 16)).toBe(255);
    expect(at(3, 3)).toBe(0);
    expect(at(10, 10)).toBe(0);
    // And the person and the room are still where they were.
    expect(at(32, 24)).toBe(255);
    expect(at(60, 44)).toBe(0);
  });

  /**
   * The flicker half, and it has to be a PATCH rather than a cell.
   *
   * The first version of this test dropped a single cell for one frame and passed
   * with the temporal filtering deleted — because the spatial median removes a
   * lone cell on its own, so the test proved the despeckle twice and nothing
   * else. A twelve-cell square is far too big for a neighbour median to argue
   * with. It used to be the three-frame median that saved it; that is gone for
   * the frame of latency it cost, and what saves it now is the hole fill's hold:
   * an enclosed patch that was covered a frame ago is a dropout, and bridged.
   */
  it("does not pass on a patch that changed its mind for one frame", () => {
    const rec = recorder();
    const c = MaskCompositor.create(rec.factory, WIDTH, HEIGHT)!;
    c.setEffect({ kind: "blur", strength: "heavy" });
    const solid = confidenceAt(WIDTH, HEIGHT, () => SOLID);
    const blink = confidenceAt(WIDTH, HEIGHT, (x, y) =>
      x >= 24 && x < 36 && y >= 14 && y < 26 ? 0 : SOLID);

    c.compose(frame(WIDTH, HEIGHT), solid);
    c.compose(frame(WIDTH, HEIGHT), solid);
    c.compose(frame(WIDTH, HEIGHT), blink);
    c.compose(frame(WIDTH, HEIGHT), solid);

    // Every frame handed over keeps the middle of that patch covered, including
    // the one the model dropped it on.
    for (const mask of rec.masks) expect(mask[20 * WIDTH + 30]).toBe(255);
  });

  /**
   * And the other side of it: a change that LASTS must still get through, or the
   * mask is firm in the wrong way — a person who moves and leaves a shadow.
   */
  it("still follows a change that lasts", () => {
    const rec = recorder();
    const c = MaskCompositor.create(rec.factory, WIDTH, HEIGHT)!;
    c.setEffect({ kind: "blur", strength: "heavy" });
    const solid = confidenceAt(WIDTH, HEIGHT, () => SOLID);
    // They leave: a whole corner of the frame stops being them, and stays that way.
    const gone = confidenceAt(WIDTH, HEIGHT, (x) => (x > 40 ? 0 : SOLID));
    // A patch, not a cell, for the reason above.

    c.compose(frame(WIDTH, HEIGHT), solid);
    c.compose(frame(WIDTH, HEIGHT), solid);
    for (let i = 0; i < 6; i++) c.compose(frame(WIDTH, HEIGHT), gone);

    const last = rec.masks[rec.masks.length - 1];
    expect(last[24 * WIDTH + 50]).toBeLessThan(40);
    // And where they still are, they are still solid.
    expect(last[24 * WIDTH + 20]).toBe(255);
  });

  /**
   * A patch too wide for the hole fill's cap, gone for THREE frames. The cap
   * refuses the patch on size; only the hold, reading that the patch was
   * covered a frame ago, keeps it on screen.
   *
   * A 20x20 patch against this grid's cap of 2 cells, and three frames rather
   * than one, so that the despeckle cannot be what passes it.
   */
  it("bridges a patch too wide for the hole cap that drops out for a few frames", () => {
    const rec = recorder();
    const c = MaskCompositor.create(rec.factory, WIDTH, HEIGHT)!;
    c.setEffect({ kind: "blur", strength: "heavy" });
    const solid = confidenceAt(WIDTH, HEIGHT, () => SOLID);
    const dropped = confidenceAt(WIDTH, HEIGHT, (x, y) =>
      x >= 20 && x < 40 && y >= 12 && y < 32 ? 0.1 : SOLID);

    c.compose(frame(WIDTH, HEIGHT), solid);
    c.compose(frame(WIDTH, HEIGHT), solid);
    for (let i = 0; i < 3; i++) c.compose(frame(WIDTH, HEIGHT), dropped);
    c.compose(frame(WIDTH, HEIGHT), solid);

    for (const mask of rec.masks) expect(mask[22 * WIDTH + 30]).toBe(255);
  });

  /**
   * And its bound. The same patch, gone for good -- an arm lifting off a torso
   * opens exactly this shape -- must show through within a handful of frames,
   * or the hold is a reveal that renews itself.
   */
  it("still lets an enclosed change that lasts through, after the hold", () => {
    const rec = recorder();
    const c = MaskCompositor.create(rec.factory, WIDTH, HEIGHT)!;
    c.setEffect({ kind: "blur", strength: "heavy" });
    const solid = confidenceAt(WIDTH, HEIGHT, () => SOLID);
    const opened = confidenceAt(WIDTH, HEIGHT, (x, y) =>
      x >= 20 && x < 40 && y >= 12 && y < 32 ? 0 : SOLID);

    c.compose(frame(WIDTH, HEIGHT), solid);
    c.compose(frame(WIDTH, HEIGHT), solid);
    for (let i = 0; i < 10; i++) c.compose(frame(WIDTH, HEIGHT), opened);

    const last = rec.masks[rec.masks.length - 1];
    expect(last[22 * WIDTH + 30]).toBeLessThan(40);
    expect(last[22 * WIDTH + 5]).toBe(255);
  });

  /**
   * The flutter. A real segmenter's boundary trembles cell by cell on a still
   * person: here every third row's edge steps one cell right and back on
   * alternate frames while the rows between hold still. What reaches the screen
   * must not step with it -- the half-coverage crossing in a trembling row sits
   * in one column from frame to frame, exactly as it does in a steady row.
   */
  it("holds a trembling edge still", () => {
    const rec = recorder();
    const c = MaskCompositor.create(rec.factory, WIDTH, HEIGHT)!;
    c.setEffect({ kind: "blur", strength: "heavy" });
    const edgeAt = (f: number) => confidenceAt(WIDTH, HEIGHT, (x, y) => {
      const edge = y % 3 === 0 ? 30 + (f % 2) : 30;
      return x <= edge ? SOLID : 0;
    });
    const crossing = (mask: Uint8ClampedArray, y: number) => {
      for (let x = 0; x < WIDTH; x++) if (mask[y * WIDTH + x] < 128) return x;
      return WIDTH;
    };

    // The camera is still throughout: the tremble is the model's, not the person's.
    for (let f = 0; f < 12; f++) {
      c.prepareSegmentInput(frame(WIDTH, HEIGHT));
      c.compose(frame(WIDTH, HEIGHT), edgeAt(f));
    }

    // After the opening frames settle, no flip in a trembling row or a steady one.
    const trembling = rec.masks.slice(4).map((m) => crossing(m, 24));
    const steady = rec.masks.slice(4).map((m) => crossing(m, 25));
    expect(new Set(trembling).size).toBe(1);
    expect(new Set(steady).size).toBe(1);
    // And the edge is where the person is, give or take the trembling cell.
    expect(trembling[0]).toBeGreaterThanOrEqual(30);
    expect(trembling[0]).toBeLessThanOrEqual(32);
  });

  /**
   * And the other half of frictionless: a real move is followed at once. The
   * whole edge steps eight cells and stays; the mask is there within three
   * frames rather than trailing a shadow of where the person was.
   */
  it("follows a move of the whole edge within three frames", () => {
    const rec = recorder();
    const c = MaskCompositor.create(rec.factory, WIDTH, HEIGHT)!;
    c.setEffect({ kind: "blur", strength: "heavy" });
    const edgeAt = (edge: number) => confidenceAt(WIDTH, HEIGHT, (x) => (x <= edge ? SOLID : 0));
    const crossing = (mask: Uint8ClampedArray, y: number) => {
      for (let x = 0; x < WIDTH; x++) if (mask[y * WIDTH + x] < 128) return x;
      return WIDTH;
    };

    // The camera moves with the edge: a textured person against a flat wall,
    // which is what tells the blend this is the person and not the model.
    const cameraAt = (edge: number) => (x: number, y: number) =>
      x <= edge ? 60 + 60 * ((x + y) % 2) : 200;
    for (let f = 0; f < 3; f++) {
      rec.camera = cameraAt(30);
      c.prepareSegmentInput(frame(WIDTH, HEIGHT));
      c.compose(frame(WIDTH, HEIGHT), edgeAt(30));
    }
    for (let f = 0; f < 3; f++) {
      rec.camera = cameraAt(38);
      c.prepareSegmentInput(frame(WIDTH, HEIGHT));
      c.compose(frame(WIDTH, HEIGHT), edgeAt(38));
    }

    expect(crossing(rec.masks[2], 24)).toBeGreaterThanOrEqual(30);
    expect(crossing(rec.masks[2], 24)).toBeLessThanOrEqual(32);
    expect(crossing(rec.masks[5], 24)).toBeGreaterThanOrEqual(38);
    expect(crossing(rec.masks[5], 24)).toBeLessThanOrEqual(40);
  });

  /**
   * Turning the effect off and on again starts clean. Holding two frames from
   * before the pause would make somebody's own face arrive late.
   */
  it("forgets the window when the effect pauses", () => {
    const rec = recorder();
    const c = MaskCompositor.create(rec.factory, WIDTH, HEIGHT)!;
    c.setEffect({ kind: "blur", strength: "heavy" });
    const solid = confidenceAt(WIDTH, HEIGHT, () => SOLID);
    c.compose(frame(WIDTH, HEIGHT), solid);
    c.compose(frame(WIDTH, HEIGHT), solid);
    c.reset();

    const empty = confidenceAt(WIDTH, HEIGHT, () => 0);
    c.compose(frame(WIDTH, HEIGHT), empty);
    // Straight through on the first frame back, with no memory of being covered.
    const mask = rec.masks[rec.masks.length - 1];
    expect(mask[24 * WIDTH + 32]).toBe(0);
  });
});

describe("recompose: a frame drawn over the last mask", () => {
  const draw = (rec: Recorder, since: number) => rec.calls.slice(since);

  function composed() {
    const rec = recorder();
    const c = MaskCompositor.create(rec.factory, 64, 48)!;
    c.setEffect({ kind: "template", id: "neural" });
    c.compose(frame(64, 48), confidenceAt(c.grid.width, c.grid.height, () => SOLID));
    return { rec, c };
  }

  it("has nothing to draw over before the first segmented frame", () => {
    const rec = recorder();
    const c = MaskCompositor.create(rec.factory, 64, 48)!;
    const before = rec.calls.length;
    expect(c.recompose(frame(64, 48))).toBe(false);
    // And it drew nothing at all, so the caller's fallback starts from a clean surface.
    expect(draw(rec, before)).toEqual([]);
  });

  it("draws the new camera frame through the mask the last segmented frame left", () => {
    const { rec, c } = composed();
    const before = rec.calls.length;
    const next = { source: "camera-2" as unknown as CanvasImageSource, width: 64, height: 48 };
    expect(c.recompose(next)).toBe(true);
    const calls = draw(rec, before);
    // The NEW frame goes on the scratch surface, and the stored mask is what it is masked with.
    const scratch = calls.filter((call) => call.surface === "scratch");
    expect(scratch.some((call) => call.op === "drawImage" && call.args[0] === "camera-2")).toBe(true);
    expect(scratch.some((call) => call.op === "composite" && call.args[0] === "destination-in")).toBe(true);
    expect(scratch.some((call) => call.op === "drawImage" && call.args[0] === "feathered")).toBe(true);
    // And the person lands on the output, over the background.
    expect(calls.some((call) => call.surface === "output" && call.op === "drawImage" && call.args[0] === "scratch")).toBe(true);
  });

  it("does not run the segmentation chain again", () => {
    const { rec, c } = composed();
    const masksBefore = rec.masks.length;
    c.recompose(frame(64, 48));
    expect(rec.masks.length).toBe(masksBefore);
    // Nothing is written to the mask or the feathered surface: they are read only.
    expect(rec.ops("mask").filter((op) => op === "putImageData").length).toBe(masksBefore);
  });

  it("draws the same way a freshly segmented frame does", () => {
    const { rec, c } = composed();
    const start = rec.calls.length;
    c.recompose(frame(64, 48));
    const recomposed = draw(rec, start).map((call) => `${call.surface}:${call.op}`);
    // A second full compose, once the painted template is cached, as the first
    // one pays to build it and the recompose never does.
    const rec2 = recorder();
    const c2 = MaskCompositor.create(rec2.factory, 64, 48)!;
    c2.setEffect({ kind: "template", id: "neural" });
    const mask = confidenceAt(c2.grid.width, c2.grid.height, () => SOLID);
    c2.compose(frame(64, 48), mask);
    const before = rec2.calls.length;
    c2.compose(frame(64, 48), mask);
    const full = rec2.calls.slice(before).map((call) => `${call.surface}:${call.op}`);
    // The recomposed draw is the tail of the full one: same background, same masking.
    expect(full.join(",").endsWith(recomposed.join(","))).toBe(true);
    expect(recomposed.length).toBeGreaterThan(0);
  });

  it("has no mask to reuse after a reset, so the caller segments", () => {
    const { c } = composed();
    c.reset();
    expect(c.recompose(frame(64, 48))).toBe(false);
  });

  it("refuses a camera that changed shape, whose mask was measured at the old size", () => {
    const { c } = composed();
    expect(c.recompose(frame(96, 72))).toBe(false);
  });

  it("has no mask after the camera is followed to a new size either", () => {
    const { c } = composed();
    c.prepareSegmentInput(frame(96, 72));
    expect(c.recompose(frame(96, 72))).toBe(false);
  });

  it("works again once a frame has been segmented at the new size", () => {
    const { c } = composed();
    c.prepareSegmentInput(frame(96, 72));
    c.compose(frame(96, 72), confidenceAt(c.grid.width, c.grid.height, () => SOLID));
    expect(c.recompose(frame(96, 72))).toBe(true);
  });
});
