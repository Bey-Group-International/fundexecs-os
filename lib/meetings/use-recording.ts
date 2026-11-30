// lib/meetings/use-recording.ts
// The recording lifecycle, as a hook.
//
// Kept out of MeetingRoom because that file is already four thousand lines and
// this is a self-contained machine: press Record, a row is created, a composer
// starts, parts upload as they are produced, and pressing Stop closes the row.
// The decisions it makes live in recording-policy and recording-layout; the
// drawing and encoding live in recording-composer; this is the wiring that
// carries bytes from one to the database.
//
// Uploads go straight from the browser to Storage. There is no API route in the
// write path at all, because there is nothing for one to decide: only the host
// records, the host is signed in, and the RLS on the bucket and both tables
// asks exactly the question that matters — does this person host this meeting.
// A route in the middle would be a body limit and a round trip with no opinion.

"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  CHUNK_MS,
  RECORDING_BUCKET,
  chunkPath,
  type RecordingState,
} from "@/lib/meetings/recording-policy";
import {
  classifyUploadError,
  droppedPartsNotice,
  uploadRetryDelay,
} from "@/lib/meetings/upload-retry";
import type { ComposerHandlers, PartTiming } from "@/lib/meetings/recording-composer";
import { idbOutbox, outboxKey, savedPartsNotice, type OutboxStore } from "@/lib/meetings/recording-outbox";
import type { Database } from "@/lib/supabase/database.types";

type Client = SupabaseClient<Database>;

/**
 * Anything that can encode a recording into parts.
 *
 * RecordingComposer is one — a canvas of the room plus a mix of its audio. The
 * one-way recorder is another, with no picture at all. They differ entirely in
 * what they capture and not at all in what happens to the parts afterwards,
 * which is what this interface is for: the retrying upload, the part rows, the
 * duration taken from the parts rather than the clock, and the notice telling
 * the host what was lost all live here, once, for both.
 *
 * Writing that twice is not hypothetical harm. The duration used to be
 * computed in two places that disagreed by exactly the parts that were
 * dropped, and a recording was listed a minute longer than the video anyone
 * could watch.
 */
export interface RecordingSource {
  /** The container this browser chose. Null until `start` succeeds. */
  readonly mimeType: string | null;
  /** Begin. Throws rather than degrading into a silent no-op. */
  start(): void;
  /** End. Safe to call more than once. */
  stop(): void;
}

export interface UseRecordingInput {
  supabase: Client;
  /**
   * Where a part that cannot be uploaded is kept until it can. Defaults to
   * this browser's IndexedDB; null keeps nothing (the old behaviour: the part
   * is counted as lost). See recording-outbox.ts.
   */
  outbox?: OutboxStore | null;
  /**
   * Keep `elapsed` counting. On by default; a caller that shows the time with
   * its own clock from `startedAt` turns it off, so a running recording does
   * not re-render that caller once a second for the length of the meeting.
   */
  tickElapsed?: boolean;
  meetingId: string | null;
  /** The host's display name, stored so a recording can say who made it. */
  hostName: string;
  /**
   * Build the thing that captures. Called once per recording.
   *
   * A factory rather than an instance because a source owns a camera, an
   * AudioContext and a MediaRecorder: one per recording, opened on start and
   * closed on stop, never reused across two.
   */
  createSource: (handlers: ComposerHandlers) => RecordingSource;
  /**
   * What the row should say it holds before the browser has chosen a container.
   *
   * The column is NOT NULL and the row has to exist before the first part
   * lands, so this is the honest placeholder for the kind of recording being
   * made; the real value is written back as soon as `start` returns.
   */
  fallbackMimeType?: string;
  /** Tell the rest of the room. Everyone sees the badge, not just the host. */
  announce: (recording: boolean) => void;
}

