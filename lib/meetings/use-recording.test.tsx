// The recording lifecycle, around the seam where one recording ends and the
// next begins.
//
// Both defects these cover were the same mistake: state that outlived the
// recording it described. Neither is reachable without interleaving two
// recordings, which is why neither was noticed — so that interleaving is
// exactly what these tests do.

import { act, renderHook } from "@testing-library/react";

type Handlers = {
  onChunk: (blob: Blob, index: number, timing: { offsetMs: number; durationMs: number }) => void;
  onStopped: (reason: "stopped" | "error", error?: unknown) => void;
};

/** The live capture source, captured so a test can drive it. */
let composer: { handlers: Handlers; start: jest.Mock; stop: jest.Mock } | null = null;

/**
 * A stand-in for whatever is capturing.
 *
 * Built here rather than mocked out of the composer module, because the hook
 * no longer names a composer: it takes a source, and what these tests exercise
 * is everything that happens to the parts AFTER one hands them over.
 */
function fakeSource(handlers: Handlers) {
  const made = { handlers, start: jest.fn(), stop: jest.fn(), mimeType: "video/webm" };
  composer = made;
  return made;
}

import { useRecording } from "@/lib/meetings/use-recording";

interface Update { table: string; id: string; patch: Record<string, unknown> }

/** A Supabase stand-in that records what was written and can be made to fail. */
function fakeClient(opts: { startedAt?: string; userId?: string | null; sessionThrows?: boolean } = {}) {
  const updates: Update[] = [];
  const inserts: Array<Record<string, unknown>> = [];
  /** How many of the row-closing updates answer with an error, the way supabase-js does. */
  let closeErrors = 0;
  let nextId = 0;
  let insertFails = false;
  /** Resolvers for uploads held open, so a test can decide when a part lands. */
  const held: Array<() => void> = [];
  let holdUploads = false;
  /** Uploads refused outright — a 4xx, which upload-retry gives up on. */
  let refuseUploads = false;

  /** Uploads that fail with a 5xx, which upload-retry asks again about. */
  let stumbleUploads = false;

  const client = {
    auth: {
      getSession: async () => {
        if (opts.sessionThrows) throw new Error("no session");
        return { data: { session: opts.userId === null ? null : { user: { id: opts.userId ?? "u-host" } } } };
      },
    },
    from(table: string) {
      return {
        insert(row: Record<string, unknown>) {
          inserts.push(row);
          return {
            select() {
              return {
                single: async () =>
                  insertFails
                    ? { data: null, error: new Error("insert refused") }
                    : { data: { id: `r${++nextId}`, started_at: opts.startedAt }, error: null },
              };
            },
          };
        },
        update(patch: Record<string, unknown>) {
          return {
            eq: async (_col: string, id: string) => {
              updates.push({ table, id, patch });
              if ("status" in patch && closeErrors > 0) {
                closeErrors -= 1;
                return { error: { message: "connection reset" } };
              }
              return { error: null };
            },
          };
        },
        upsert: async () => ({ error: null }),
      };
    },
    storage: {
      from() {
        return {
          upload: async () => {
            if (holdUploads) await new Promise<void>((resolve) => held.push(resolve));
            if (refuseUploads) return { error: Object.assign(new Error("refused"), { status: 403 }) };
            if (stumbleUploads) return { error: Object.assign(new Error("stumbled"), { status: 503 }) };
            return { error: null };
          },
        };
      },
    },
  };

  return {
    client,
    updates,
    inserts,
    failCloses: (n: number) => { closeErrors = n; },
    failNextInsert: () => { insertFails = true; },
    holdUploads: () => { holdUploads = true; },
    refuseUploads: () => { refuseUploads = true; },
    stumbleUploads: () => { stumbleUploads = true; },
    releaseUploads: () => { holdUploads = false; held.splice(0).forEach((r) => r()); },
  };
}

function setup(sb: ReturnType<typeof fakeClient>) {
  return renderHook(() =>
    useRecording({
      supabase: sb.client as unknown as Parameters<typeof useRecording>[0]["supabase"],
      meetingId: "m1",
      hostName: "Host",
      createSource: (handlers) => fakeSource(handlers as Handlers),
      announce: () => {},
    }),
  );
}

const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });

