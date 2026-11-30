/**
 * Starting the segmenter before anyone has chosen a background.
 *
 * The first frame of an effect used to wait on twelve megabytes and a model
 * compile, with the member's room out of focus, face included, for all of it.
 * Opening the picker now begins that work. These pin that it is shared, that it
 * is let go again if nobody uses it, and that a failed attempt is not final.
 */
const created: Array<{ delegate: string; close: jest.Mock }> = [];
let failures = 0;

jest.mock("@mediapipe/tasks-vision", () => ({
  FilesetResolver: { forVisionTasks: async () => ({}) },
  ImageSegmenter: {
    createFromOptions: async (_fileset: unknown, options: { baseOptions: { delegate: string } }) => {
      if (failures > 0) { failures -= 1; throw new Error("no webgl"); }
      const close = jest.fn();
      created.push({ delegate: options.baseOptions.delegate, close });
      return { segmentForVideo: () => {}, close };
    },
  },
}));

async function load() {
  jest.resetModules();
  return (await import("./background-processor")).preloadSegmenter;
}

/** Let the chain of awaits inside the loader settle, without moving the clock. */
const settle = async () => { for (let i = 0; i < 30; i += 1) await Promise.resolve(); };

beforeEach(() => {
  created.length = 0;
  failures = 0;
  jest.useFakeTimers();
  jest.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

it("builds the segmenter once however many times it is asked", async () => {
  const preload = await load();
  preload();
  preload();
  preload();
  await settle();
  expect(created).toHaveLength(1);
});

it("lets it go again if nobody uses it, so a member who never turns the effect on does not hold it", async () => {
  const preload = await load();
  preload();
  await settle();
  expect(created[0].close).not.toHaveBeenCalled();
  // Kept for the preload's own window, then the page-wide idle grace on top.
  jest.advanceTimersByTime(120_000 - 1);
  await settle();
  expect(created[0].close).not.toHaveBeenCalled();
  jest.advanceTimersByTime(30_000 + 2);
  await settle();
  expect(created[0].close).toHaveBeenCalledTimes(1);
});

it("falls back to the CPU when the GPU refuses, as the effect itself would", async () => {
  failures = 1;
  const preload = await load();
  preload();
  await settle();
  expect(created.map((c) => c.delegate)).toEqual(["CPU"]);
});

it("is not final when the load fails: a later attempt tries again", async () => {
  failures = 2; // GPU and CPU both refuse
  const preload = await load();
  preload();
  await settle();
  expect(created).toHaveLength(0);
  // Released at once rather than held for two minutes over nothing.
  preload();
  await settle();
  expect(created).toHaveLength(1);
});