export interface UseRecordingResult {
  state: RecordingState;
  /** Set when a recording failed, for the one line the host is shown. */
  error: string | null;
  /**
   * Something the host should know about a recording that nonetheless worked.
   *
   * Kept apart from `error` because the two want opposite treatment: a failure
   * is an alert that stays until it is dealt with, and this is a note about a
   * file that plays. Rendering "the rest was saved" in a red alert bar with no
   * way to dismiss it would tell the host their recording is broken and then
   * leave the claim on screen for the rest of the meeting.
   */
  notice: string | null;
  /** Put the notice away. */
  dismissNotice: () => void;
  /** Seconds of meeting captured so far. Stays 0 when `tickElapsed` is off. */
  elapsed: number;
  /** When the running recording started (epoch ms), or null when none is. */
  startedAt: number | null;
  start: () => Promise<void>;
  stop: () => void;
  /**
   * Parts still on their way up, and parts kept on this device because they
   * could not get there. Shown so a host knows to keep the tab open, and
   * that nothing was lost when the connection was.
   */
  uploads: { pending: number; saved: number };
}

/**
 * One recording's own state, from the row being created to the row being closed.
 *
 * Mutable on purpose: the upload queue updates the counters from inside a
 * MediaRecorder event, where a React state round trip would stall the encoder.
 * What matters is that the mutation lands on the run it belongs to.
 */
interface RecordingRun {
  readonly id: string;
  /** When Record was pressed, on THIS machine's clock. Only ever subtracted from another reading of it. */
  readonly startedAt: number;
  /**
   * When the database stamped the row (epoch ms), or null if it did not say.
   *
   * The one clock every other timestamp on a recording is compared against,
   * and the one `ended_at` has to be written on. See `finalize`.
   */
  readonly serverStartedAt: number | null;
  /**
   * The container the browser actually chose, once it has. Written again when the
   * row is closed, because the update at the start is best effort and a failure
   * there left a Safari mp4 filed as the default webm for good.
   */
  mimeType: string | null;
  bytes: number;
  count: number;
  /**
   * Where the recording ENDS on its own clock — the furthest point any part
   * that actually landed reaches.
   *
   * This is the duration, and it is not the same number as the wall clock
   * since Record was pressed. A part that could not be stored after every
   * retry is five seconds of meeting that is not in the file, and this path
   * counts those (see `dropped`); wall clock counts them anyway. So a
   * recording that lost a minute of a board meeting used to be filed, listed
   * and exported as a minute longer than the video anyone could watch.
   *
   * Computed the same way the sweep and the player's scrubber compute it —
   * the furthest `offsetMs + durationMs` — so all three agree by construction
   * rather than by coincidence.
   */
  endMs: number;
  /**
   * Parts that could not be stored after every attempt. Counted rather than
   * logged: a recording that quietly lost a minute of a board meeting and
   * reported itself complete is worse than one that says so.
   */
  dropped: number;
  /** Parts that ran out of retries and were kept on this device instead. */
  saved: number;
  /** Parts produced and not yet stored or saved. */
  pending: number;
  /**
   * Whether this recording has already been closed out.
   *
   * The invariant "a recording is finalized exactly once" belongs here, with
   * the code that writes the row, rather than with each source being
   * well-behaved. MediaRecorder fires onstop after onerror, so a source that
   * reports the error and then lets the stop through would have this hook write
   * "failed" and then "complete" over it — and the second one is the one that
   * sticks, filing a broken recording as good.
   */
  closed: boolean;
  /**
   * Parts upload one at a time, in the order the encoder produced them.
   * Concurrent uploads would finish out of order, which does not corrupt the
   * file — each part knows its own index — but does mean a host who stops mid
   * upload can leave a gap with parts on either side of it. A queue makes the
   * stored recording a prefix of the real one, always.
   */
  queue: Promise<void>;
}