beforeEach(() => {
  composer = null;
  // The failed-start test provokes a real error path on purpose; its console
  // line is the code working, not the test complaining.
  jest.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => { jest.restoreAllMocks(); });

describe("a start that fails after a recording has already been made", () => {
  // The defect: the recording id was a ref that outlived the recording, so a
  // start failing before it could create its own row called finalize("failed")
  // on the PREVIOUS, finished recording — rewriting a good file to a failure,
  // with an ended_at of now and a duration counted from hours earlier.
  it("leaves the finished recording alone", async () => {
    const sb = fakeClient();
    const { result } = setup(sb);

    await act(async () => { await result.current.start(); });
    act(() => { composer!.handlers.onStopped("stopped"); });
    await flush();

    expect(sb.updates.filter((u) => u.id === "r1" && u.patch.status === "complete")).toHaveLength(1);

    sb.failNextInsert();
    await act(async () => { await result.current.start(); });
    await flush();

    expect(sb.updates.filter((u) => u.patch.status === "failed")).toHaveLength(0);
    expect(sb.updates.filter((u) => u.id === "r1").at(-1)?.patch.status).toBe("complete");
  });
});

describe("recording again while the previous one is still closing", () => {
  // The defect: the counters were refs that `start` zeroed, and finalize read
  // them AFTER awaiting the upload queue — so a second recording begun during
  // that wait blanked the first one's byte and part counts.
  it("closes the first recording with its own counts, not the second's", async () => {
    const sb = fakeClient();
    const { result } = setup(sb);

    await act(async () => { await result.current.start(); });

    // One part that lands immediately, then one held open — so the counters
    // have real values before the second recording starts, which is the only
    // ordering that tells the two implementations apart.
    act(() => { composer!.handlers.onChunk(new Blob(["a".repeat(100)]), 0, { offsetMs: 0, durationMs: 5000 }); });
    await flush();

    sb.holdUploads();
    act(() => { composer!.handlers.onChunk(new Blob(["b".repeat(200)]), 1, { offsetMs: 5000, durationMs: 5000 }); });
    await flush();

    // Stop: finalize is now waiting on that held part.
    act(() => { composer!.handlers.onStopped("stopped"); });
    await flush();
    // Not closed yet — the only write so far is the mime type correction.
    expect(sb.updates.filter((u) => u.id === "r1" && u.patch.status)).toHaveLength(0);

    // The host records again while the first is still closing.
    sb.releaseUploads();
    await act(async () => { await result.current.start(); });
    await flush();

    const closed = sb.updates.find((u) => u.id === "r1" && u.patch.status === "complete");
    expect(closed?.patch.chunk_count).toBe(2);
    expect(closed?.patch.size_bytes).toBe(300);
  });
});

describe("how long the recording says it is", () => {
  // The defect: duration_seconds came from the wall clock since Record was
  // pressed, while the sweep and the player's scrubber both read it off the
  // parts. They agree only when nothing was lost — and this path counts what
  // was lost, so it always knew better.
  it("measures the parts, not the clock", async () => {
    const sb = fakeClient();
    const { result } = setup(sb);

    await act(async () => { await result.current.start(); });
    act(() => { composer!.handlers.onChunk(new Blob(["a"]), 0, { offsetMs: 0, durationMs: 5000 }); });
    await flush();
    act(() => { composer!.handlers.onChunk(new Blob(["b"]), 1, { offsetMs: 5000, durationMs: 5000 }); });
    await flush();

    act(() => { composer!.handlers.onStopped("stopped"); });
    await flush();

    // Ten seconds of parts. The wall clock in a test is zero, which is exactly
    // what the previous implementation would have written.
    const closed = sb.updates.find((u) => u.id === "r1" && u.patch.status === "complete");
    expect(closed?.patch.duration_seconds).toBe(10);
  });

  // The case the two measurements actually differ on in production: a part
  // that could not be stored after every retry is five seconds of meeting that
  // is not in the file, and the clock counts it anyway.
  it("does not count a part that never made it", async () => {
    const sb = fakeClient();
    const { result } = setup(sb);

    await act(async () => { await result.current.start(); });
    act(() => { composer!.handlers.onChunk(new Blob(["a"]), 0, { offsetMs: 0, durationMs: 5000 }); });
    await flush();

    sb.refuseUploads();
    act(() => { composer!.handlers.onChunk(new Blob(["b"]), 1, { offsetMs: 5000, durationMs: 5000 }); });
    await flush();

    act(() => { composer!.handlers.onStopped("stopped"); });
    await flush();

    const closed = sb.updates.find((u) => u.id === "r1" && u.patch.status === "complete");
    expect(closed?.patch.duration_seconds).toBe(5);
    expect(closed?.patch.chunk_count).toBe(1);
  });

  it("is zero for a recording that stored nothing", async () => {
    const sb = fakeClient();
    const { result } = setup(sb);

    await act(async () => { await result.current.start(); });
    act(() => { composer!.handlers.onStopped("stopped"); });
    await flush();

    const closed = sb.updates.find((u) => u.id === "r1" && u.patch.status === "complete");
    expect(closed?.patch.duration_seconds).toBe(0);
  });
});

describe("a part abandoned mid-retry", () => {
  // The defect: a part waiting out a retry delay when the next recording
  // started was returned from without being counted. It is exactly as lost as
  // one that exhausted its retries — but `dropped` stayed 0, so the recording
  // closed with no notice and the host was never told time was missing.
  it("is counted, so the notice says what was lost", async () => {
    jest.spyOn(console, "warn").mockImplementation(() => {});
    const sb = fakeClient();
    const { result } = setup(sb);

    await act(async () => { await result.current.start(); });

    // A part whose upload stumbles (5xx): retried, so it enters the delay.
    sb.stumbleUploads();
    act(() => { composer!.handlers.onChunk(new Blob(["a"]), 0, { offsetMs: 0, durationMs: 5000 }); });
    await flush();

    // Stop, and record again while that part is still waiting to retry.
    act(() => { composer!.handlers.onStopped("stopped"); });
    await flush();
    await act(async () => { await result.current.start(); });

    // The retry delay elapses; the part finds a newer recording and is
    // abandoned. Real time, because the delay is a real setTimeout.
    await act(async () => { await new Promise((r) => setTimeout(r, 700)); });

    const closed = sb.updates.find((u) => u.id === "r1" && u.patch.status === "complete");
    expect(closed?.patch.chunk_count).toBe(0);
    expect(result.current.notice).toMatch(/missing/);
  });
});

describe("a recording that errors", () => {
  // MediaRecorder fires onstop AFTER onerror. A source that hands up "error"
  // without marking itself stopped therefore hands up "stopped" a moment
  // later, and the hook finalizes the same recording twice — failed, then
  // complete. The second one is the one that sticks, so a recording that broke
  // is filed as good and the error banner is replaced by a clean idle state.
  it("is finalized once, as failed, even if a stop follows the error", async () => {
    const sb = fakeClient();
    const view = setup(sb);
    await act(async () => { await view.result.current.start(); });

    act(() => { composer!.handlers.onStopped("error", new Error("encoder died")); });
    // Exactly what a real MediaRecorder does next.
    act(() => { composer!.handlers.onStopped("stopped"); });
    await flush();
    await flush();

    const closes = sb.updates.filter((u) => u.table === "live_meeting_recordings" && "status" in u.patch);
    expect(closes).toHaveLength(1);
    expect(closes[0].patch.status).toBe("failed");
    expect(view.result.current.state).toBe("failed");
    expect(view.result.current.error).toBeTruthy();
  });
});

describe("when the recording ended", () => {
  // The defect: ended_at was this machine's wall clock, written beside a
  // started_at the database stamped. A host clock 49 seconds fast put the end
  // 49 seconds after the last audio there was, and after the report written
  // when the call ended.
  it("is the server's start plus how long it ran, whatever this clock says", async () => {
    const serverStart = Date.parse("2026-09-28T16:30:05.000Z");
    const sb = fakeClient({ startedAt: new Date(serverStart).toISOString() });
    // This machine believes it is a different day entirely; only differences
    // between its own readings may be used.
    const clock = jest.spyOn(Date, "now").mockReturnValue(5_000_000_000_000);
    const { result } = setup(sb);

    await act(async () => { await result.current.start(); });
    clock.mockReturnValue(5_000_000_000_000 + 68_000);
    act(() => { composer!.handlers.onStopped("stopped"); });
    await flush();
    clock.mockRestore();

    const closed = sb.updates.find((u) => u.id === "r1" && u.patch.status === "complete");
    expect(closed?.patch.ended_at).toBe(new Date(serverStart + 68_000).toISOString());
  });

  it("does not count the time the upload queue takes to drain", async () => {
    const serverStart = Date.parse("2026-09-28T16:30:05.000Z");
    const sb = fakeClient({ startedAt: new Date(serverStart).toISOString() });
    const clock = jest.spyOn(Date, "now").mockReturnValue(1_000_000);
    const { result } = setup(sb);

    await act(async () => { await result.current.start(); });
    sb.holdUploads();
    act(() => { composer!.handlers.onChunk(new Blob(["a"]), 0, { offsetMs: 0, durationMs: 5000 }); });
    await flush();

    clock.mockReturnValue(1_000_000 + 10_000);
    act(() => { composer!.handlers.onStopped("stopped"); });
    await flush();
    // The last part is still uploading when the host stops; it lands 30s later.
    clock.mockReturnValue(1_000_000 + 40_000);
    await act(async () => { sb.releaseUploads(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
    await flush();
    clock.mockRestore();

    const closed = sb.updates.find((u) => u.id === "r1" && u.patch.status === "complete");
    expect(closed?.patch.ended_at).toBe(new Date(serverStart + 10_000).toISOString());
  });

  it("falls back to this machine's clock when the row did not say when it started", async () => {
    const sb = fakeClient();
    const clock = jest.spyOn(Date, "now").mockReturnValue(Date.parse("2026-10-14T12:00:00.000Z"));
    const { result } = setup(sb);

    await act(async () => { await result.current.start(); });
    act(() => { composer!.handlers.onStopped("stopped"); });
    await flush();
    clock.mockRestore();

    const closed = sb.updates.find((u) => u.id === "r1" && u.patch.status === "complete");
    expect(closed?.patch.ended_at).toBe("2026-10-14T12:00:00.000Z");
  });
});

describe("a part that cannot be uploaded", () => {
  it("is kept on this device instead of lost, and the host is told it will upload later", async () => {
    const { memoryOutbox } = jest.requireActual("@/lib/meetings/recording-outbox") as typeof import("@/lib/meetings/recording-outbox");
    const outbox = memoryOutbox();
    const sb = fakeClient();
    sb.refuseUploads();
    const { result } = renderHook(() =>
      useRecording({
        supabase: sb.client as unknown as Parameters<typeof useRecording>[0]["supabase"],
        meetingId: "m1",
        hostName: "Host",
        createSource: (handlers) => fakeSource(handlers as Handlers),
        announce: () => {},
        outbox,
      }),
    );
    await act(async () => { await result.current.start(); });
    act(() => { composer!.handlers.onChunk(new Blob(["abc"]), 0, { offsetMs: 0, durationMs: 5000 }); });
    await flush();
    expect(result.current.uploads.saved).toBe(1);
    const kept = await outbox.all();
    expect(kept.map((p) => [p.recordingId, p.idx, p.offsetMs])).toEqual([["r1", 0, 0]]);

    act(() => { composer!.handlers.onStopped("stopped"); });
    await flush();
    expect(result.current.notice).toMatch(/saved on this device/);
    expect(result.current.notice).not.toMatch(/is missing/);
  });

  it("goes straight to the device while the browser is offline", async () => {
    const { memoryOutbox } = jest.requireActual("@/lib/meetings/recording-outbox") as typeof import("@/lib/meetings/recording-outbox");
    const outbox = memoryOutbox();
    const sb = fakeClient();
    const online = jest.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const { result } = renderHook(() =>
      useRecording({
        supabase: sb.client as unknown as Parameters<typeof useRecording>[0]["supabase"],
        meetingId: "m1",
        hostName: "Host",
        createSource: (handlers) => fakeSource(handlers as Handlers),
        announce: () => {},
        outbox,
      }),
    );
    await act(async () => { await result.current.start(); });
    act(() => { composer!.handlers.onChunk(new Blob(["abc"]), 0, { offsetMs: 0, durationMs: 5000 }); });
    await flush();
    online.mockRestore();
    expect((await outbox.all()).length).toBe(1);
    expect(result.current.uploads).toEqual({ pending: 0, saved: 1 });
  });
});

describe("what the row says about who recorded, and what it was recorded as", () => {
  it("records who pressed Record, not only the name they go by", async () => {
    const sb = fakeClient({ userId: "u-host" });
    const { result } = setup(sb);
    await act(async () => { await result.current.start(); });
    expect(sb.inserts[0]).toMatchObject({ started_by: "u-host", started_by_name: "Host" });
  });

  it("still starts when the session cannot be read, with the name alone", async () => {
    for (const opts of [{ sessionThrows: true }, { userId: null }]) {
      const sb = fakeClient(opts);
      const { result } = setup(sb);
      await act(async () => { await result.current.start(); });
      expect(sb.inserts[0].started_by).toBeNull();
      expect(sb.inserts[0].started_by_name).toBe("Host");
      expect(result.current.state).toBe("recording");
    }
  });

  it("writes the container again when the row is closed, so a failed early update cannot stick", async () => {
    const sb = fakeClient();
    const { result } = setup(sb);
    await act(async () => { await result.current.start(); });
    act(() => { composer!.handlers.onStopped("stopped"); });
    await flush();
    expect(sb.updates.find((u) => u.patch.status === "complete")!.patch.mime_type).toBe("video/webm");
  });

  it("closes the row on a second try when the first answers with an error", async () => {
    const sb = fakeClient();
    sb.failCloses(1);
    const { result } = setup(sb);
    await act(async () => { await result.current.start(); });
    act(() => { composer!.handlers.onStopped("stopped"); });
    await flush();
    await flush();
    expect(sb.updates.filter((u) => u.patch.status === "complete")).toHaveLength(2);
  });

  it("says so when it cannot close the row at all, rather than staying silent", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    const sb = fakeClient();
    sb.failCloses(2);
    const { result } = setup(sb);
    await act(async () => { await result.current.start(); });
    act(() => { composer!.handlers.onStopped("stopped"); });
    await flush();
    await flush();
    expect(warn).toHaveBeenCalledWith("[recording] could not close the recording row", "connection reset");
  });
});