export function useRecording(input: UseRecordingInput): UseRecordingResult {
  const [state, setState] = useState<RecordingState>("idle");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const tickElapsed = input.tickElapsed ?? true;
  const [uploads, setUploads] = useState<{ pending: number; saved: number }>({ pending: 0, saved: 0 });
  // Resolved once: `undefined` means "this browser's IndexedDB".
  const outbox = useMemo<OutboxStore | null>(
    () => (input.outbox === undefined ? idbOutbox() : input.outbox),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  // Closing the tab while parts are still on their way up is how a recording
  // loses its end. The browser's own "leave site?" prompt is the only thing
  // that can stop that; it is asked for only while something is pending.
  useEffect(() => {
    if (uploads.pending <= 0) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [uploads.pending]);

  const sourceRef = useRef<RecordingSource | null>(null);
  const tickRef = useRef<ReturnType<typeof setInterval> | null>(null);

  /**
   * Everything that belongs to ONE recording, kept together and kept with it.
   *
   * This was six separate refs, and the separation was the bug — twice. Each
   * ref outlived the recording it described, and every path that read one
   * after the fact read whatever the NEXT recording had put there.
   *
   * The id survived a completed recording, so a later start that failed before
   * it could create its own row called finalize("failed") on the PREVIOUS,
   * finished recording: a good file rewritten to a failure, with an ended_at
   * of now and a duration counted from a start hours earlier. The counters
   * survived too, and `start` zeroed them — so stopping and immediately
   * recording again let the second recording blank the first one's byte count
   * and part count while its finalize was still awaiting the upload queue, and
   * blanked the dropped-part count with them, which silently threw away the
   * notice telling the host what the first recording had lost.
   *
   * Passing the run explicitly makes both impossible to write: a function that
   * needs a recording is handed the one it means, and "is this still the
   * current recording" is an identity check rather than a guess.
   */
  const runRef = useRef<RecordingRun | null>(null);

  const { supabase, meetingId, hostName, createSource, announce } = input;
  const fallbackMime = input.fallbackMimeType ?? "video/webm";

  /**
   * Store one part, retrying the failures that are worth retrying.
   *
   * Retrying is safe by construction and always was: the object goes to a path
   * derived from the part's own index with `upsert: true`, and the row upserts
   * on (recording_id, idx). Sending the same part twice is indistinguishable
   * from sending it once. The path paid for that property and then dropped any
   * part whose first attempt failed, which turns a thirty-second wifi stumble
   * in an hour-long meeting into six holes and a recording still filed as
   * complete.
   *
   * Still never fatal. A part that cannot be stored costs five seconds of the
   * recording; giving up on the recording would cost the rest of the meeting.
   * What changes is that it is counted, and the host is told at the end.
   */
  const uploadChunk = useCallback(async (
    run: RecordingRun,
    blob: Blob,
    index: number,
    mimeType: string,
    timing: PartTiming,
  ) => {
    const mId = meetingId;
    if (!mId) return;
    const path = chunkPath(mId, run.id, index, mimeType);

    const settle = () => {
      run.pending = Math.max(0, run.pending - 1);
      if (runRef.current === run || run.pending === 0) setUploads({ pending: run.pending, saved: run.saved });
    };
    /** Keep the part on this device; counted as lost only if even that fails. */
    const keep = async (why: string, err?: unknown) => {
      const saved = outbox
        ? await outbox
            .put({
              key: outboxKey(run.id, index),
              meetingId: mId,
              recordingId: run.id,
              idx: index,
              path,
              mimeType,
              blob,
              offsetMs: timing.offsetMs,
              durationMs: timing.durationMs,
              savedAt: Date.now(),
            })
            .catch(() => false)
        : false;
      if (saved) run.saved += 1;
      else {
        run.dropped += 1;
        console.warn(`[recording] part ${why}`, index, err);
      }
      settle();
    };

    // The browser already knows there is no network: three retries in eight
    // seconds would only burn the time. Straight to the device.
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      await keep("saved while offline");
      return;
    }

    for (let attempt = 0; ; attempt++) {
      try {
        const { error: uploadError } = await supabase.storage
          .from(RECORDING_BUCKET)
          .upload(path, blob, { contentType: mimeType, upsert: true });
        if (uploadError) throw uploadError;

        // The row is written only after the object exists. A chunk row pointing at
        // an object that was never stored would have the playback route serve a
        // hole in the middle of the meeting.
        const { error: rowError } = await supabase
          .from("live_meeting_recording_chunks")
          .upsert(
            {
              recording_id: run.id,
              idx: index,
              path,
              size: blob.size,
              // Where this part sits on the clock, which is what lets the
              // player seek: the stored stream is a live WebM with no duration
              // and no cue index of its own.
              offset_ms: timing.offsetMs,
              duration_ms: timing.durationMs,
            },
            { onConflict: "recording_id,idx" },
          );
        if (rowError) throw rowError;

        run.bytes += blob.size;
        run.count += 1;
        run.endMs = Math.max(run.endMs, timing.offsetMs + timing.durationMs);
        settle();
        return;
      } catch (err) {
        const delay = classifyUploadError(err) === "retry" ? uploadRetryDelay(attempt) : null;
        if (delay === null) {
          await keep("permanently lost", err);
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, delay));
        // The recording may have been stopped and a new one started while this
        // part was waiting. Storing it now would write into the wrong recording.
        // Abandoned is as lost as retried-out: it has to be counted, or the
        // notice tells the host less time is missing than really is.
        if (runRef.current !== run) {
          await keep("abandoned mid-retry");
          return;
        }
      }
    }
  }, [supabase, meetingId, outbox]);

  const finalize = useCallback(async (run: RecordingRun, status: "complete" | "failed") => {
    // First close wins, which is the one that knows why it ended.
    if (run.closed) return;
    run.closed = true;
    // Read before anything is awaited, so the time the upload queue takes to
    // drain is not counted as meeting.
    const stoppedAt = Date.now();
    // Everything queued has to land before the row claims to be finished, or
    // the duration and size would describe a recording still being written.
    // Everything read after that await comes off `run`, which no later
    // recording can reach — that await is exactly where the counters used to
    // be swapped out from under this.
    await run.queue;
    // From the parts, never from the clock. See RecordingRun.endMs: the two
    // disagree by exactly the parts that were dropped, and the stored file is
    // the shorter of them.
    const seconds = Math.round(run.endMs / 1000);
    // `ended_at` is written as the server's `started_at` plus how long this
    // machine says the recording ran — never as this machine's wall clock.
    //
    // The row's `started_at` is stamped by the database. Writing `new Date()`
    // beside it put two clocks in one row, so a host whose clock ran fast made
    // the recording end tens of seconds AFTER the report written at the moment
    // it ended (five recordings were stored that way, by 35 to 49 seconds, and
    // it read as audio lost off the end when none was). Only the difference
    // between two readings of the same clock is trusted here, which cancels
    // whatever that clock's error is.
    const endedAt = run.serverStartedAt === null
      ? stoppedAt
      : run.serverStartedAt + Math.max(0, stoppedAt - run.startedAt);
    const close = () =>
      supabase
        .from("live_meeting_recordings")
        .update({
          status,
          ended_at: new Date(endedAt).toISOString(),
          duration_seconds: seconds,
          size_bytes: run.bytes,
          chunk_count: run.count,
          ...(run.mimeType ? { mime_type: run.mimeType } : {}),
        })
        .eq("id", run.id);
    // supabase-js answers a failed update with `{ error }` and does not throw, so
    // the try/catch that used to be all there was could only catch a network
    // exception. A close that failed left the row claiming to be live until the
    // sweep found it six hours later, with no size, length or end. One retry for
    // the usual transient failure; after that it is at least said aloud.
    try {
      let { error: closeError } = await close();
      if (closeError) ({ error: closeError } = await close());
      if (closeError) console.warn("[recording] could not close the recording row", closeError.message);
    } catch (err) {
      console.warn("[recording] could not close the recording row", err);
    }
  }, [supabase]);

  const stop = useCallback(() => {
    const source = sourceRef.current;
    if (!source) return;
    setState("stopping");
    source.stop();
  }, []);

  const start = useCallback(async () => {
    if (sourceRef.current || !meetingId) return;
    setError(null);
    setNotice(null);
    setState("starting");

    // Declared out here so the catch can close out THIS call's recording and
    // nothing else. Null until the row exists, which is the case the old code
    // got wrong: it read a ref that still held the previous recording's id.
    let started: RecordingRun | null = null;

    try {
      // Who pressed Record, as the migration's own comment says the consent
      // question needs: "who recorded this" answered with null helps nobody. Only
      // the name was ever written. From the local session, so there is no network
      // call on the path to the first part; if it cannot be read the recording
      // still starts, with the name alone as before.
      let startedBy: string | null = null;
      try {
        startedBy = (await supabase.auth.getSession()).data.session?.user?.id ?? null;
      } catch { /* the name is still stored */ }
      const { data, error: rowError } = await supabase
        .from("live_meeting_recordings")
        .insert({
          meeting_id: meetingId,
          started_by: startedBy,
          started_by_name: hostName,
          // mime_type is corrected below once the browser has chosen; the column
          // is NOT NULL and the row has to exist before the first part lands.
          mime_type: fallbackMime,
        })
        .select("id, started_at")
        .single();
      if (rowError || !data) throw rowError ?? new Error("could not start recording");

      const row = data as { id: string; started_at?: string | null };
      const stamped = row.started_at ? Date.parse(row.started_at) : NaN;

      const run: RecordingRun = {
        id: row.id,
        startedAt: Date.now(),
        serverStartedAt: Number.isFinite(stamped) ? stamped : null,
        mimeType: null,
        bytes: 0,
        count: 0,
        endMs: 0,
        dropped: 0,
        saved: 0,
        pending: 0,
        closed: false,
        queue: Promise.resolve(),
      };
      runRef.current = run;
      started = run;

      const source = createSource({
        onChunk: (blob, index, timing) => {
          const mime = source.mimeType ?? fallbackMime;
          run.pending += 1;
          setUploads({ pending: run.pending, saved: run.saved });
          // Chained rather than awaited: this runs inside a MediaRecorder event
          // and must return immediately or it stalls the encoder.
          run.queue = run.queue.then(() => uploadChunk(run, blob, index, mime, timing));
        },
        onStopped: (reason, err) => {
          // A recording ends once. MediaRecorder fires onstop after onerror, so
          // without this the "stopped" that follows an "error" would run the
          // success path over it: state back to idle, the error banner cleared,
          // and a broken recording presented as a good one. `closed` is set
          // synchronously by finalize, so the first report has already claimed
          // this run by the time a second one arrives.
          if (run.closed) return;
          if (tickRef.current) { clearInterval(tickRef.current); tickRef.current = null; }
          setStartedAt(null);
          sourceRef.current = null;
          announce(false);
          if (reason === "error") {
            console.error("[recording] stopped on error", err);
            setError("The recording stopped unexpectedly. What was captured has been saved.");
            setState("failed");
            void finalize(run, "failed");
            return;
          }
          setState("idle");
          // Reported only after finalize, which waits on the upload queue: parts
          // are still landing when the recorder stops, and counting the losses
          // before they have all had their attempts would understate them.
          // `run.dropped` rather than a shared ref, so a host who starts the
          // next recording during that wait does not erase what this one lost.
          void finalize(run, "complete").then(() => {
            const notes = [droppedPartsNotice(run.dropped, CHUNK_MS), savedPartsNotice(run.saved, CHUNK_MS)].filter(Boolean);
            setNotice(notes.length ? notes.join(" ") : null);
          });
        },
      });

      source.start();
      sourceRef.current = source;

      if (source.mimeType) {
        run.mimeType = source.mimeType;
        // Best effort: the parts carry the real container in their extension
        // either way, and a failed update must not stop a recording that is
        // already running. It is written again when the row is closed, so a
        // failure here no longer leaves the wrong container on the row for good.
        void Promise.resolve(
          supabase
            .from("live_meeting_recordings")
            .update({ mime_type: source.mimeType })
            .eq("id", run.id),
        ).then(
          (res) => { if (res?.error) console.warn("[recording] could not record the container", res.error.message); },
          () => { /* said again at close */ },
        );
      }

      setElapsed(0);
      setStartedAt(run.startedAt);
      if (tickElapsed) {
        tickRef.current = setInterval(
          () => setElapsed(Math.round((Date.now() - run.startedAt) / 1000)),
          1000,
        );
      }

      setState("recording");
      // Announced only once it is really running. Telling the room it is being
      // recorded and then failing to record would be the worse of the two
      // errors to make about consent.
      announce(true);
    } catch (err) {
      console.error("[recording] could not start", err);
      sourceRef.current = null;
      setError(err instanceof Error ? err.message : "Recording could not be started.");
      setState("failed");
      // Only a run THIS call created. The id used to be a ref that outlived the
      // recording it belonged to, so a start that failed before creating its
      // own row closed out the previous, finished recording as a failure.
      if (started) void finalize(started, "failed");
    }
  }, [supabase, meetingId, hostName, createSource, fallbackMime, announce, uploadChunk, finalize, tickElapsed]);

  const dismissNotice = useCallback(() => setNotice(null), []);

  return { state, error, notice, dismissNotice, elapsed, startedAt, start, stop, uploads };
}
