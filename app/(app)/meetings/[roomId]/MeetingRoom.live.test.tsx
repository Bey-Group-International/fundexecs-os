/**
 * The room once the call is actually running.
 *
 * Every other MeetingRoom test in this directory stops at the door. Their
 * reason, stated in MeetingRoom.exit.test.tsx and repeated in three more, is
 * that reaching the live call "means entering a room, a camera, an ICE
 * negotiation and a Realtime channel", so they render CallParts directly
 * instead. That left the live half of a 5,286-line component — the tile grid,
 * the speaker attribution, the sidebar's participant list — with no coverage of
 * how the ROOM wires them, only of the parts in isolation.
 *
 * It turns out the door opens. Everything the room reaches for on the way in is
 * a browser API, and jsdom lets all of them be stood in for: getUserMedia, a
 * peer connection, an AudioContext, a Realtime channel. So this file enters.
 *
 * The earlier objection is still right about one thing, and it decides what is
 * asserted here: a mocked ICE negotiation cannot tell you whether negotiation
 * works, so nothing here claims to. What a stub CANNOT fake is which React state
 * the room derives from a signal and which component it hands the answer to —
 * the fake supplies the input and the real code does all the deciding. So these
 * pin the wiring: that a `join` becomes a tile, that a `mic` announcement
 * reaches that tile, that the attribution puts the ring on the person actually
 * talking rather than on everybody, and that the second hand advances without
 * the room noticing. Every one of those was a plausible mistake with nothing
 * watching for it.
 *
 * The one thing measured here rather than asserted: what a speaking change
 * costs. `speaking` turns over about three times a second in conversation and
 * re-runs the room's whole body. The numbers are in the pull request, taken with
 * a Profiler through this same harness; a render count is not something an
 * assertion from outside the module can see.
 */
import { render, screen, act, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const push = jest.fn();
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push, replace: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams("guest=1&name=Ada"),
}));

/**
 * The green room owns the camera and the device pickers, which are its own
 * concern and tested in MeetingGreenRoom.devices.test.tsx. Here it is only the
 * press that starts the call, so it is one button — the same stand-in
 * MeetingRoom.admission.test.tsx uses, and joining with both devices off keeps
 * the media path to the minimum the room needs to go live.
 */
/**
 * What the stand-in green room hands over. Mutable so one test can join WANTING
 * the microphone, which is the only way to reach the case where the member
 * believes they are audible.
 */
const joinChoice = { cameraId: "", micId: "", speakerId: "", cameraEnabled: false, micEnabled: false, background: null as unknown };
jest.mock("./MeetingGreenRoom", () => ({
  MeetingGreenRoom: ({ onJoin }: { onJoin: (c: unknown) => void }) => (
    <button onClick={() => onJoin({ ...joinChoice })}>Join now</button>
  ),
}));

/** Everything the room broadcast about itself, newest last. */
const sent: unknown[] = [];

/** Lets a test put a message on the room's signalling channel. */
const realtime = {
  channels: [] as Array<{ name: string; handlers: Record<string, (m: unknown) => void>; removed: boolean }>,
  reset() { this.channels = []; },
  signal(payload: unknown) {
    for (const c of this.channels) {
      if (c.name.startsWith("meeting:") && !c.removed) c.handlers.signal?.({ payload });
    }
  },
};

const supabaseStub = {
  auth: { getUser: async () => ({ data: { user: null } }) },
  rpc: async () => ({ data: null, error: null }),
  from: () => {
    const b: Record<string, unknown> = {
      maybeSingle: async () => ({ data: null, error: null }),
      single: async () => ({ data: null, error: null }),
      then: (res: (v: unknown) => unknown) => res({ data: [], error: null }),
    };
    for (const k of ["select", "eq", "neq", "is", "in", "gte", "lte", "not", "or", "filter",
                     "range", "order", "limit", "update", "insert", "upsert", "delete"]) {
      b[k] = () => b;
    }
    return b;
  },
  channel: (name: string) => {
    const entry = { name, handlers: {} as Record<string, (m: unknown) => void>, removed: false };
    realtime.channels.push(entry);
    const api = {
      on: (_t: string, filter: { event?: string }, handler: (m: unknown) => void) => {
        if (filter?.event) entry.handlers[filter.event] = handler;
        return api;
      },
      subscribe: (cb?: (s: string) => void) => { cb?.("SUBSCRIBED"); return entry; },
      // Recorded, not discarded: what the room SAYS about itself is the subject
      // of the participation tests below, where announcing the wrong thing was
      // the whole defect.
      send: async (m: unknown) => { sent.push(m); return "ok"; },
      unsubscribe: async () => "ok",
    };
    return api;
  },
  removeChannel: (c: { removed: boolean }) => { if (c) c.removed = true; },
};
jest.mock("@/lib/supabase/client", () => ({ createClient: () => supabaseStub }));

/**
 * The mask driver, captured. The real one needs a Worker, a GPU and a 12MB
 * WASM runtime, none of which jsdom has — so without this mock a remembered
 * background falls at the first canvas and the room abandons it before any of
 * the suspension machinery can run. The fake records its callbacks so a test
 * can speak as the pipeline: report slow frames, and watch what the room does
 * about them.
 */
const mockMaskDriver = {
  callbacks: null as null | { onSlowFrames: (consecutive: number) => void },
  created: 0,
  destroyed: 0,
  /** Every `setLite` the room made, in order: true is "simplify", false is "put the full effect back". */
  lite: [] as boolean[],
  reset() { this.callbacks = null; this.created = 0; this.destroyed = 0; this.lite = []; },
};
jest.mock("@/lib/meetings/mask-driver", () => ({
  MaskDriver: {
    create: async (
      _source: unknown,
      _effect: unknown,
      callbacks: { onSlowFrames: (consecutive: number) => void },
    ) => {
      mockMaskDriver.created += 1;
      mockMaskDriver.callbacks = callbacks;
      return {
        track: null,
        phase: { phase: "main", reason: "test" },
        setEffect: () => {},
        setPaused: () => {},
        setLite: (on: boolean) => { mockMaskDriver.lite.push(on); },
        replaceSource: async () => true,
        destroy: () => { mockMaskDriver.destroyed += 1; },
      };
    },
  },
}));

import { MeetingRoom } from "./MeetingRoom";
import { BACKGROUND_PREF_KEY, SLOW_FRAME_RUN, liteRetryDelayMs } from "@/lib/meetings/backgrounds";
import { REANNOUNCE_CADENCE_MS, REANNOUNCE_STEPS_MS } from "@/lib/meetings/connection";

const ROOM = "abc-defg-hi";

/** Peer connections the room built, so a test can deliver a track over one. */
const pcs: Record<string, unknown>[] = [];
/** Audio track ids in join order, which is how a test says who is talking. */
const peerAudioIds: string[] = [];
/** Whose analyser reports a voice. Empty means the room is silent. */
let speakerNow = "";
let lastTapTrackId = "";

function fakeTrack(kind: string, id = `${kind}-local`) {
  return {
    kind, id, enabled: true, readyState: "live",
    // One physical device group for every fake, matching the default entry in
    // enumerateDevices below: the call's chosen mic IS the system default, so
    // the wrong-microphone transcription notice stays away unless a test says
    // otherwise.
    getSettings: () => ({ deviceId: `${kind}-dev`, groupId: "group-local" }),
    addEventListener: () => {}, removeEventListener: () => {},
    stop: () => {}, applyConstraints: async () => {},
    clone() { return fakeTrack(kind, id); },
  };
}
type FakeTrack = ReturnType<typeof fakeTrack>;

function fakeStream(tracks: FakeTrack[] = []) {
  const list = [...tracks];
  return {
    id: "s-local",
    getTracks: () => list,
    getVideoTracks: () => list.filter((t) => t.kind === "video"),
    getAudioTracks: () => list.filter((t) => t.kind === "audio"),
    addTrack: (t: FakeTrack) => { list.push(t); },
    removeTrack: () => {},
  };
}

beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate"] });
  jest.clearAllMocks();
  realtime.reset();
  sent.length = 0;
  joinChoice.cameraEnabled = false;
  joinChoice.micEnabled = false;
  pcs.length = 0;
  peerAudioIds.length = 0;
  speakerNow = "";
  lastTapTrackId = "";
  window.localStorage.clear();
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });

  global.fetch = jest.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    const reply = (status: number, body: unknown) => ({
      ok: status >= 200 && status <= 299, status, headers: new Headers(), json: async () => body,
    }) as Response;
    // Admitted at once: the waiting-room verdicts are
    // MeetingRoom.admission.test.tsx's subject, not this file's.
    if (url.includes("/knock")) return reply(200, { status: "admitted", admissionId: "adm-1" });
    if (url.includes("/api/meetings/public/")) return reply(200, { id: "m1", title: "Series B Diligence", status: "active" });
    return reply(200, {});
  }) as unknown as typeof fetch;

  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: {
      getUserMedia: async () => fakeStream([fakeTrack("audio"), fakeTrack("video")]),
      getDisplayMedia: async () => fakeStream([fakeTrack("video")]),
      enumerateDevices: async () => [
        { kind: "audioinput", deviceId: "default", groupId: "group-local", label: "Default - Built-in" },
      ],
      addEventListener: () => {}, removeEventListener: () => {},
    },
  });

  /**
   * Enough RTCPeerConnection to be built and handed a track.
   *
   * It negotiates nothing, which is why nothing here asserts about negotiation.
   * It records itself so a test can fire `ontrack`, which is the only part of
   * the interface the room's rendering actually depends on.
   */
  class FakePC {
    connectionState = "connected";
    iceConnectionState = "connected";
    signalingState = "stable";
    localDescription = null;
    remoteDescription = null;
    ontrack: unknown = null;
    onicecandidate: unknown = null;
    onconnectionstatechange: unknown = null;
    oniceconnectionstatechange: unknown = null;
    onnegotiationneeded: unknown = null;
    constructor() { pcs.push(this as unknown as Record<string, unknown>); }
    addTrack() { return { replaceTrack: async () => {}, setParameters: async () => {}, getParameters: () => ({ encodings: [{}] }), track: null }; }
    addTransceiver() { return { sender: { replaceTrack: async () => {}, setParameters: async () => {}, getParameters: () => ({ encodings: [{}] }) }, receiver: {} }; }
    getSenders() { return []; }
    getReceivers() { return []; }
    getTransceivers() { return []; }
    async createOffer() { return { type: "offer", sdp: "v=0" }; }
    async createAnswer() { return { type: "answer", sdp: "v=0" }; }
    async setLocalDescription() {}
    async setRemoteDescription() {}
    async addIceCandidate() {}
    async getStats() { return new Map(); }
    restartIce() {}
    close() { this.connectionState = "closed"; }
  }
  (global as Record<string, unknown>).RTCPeerConnection = FakePC;

  (global as Record<string, unknown>).MediaStream = class {
    private list: FakeTrack[];
    id = "ms";
    constructor(tracks: FakeTrack[] = []) { this.list = [...tracks]; }
    getTracks() { return this.list; }
    getVideoTracks() { return this.list.filter((t) => t.kind === "video"); }
    getAudioTracks() { return this.list.filter((t) => t.kind === "audio"); }
    addTrack(t: FakeTrack) { this.list.push(t); }
    removeTrack(t: FakeTrack) { this.list = this.list.filter((x) => x !== t); }
  };

  /**
   * An AudioContext whose analysers answer per person.
   *
   * Each analyser is bound to the track of the tap it was created for, so the
   * test can hand the floor to one participant and the room's REAL attribution
   * decides what that means. One shared level for everybody was the first
   * version of this and it was worse than useless: it made every tile's
   * `speaking` flip on the same tick, so the memo that exists to stop exactly
   * that never got a chance to bail out, and measurement through it said
   * memoising the tile was pointless. A fixture in which nobody takes turns
   * cannot see the cost of everybody re-rendering at once.
   */
  const FakeCtx = class {
    state = "running";
    createMediaStreamSource(ms: { getAudioTracks: () => { id: string }[] }) {
      lastTapTrackId = ms.getAudioTracks()[0]?.id ?? "";
      return { connect: () => {}, disconnect: () => {} };
    }
    createAnalyser() {
      const mine = lastTapTrackId;
      return {
        fftSize: 1024,
        connect: () => {},
        getFloatTimeDomainData: (buf: Float32Array) => {
          const v = mine && mine === speakerNow ? 0.5 : 0;
          for (let i = 0; i < buf.length; i++) buf[i] = v;
        },
      };
    }
    async close() {}
  };
  (global as Record<string, unknown>).AudioContext = FakeCtx;
  (window as unknown as Record<string, unknown>).AudioContext = FakeCtx;

  Object.defineProperty(HTMLMediaElement.prototype, "play", {
    configurable: true,
    value: () => Promise.resolve(),
  });
});

afterEach(() => { jest.useRealTimers(); });

/** Advance the fake clock while letting the join's promise chains drain. */
async function flush(ms: number, steps = 20) {
  for (let i = 0; i < steps; i++) {
    await act(async () => {
      jest.advanceTimersByTime(Math.ceil(ms / steps));
      await Promise.resolve();
      await Promise.resolve();
    });
  }
}

/** Join, get admitted, and land in the running call. */
async function enterCall() {
  const view = render(<MeetingRoom roomCode={ROOM} />);
  const join = await screen.findByRole("button", { name: /join now/i });
  // The admission verdict resolves off a promise chain the click starts, so the
  // press and its settling belong in the same act() — otherwise React warns
  // about the state update that lands between them.
  await act(async () => {
    join.click();
    await Promise.resolve();
  });
  await flush(400);
  return view;
}

/** Someone arrives and their camera and microphone start flowing. */
async function peerArrives(id: string, displayName: string) {
  const before = pcs.length;
  await act(async () => {
    realtime.signal({ type: "join", from: id, displayName });
    await Promise.resolve();
    await Promise.resolve();
  });
  await flush(20, 3);

  const pc = pcs[before] ?? pcs[pcs.length - 1];
  const audio = fakeTrack("audio", `audio-${id}`);
  peerAudioIds.push(audio.id);
  await act(async () => {
    const fire = pc?.ontrack as ((ev: unknown) => void) | null;
    const MS = (global as unknown as { MediaStream: new (t: FakeTrack[]) => unknown }).MediaStream;
    if (typeof fire === "function") {
      fire({ track: fakeTrack("video", `video-${id}`), streams: [new MS([fakeTrack("video", `video-${id}`), audio])] });
    }
    await Promise.resolve();
  });
  await flush(20, 3);
  return audio.id;
}

/** Run the voice meter for a while with one person holding the floor. */
async function talkFor(ms: number, audioTrackId: string) {
  speakerNow = audioTrackId;
  const ticks = Math.ceil(ms / 120);
  for (let i = 0; i < ticks; i++) {
    await act(async () => {
      jest.advanceTimersByTime(120);
      await Promise.resolve();
    });
  }
}

/** The tile captions, which carry each person's name. */
function tileLabels() {
  return Array.from(document.querySelectorAll("video"))
    .map((v) => v.parentElement?.textContent ?? "")
    .join(" | ");
}

describe("the tile grid", () => {
  it("puts the local tile on the stage as soon as the call is running", async () => {
    await enterCall();
    expect(document.querySelectorAll("video").length).toBe(1);
    expect(tileLabels()).toContain("Ada (You)");
  });

  it("gives an arriving peer a tile of their own, under their own name", async () => {
    await enterCall();
    await peerArrives("peer-1", "Brett");

    expect(document.querySelectorAll("video").length).toBe(2);
    expect(tileLabels()).toContain("Brett");
    expect(tileLabels()).toContain("Ada (You)");
  });

  it("keeps two arrivals apart rather than collapsing them into one tile", async () => {
    await enterCall();
    await peerArrives("peer-1", "Brett");
    await peerArrives("peer-2", "Carla");

    expect(document.querySelectorAll("video").length).toBe(3);
    expect(tileLabels()).toContain("Brett");
    expect(tileLabels()).toContain("Carla");
  });
});

describe("where the call's sound comes from", () => {
  // Echo: a voice played twice, or played by an element that moves with the
  // layout, comes out of the speakers a beat apart and goes back into the mic.

  it("never plays sound from a tile — every <video> is muted, the local one included", async () => {
    await enterCall();
    await peerArrives("peer-1", "Brett");
    await peerArrives("peer-2", "Carla");

    const videos = Array.from(document.querySelectorAll("video"));
    expect(videos.length).toBe(3);
    for (const v of videos) expect(v.muted).toBe(true);
  });

  it("plays each peer's voice from exactly one element, and none for the member themselves", async () => {
    await enterCall();
    expect(document.querySelectorAll("audio[data-peer-audio]").length).toBe(0);

    await peerArrives("peer-1", "Brett");
    await peerArrives("peer-2", "Carla");

    const audios = Array.from(document.querySelectorAll<HTMLAudioElement>("audio[data-peer-audio]"));
    expect(audios.length).toBe(2);
    for (const a of audios) expect(a.muted).toBe(false);
    // Two different people, two different streams: nobody is played twice.
    expect(new Set(audios.map((a) => a.srcObject)).size).toBe(2);
  });

  it("transcribes from the call's echo-cancelled mic track, not a second raw capture", async () => {
    const starts: unknown[][] = [];
    const langs: string[] = [];
    class FakeRecognition {
      continuous = false; interimResults = false; lang = "";
      onstart: (() => void) | null = null; onresult = null; onerror = null; onend = null; onspeechstart = null;
      start(...args: unknown[]) { starts.push(args); langs.push(this.lang); }
      stop() {}
    }
    const w = window as unknown as { SpeechRecognition?: unknown };
    const previous = w.SpeechRecognition;
    w.SpeechRecognition = FakeRecognition;
    try {
      await enterCall();
      await flush(20, 3);
      expect(starts.length).toBeGreaterThan(0);
      const [track] = starts[0] as [{ kind?: string } | undefined];
      expect(track?.kind).toBe("audio");
      // And in the browser's language, not en-US for everyone.
      expect(langs).toEqual([navigator.language]);
    } finally {
      w.SpeechRecognition = previous;
    }
  });
});

describe("what a peer announces about themselves", () => {
  // Mic state is announced, never inferred: a newcomer is assumed unmuted until
  // they say otherwise, so the announcement is the only thing that can put the
  // muted marker on their tile.
  it("shows a peer as muted once they say they are", async () => {
    await enterCall();
    await peerArrives("peer-1", "Brett");
    expect(screen.queryAllByLabelText("Muted").length).toBe(1); // the local tile

    await act(async () => {
      realtime.signal({ type: "mic", from: "peer-1", micOn: false, displayName: "Brett" });
      await Promise.resolve();
    });
    await flush(20, 3);

    expect(screen.queryAllByLabelText("Muted").length).toBe(2);
  });
});

describe("who the room thinks is talking", () => {
  /**
   * The ring is the point of the attribution, and the thing worth pinning is
   * that it lands on ONE person. Every tile reading the same level would look
   * right in a screenshot of a room where one person talks, and wrong in every
   * other frame.
   */
  it("rings the speaker's tile and nobody else's", async () => {
    await enterCall();
    const brett = await peerArrives("peer-1", "Brett");
    await peerArrives("peer-2", "Carla");

    const pulsing = () =>
      Array.from(document.querySelectorAll("span.animate-pulse"))
        .map((s) => s.parentElement?.textContent ?? "")
        .filter((t) => t.length > 0);

    await talkFor(1200, brett);

    const lit = pulsing();
    expect(lit.some((t) => t.includes("Brett"))).toBe(true);
    expect(lit.some((t) => t.includes("Carla"))).toBe(false);
  });

  /**
   * And lets go of it again — but not for about three seconds, which is longer
   * than the 900ms hold alone and is worth writing down. `smoothLevel` decays
   * the level rather than dropping it, so after a voice stops the smoothed value
   * spends roughly two seconds falling to the 0.08 threshold, and only then does
   * the hold start. Asserting at exactly 3000ms sat on that boundary and was
   * flaky by construction; the margin here is deliberate, and the number it is
   * really pinning is "a few seconds, not forever".
   */
  it("lets go of the ring once that person stops talking", async () => {
    await enterCall();
    const brett = await peerArrives("peer-1", "Brett");

    await talkFor(1200, brett);
    expect(document.querySelectorAll("span.animate-pulse").length).toBeGreaterThan(0);

    await talkFor(5000, "");
    expect(document.querySelectorAll("span.animate-pulse").length).toBe(0);
  });
});

describe("the side panel the room feeds", () => {
  // It used to open with the call: a column of empty chat beside the faces,
  // and on a phone a sheet over the whole stage.
  it("starts closed, with the call on the whole stage", async () => {
    await enterCall();
    expect(screen.queryByRole("button", { name: "Close panel" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Chat" })).toHaveAttribute("aria-pressed", "false");
  });

  it("lists everyone in the call on the People tab", async () => {
    await enterCall();
    await peerArrives("peer-1", "Brett");
    await peerArrives("peer-2", "Carla");

    const user = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });
    await user.click(screen.getByRole("button", { name: /^People/ }));

    const list = screen.getByText(/In this call/i).parentElement;
    expect(list?.textContent).toContain("Brett");
    expect(list?.textContent).toContain("Carla");
    expect(list?.textContent).toContain("Ada");
  });
});

describe("the second hand", () => {
  /**
   * The clock is a leaf with its own interval, reading a ref the room owns, so
   * that a running meeting does not re-render every face in it once a second
   * (see MeetingClock's own note). This pins the half of that a test can reach:
   * that the time on screen still advances. Hand the clock a value instead of a
   * ref and it freezes; the room going quiet is the part measured in the pull
   * request rather than asserted here.
   */
  it("advances while the room around it holds still", async () => {
    await enterCall();
    await peerArrives("peer-1", "Brett");
    const tilesBefore = document.querySelectorAll("video").length;

    await waitFor(() => expect(document.body.textContent).toMatch(/00:0\d/));
    await talkFor(4000, "");

    expect(document.body.textContent).toMatch(/00:0[3-9]/);
    expect(document.querySelectorAll("video").length).toBe(tilesBefore);
  });
});

describe("a member with no microphone", () => {
  /**
   * The defect, end to end.
   *
   * A guest denies the permission prompt and joins. They have no audio track at
   * all, but the control was captioned "Unmute" and pressing it set
   * `enabled = true` on an empty list, flipped the button to on, cleared the
   * watcher that was trying to get the device back, and broadcast `micOn: true`.
   * So they believed they were speaking, the host had been told they were
   * speaking, and the meeting waited for somebody who could not speak to it.
   *
   * Nothing in jsdom can prove a microphone works. What it can prove is the
   * part that was wrong: what the room claims, to the member and to the room.
   */
  beforeEach(() => {
    // Both wanted. The camera arrives and the microphone does not, so the
    // notice is about the one device that is actually missing.
    joinChoice.micEnabled = true;
    joinChoice.cameraEnabled = true;
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        // A camera, and no microphone — the shape a denied mic prompt leaves.
        getUserMedia: async () => fakeStream([fakeTrack("video")]),
        getDisplayMedia: async () => fakeStream([fakeTrack("video")]),
        enumerateDevices: async () => [
        { kind: "audioinput", deviceId: "default", groupId: "group-local", label: "Default - Built-in" },
      ],
        addEventListener: () => {}, removeEventListener: () => {},
      },
    });
  });

  /**
   * The microphone control, by the captions it is allowed to have.
   *
   * Queried over buttons only: the local tile carries a "Muted — not being
   * transcribed" badge with a title of its own, and a looser selector matches
   * both.
   */
  const micButton = () => {
    const el = document.querySelector<HTMLButtonElement>(
      'button[title="No microphone — retry"], button[title="Mute"], button[title="Unmute"]',
    );
    if (!el) throw new Error("no microphone control on screen");
    return el;
  };

  it("says so, instead of offering to unmute a microphone that is not there", async () => {
    await enterCall();
    expect(micButton().getAttribute("title")).toBe("No microphone — retry");
  });

  // With no track to start on, the recogniser used to fall through to a bare
  // `start()`: a raw capture of whatever the OS default input is -- on a Mac
  // with an iPhone nearby, the phone -- transcribed under this member's name
  // while the call itself had no microphone. Now it waits for one.
  it("does not transcribe from a raw capture of the default device", async () => {
    const starts: unknown[][] = [];
    class FakeRecognition {
      continuous = false; interimResults = false; lang = "";
      onstart: (() => void) | null = null; onresult = null; onerror = null; onend = null; onspeechstart = null;
      start(...args: unknown[]) { starts.push(args); }
      stop() {}
    }
    const w = window as unknown as { SpeechRecognition?: unknown };
    const previous = w.SpeechRecognition;
    w.SpeechRecognition = FakeRecognition;
    try {
      await enterCall();
      await flush(20, 3);
      expect(starts).toEqual([]);
    } finally {
      w.SpeechRecognition = previous;
    }
  });

  it("tells the member nobody can hear them, with something to press", async () => {
    await enterCall();
    expect(screen.getByText(/Nobody can hear you/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });

  it("never announces itself as unmuted when there is no microphone", async () => {
    await enterCall();
    await act(async () => { micButton().click(); await Promise.resolve(); });
    await flush(10, 2);

    // The assertion the bug turned on. A `mic` announcement with `micOn: true`
    // is the room telling everybody else to expect this member's voice.
    const claims = sent.filter((m) => {
      const payload = (m as { payload?: { type?: string; micOn?: boolean } }).payload;
      return payload?.type === "mic" && payload.micOn === true;
    });
    expect(claims).toEqual([]);
  });

  it("does not flip the control to on when the press cannot deliver", async () => {
    await enterCall();
    await act(async () => { micButton().click(); await Promise.resolve(); });
    await flush(10, 2);
    // Still the honest caption, and still the banner: the press asked for the
    // device and the device is still not there.
    expect(micButton().getAttribute("title")).toBe("No microphone — retry");
    expect(screen.getByText(/Nobody can hear you/)).toBeInTheDocument();
  });

  it("goes and asks for the device when the member presses the control", async () => {
    await enterCall();
    const asked = jest.spyOn(navigator.mediaDevices, "getUserMedia");
    await act(async () => { micButton().click(); await Promise.resolve(); });
    await flush(10, 2);
    // The press means "try to get my microphone back" now, which is what the
    // camera's own toggle has always done and the microphone's never did.
    expect(asked).toHaveBeenCalled();
  });

  it("stops saying it once a microphone actually arrives", async () => {
    await enterCall();
    expect(screen.getByText(/Nobody can hear you/)).toBeInTheDocument();

    // The retry succeeds this time.
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: async () => fakeStream([fakeTrack("audio"), fakeTrack("video")]),
        getDisplayMedia: async () => fakeStream([fakeTrack("video")]),
        enumerateDevices: async () => [
        { kind: "audioinput", deviceId: "default", groupId: "group-local", label: "Default - Built-in" },
      ],
        addEventListener: () => {}, removeEventListener: () => {},
      },
    });
    await act(async () => { screen.getByRole("button", { name: "Retry" }).click(); await Promise.resolve(); });
    await flush(20, 3);

    // Derived, not stored: nothing had to remember to clear this.
    await waitFor(() => expect(screen.queryByText(/Nobody can hear you/)).not.toBeInTheDocument());
    expect(micButton().getAttribute("title")).not.toBe("No microphone — retry");
  });

  // A mute_all arriving while this member's microphone is still being looked
  // for must also update the standing intent, because reacquireMic applies the
  // intent to whatever device it recovers. Without that, the automatic
  // recovery read the intent recorded at join and announced micOn: true a few
  // seconds after the room had been told everyone was muted.
  it("keeps a mute_all in force when the microphone is recovered later", async () => {
    await enterCall();
    expect(screen.getByText(/Nobody can hear you/)).toBeInTheDocument();

    await act(async () => {
      realtime.signal({ type: "mute_all", from: "peer-1" });
      await Promise.resolve();
    });

    // The device comes back, and the automatic watcher (not a press) finds it.
    const recovered = fakeTrack("audio");
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: async () => fakeStream([recovered]),
        getDisplayMedia: async () => fakeStream([fakeTrack("video")]),
        enumerateDevices: async () => [
        { kind: "audioinput", deviceId: "default", groupId: "group-local", label: "Default - Built-in" },
      ],
        addEventListener: () => {}, removeEventListener: () => {},
      },
    });
    // Past the watcher's first few delays, so the recovery has happened.
    await flush(10_000, 10);
    await waitFor(() => expect(screen.queryByText(/Nobody can hear you/)).not.toBeInTheDocument());

    // The recovered track is attached but held back, and nothing announced
    // this member as audible after the mute.
    expect(recovered.enabled).toBe(false);
    const claims = sent.filter((m) => {
      const payload = (m as { payload?: { type?: string; micOn?: boolean } }).payload;
      return payload?.type === "mic" && payload.micOn === true;
    });
    expect(claims).toEqual([]);
  });
});

describe("a member who simply muted themselves", () => {
  it("is not nagged about a microphone they have", async () => {
    // The other half of the rule. Joining muted is the ordinary thing, and a
    // banner here would follow every member of every meeting who did it.
    joinChoice.micEnabled = false;
    await enterCall();
    expect(screen.queryByText(/Nobody can hear you/)).not.toBeInTheDocument();
    // The ordinary caption, on a control that can deliver what it says.
    expect(document.querySelector('button[title="Unmute"]')).not.toBeNull();
  });

  it("is not told nobody can see them for a camera they left off", async () => {
    // Joining with the camera off opens no camera at all — the hardware light
    // staying dark is the point — so there is no video track, and "no track"
    // was read as "could not be started". Every camera-off join sat under a
    // red "Nobody can see you" that could not be dismissed, and every other
    // media notice was hidden behind it.
    joinChoice.micEnabled = true;
    joinChoice.cameraEnabled = false;
    await enterCall();
    expect(screen.queryByText(/Nobody can see you/)).not.toBeInTheDocument();
    expect(document.querySelector('button[title="Turn camera on"]')).not.toBeNull();
  });
});

describe("an engine that reports only the ICE state", () => {
  // `pc.connectionState` is not universal. The ICE fallback handler claimed to
  // funnel into the same work as `onconnectionstatechange` and funnelled into
  // almost none of it: on these engines a connection that reached `connected`
  // skipped the sender repairs, the send caps, the video-state announcement
  // and the inbound audit — the machinery that notices a newcomer whose
  // connection is up and carrying nothing.
  it("runs the connected-time work from the ICE state alone", async () => {
    await enterCall();
    await peerArrives("peer-1", "Brett");

    const pc = pcs[0] as Record<string, unknown>;
    pc.connectionState = undefined;
    pc.iceConnectionState = "connected";
    sent.length = 0;

    await act(async () => {
      (pc.oniceconnectionstatechange as () => void)();
      await Promise.resolve();
    });
    await flush(20, 3);

    // The video-state announcement is the observable half of that work: it is
    // sent on every connect so the far end knows what to expect from us.
    const announced = sent.filter(
      (m) => (m as { payload?: { type?: string } }).payload?.type === "video",
    );
    expect(announced.length).toBeGreaterThan(0);
  });
});

/**
 * The failure this covers is the one a host reports as "I admitted them and I
 * can't see or hear them".
 *
 * `join` is the only message in the room's protocol that makes anybody build a
 * peer connection to the sender — an offer answers a join, an answer answers an
 * offer, an ICE candidate belongs to a connection that already exists. It went
 * out once, fire and forget, over a socket milliseconds old, and its delivery
 * result was thrown away. When it did not arrive the member was in the meeting
 * with their devices open and their own room drawn correctly, and invisible to
 * everybody, for the rest of the call.
 *
 * This harness is a guest (`guest=1&name=Ada` above), which is the participant
 * who hit it: theirs is the last hello sent, and the one sent from somebody
 * else's network straight out of the waiting room.
 */
describe("a hello that nobody answered", () => {
  const joinsSent = () =>
    sent.filter((m) => (m as { payload?: { type?: string } }).payload?.type === "join").length;

  it("says it again rather than leaving the member invisible for the whole call", async () => {
    await enterCall();
    const opening = joinsSent();
    expect(opening).toBeGreaterThan(0);

    // Nobody offered back, so this client holds no peer connection at all. From
    // inside the room that is indistinguishable from an empty meeting, and only
    // one of the two is a failure — so it speaks up again.
    await flush(REANNOUNCE_STEPS_MS[0] + 500, 8);
    expect(joinsSent()).toBeGreaterThan(opening);
  });

  it("keeps saying it for as long as the silence lasts", async () => {
    await enterCall();
    const opening = joinsSent();

    const everyStep = REANNOUNCE_STEPS_MS.reduce((a, b) => a + b, 0);
    await flush(everyStep + REANNOUNCE_CADENCE_MS + 2_000, 70);

    // Asserted as a floor, not a count: pinning the exact number would pin the
    // schedule. What matters is that it did not give up after one attempt,
    // which is what the old code did — and what left the only cure a reload
    // nothing asked for.
    expect(joinsSent()).toBeGreaterThanOrEqual(opening + REANNOUNCE_STEPS_MS.length);
  });

  it("stops the moment somebody answers", async () => {
    await enterCall();
    await peerArrives("peer-1", "Brett");
    const settled = joinsSent();

    await flush(REANNOUNCE_CADENCE_MS * 2, 40);
    // A `join` tears down every peer connection in the room and rebuilds it, so
    // repeating it at somebody already here would be the cure causing the
    // disease. Silence once answered is as load-bearing as speech before.
    expect(joinsSent()).toBe(settled);
  });
});

describe("a recogniser deaf to the call's microphone", () => {
  /**
   * The host this is for: an external mic or conference device carries the
   * call, and the browser's speech engine ignored `start(track)` and is
   * capturing the computer's DEFAULT microphone instead — a different, often
   * silent device. The call, the meter and every peer hear the real mic, so
   * nothing else on screen says why the transcript is empty or wrong.
   */
  function installDeafRecognition() {
    const instances: Array<{
      onstart: (() => void) | null;
      onresult: ((ev: unknown) => void) | null;
    }> = [];
    class DeafRecognition {
      continuous = false; interimResults = false; lang = "";
      onstart: (() => void) | null = null;
      onresult: ((ev: unknown) => void) | null = null;
      onerror = null; onend = null; onspeechstart = null;
      constructor() { instances.push(this); }
      start() { this.onstart?.(); }
      stop() {}
    }
    const w = window as unknown as { SpeechRecognition?: unknown };
    const previous = w.SpeechRecognition;
    w.SpeechRecognition = DeafRecognition;
    return { instances, restore: () => { w.SpeechRecognition = previous; } };
  }

  const notice = () => screen.queryByText(/Transcription can.t hear you/);

  it("says so after seconds of audible speech the engine never answered, and stands down when it does", async () => {
    joinChoice.micEnabled = true;
    const sr = installDeafRecognition();
    try {
      await enterCall();
      expect(sr.instances.length).toBeGreaterThan(0);

      // The member talks on the call's own microphone; the engine says nothing.
      await talkFor(14_000, "audio-local");
      expect(notice()).toBeInTheDocument();

      // Anything back from the engine — even an empty event — is proof it
      // hears the microphone, and the notice withdraws itself.
      await act(async () => {
        sr.instances[0].onresult?.({ resultIndex: 0, results: [] });
        await Promise.resolve();
      });
      expect(notice()).not.toBeInTheDocument();
    } finally { sr.restore(); }
  });

  it("stays quiet for an engine that keeps answering", async () => {
    joinChoice.micEnabled = true;
    const sr = installDeafRecognition();
    try {
      await enterCall();
      for (let i = 0; i < 5; i++) {
        await talkFor(3_000, "audio-local");
        await act(async () => {
          sr.instances[0].onresult?.({ resultIndex: 0, results: [] });
          await Promise.resolve();
        });
      }
      expect(notice()).not.toBeInTheDocument();
    } finally { sr.restore(); }
  });
});

describe("the chosen speaker disappearing", () => {
  /**
   * Unplugging the chosen output — or a Bluetooth headset dropping — moves
   * call audio nowhere: every element keeps the dead sinkId and renders
   * silence, which to this member is a call where everybody suddenly stopped
   * talking at once. The room must notice, route back to the system default,
   * and say what happened.
   */
  it("routes call audio back to the default output and says so", async () => {
    // jsdom has no setSinkId; stand up the slice the routing uses.
    Object.defineProperty(HTMLMediaElement.prototype, "setSinkId", {
      configurable: true,
      value: async function (this: HTMLMediaElement & { sinkId?: string }, id: string) {
        this.sinkId = id;
      },
    });
    const deviceChange: Array<() => void> = [];
    let machine = [
      { kind: "audiooutput", deviceId: "headset-1", label: "Headset", groupId: "g1" },
      { kind: "audiooutput", deviceId: "default", label: "Default", groupId: "g2" },
    ];
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: async () => fakeStream([fakeTrack("audio"), fakeTrack("video")]),
        getDisplayMedia: async () => fakeStream([fakeTrack("video")]),
        enumerateDevices: async () => machine,
        addEventListener: (type: string, fn: () => void) => { if (type === "devicechange") deviceChange.push(fn); },
        removeEventListener: () => {},
      },
    });
    joinChoice.speakerId = "headset-1";

    try {
      await enterCall();
      await peerArrives("peer-1", "Brett");

      // The join routed the peer's voice to the chosen headset.
      const voice = () => document.querySelector<HTMLAudioElement & { sinkId?: string }>("audio[data-peer-audio]")!;
      expect(voice().sinkId).toBe("headset-1");

      // The headset goes away.
      machine = machine.filter((d) => d.deviceId !== "headset-1");
      await act(async () => {
        deviceChange.forEach((fn) => fn());
        await Promise.resolve();
        await Promise.resolve();
      });
      await flush(60, 6);

      // The voice is back on a speaker that exists, and the member was told.
      expect(voice().sinkId).toBe("");
      expect(screen.getByText(/speaker was disconnected/i)).toBeInTheDocument();
    } finally {
      joinChoice.speakerId = "";
      delete (HTMLMediaElement.prototype as { setSinkId?: unknown }).setSinkId;
    }
  });

  it("does nothing while the chosen speaker is still there", async () => {
    Object.defineProperty(HTMLMediaElement.prototype, "setSinkId", {
      configurable: true,
      value: async function (this: HTMLMediaElement & { sinkId?: string }, id: string) {
        this.sinkId = id;
      },
    });
    const deviceChange: Array<() => void> = [];
    const machine = [
      { kind: "audiooutput", deviceId: "headset-1", label: "Headset", groupId: "g1" },
      { kind: "audioinput", deviceId: "mic-1", label: "Mic", groupId: "g1" },
    ];
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: async () => fakeStream([fakeTrack("audio"), fakeTrack("video")]),
        getDisplayMedia: async () => fakeStream([fakeTrack("video")]),
        enumerateDevices: async () => machine,
        addEventListener: (type: string, fn: () => void) => { if (type === "devicechange") deviceChange.push(fn); },
        removeEventListener: () => {},
      },
    });
    joinChoice.speakerId = "headset-1";

    try {
      await enterCall();
      await peerArrives("peer-1", "Brett");
      const voice = document.querySelector<HTMLAudioElement & { sinkId?: string }>("audio[data-peer-audio]")!;
      expect(voice.sinkId).toBe("headset-1");

      // A devicechange that is about something else — a mic unplugged.
      await act(async () => {
        deviceChange.forEach((fn) => fn());
        await Promise.resolve();
        await Promise.resolve();
      });
      await flush(60, 6);

      expect(voice.sinkId).toBe("headset-1");
      expect(screen.queryByText(/speaker was disconnected/i)).not.toBeInTheDocument();
    } finally {
      joinChoice.speakerId = "";
      delete (HTMLMediaElement.prototype as { setSinkId?: unknown }).setSinkId;
    }
  });
});

/** A track whose `mute` / `unmute` / `ended` can be fired, the way a device fires them. */
function eventedTrack(kind: string, id: string) {
  const listeners = new Map<string, Set<() => void>>();
  const track = {
    kind, id, enabled: true, readyState: "live", muted: false,
    getSettings: () => ({ deviceId: `${kind}-dev` }),
    addEventListener(type: string, fn: () => void) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: () => void) { listeners.get(type)?.delete(fn); },
    fire(type: string) { [...(listeners.get(type) ?? [])].forEach((fn) => fn()); },
    stop: () => {}, applyConstraints: async () => {},
    clone() { return this; },
  };
  return track;
}

describe("a camera that stalls without ending", () => {
  /**
   * The third camera failure, beside never starting and ending: Windows hands
   * the device to another application, or a privacy shutter closes. The track
   * stays `live` and fires `mute`, the encoder keeps the last frame, and every
   * tile in the room freezes on it — including the member's own, so nothing
   * told them the room was frozen too.
   */
  function withEventedCamera() {
    const camera = eventedTrack("video", "video-local");
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: async () => fakeStream([fakeTrack("audio"), camera as unknown as FakeTrack]),
        getDisplayMedia: async () => fakeStream([fakeTrack("video")]),
        enumerateDevices: async () => [
        { kind: "audioinput", deviceId: "default", groupId: "group-local", label: "Default - Built-in" },
      ],
        addEventListener: () => {}, removeEventListener: () => {},
      },
    });
    return camera;
  }

  const notice = () => screen.queryByText(/stopped sending video/i);

  it("tells the member after frames stop for a sustained stretch, and stands down when they resume", async () => {
    joinChoice.cameraEnabled = true;
    const camera = withEventedCamera();
    await enterCall();

    // The device wedges: still live, no longer producing.
    camera.muted = true;
    await act(async () => { camera.fire("mute"); await Promise.resolve(); });
    await flush(5_000, 10);
    expect(notice()).toBeInTheDocument();

    // Frames resume — the other app let go, the shutter opened.
    camera.muted = false;
    await act(async () => { camera.fire("unmute"); await Promise.resolve(); });
    expect(notice()).not.toBeInTheDocument();
  });

  it("says nothing about a blip that resolves itself", async () => {
    joinChoice.cameraEnabled = true;
    const camera = withEventedCamera();
    await enterCall();

    camera.muted = true;
    await act(async () => { camera.fire("mute"); await Promise.resolve(); });
    await flush(1_000, 4);
    camera.muted = false;
    await act(async () => { camera.fire("unmute"); await Promise.resolve(); });
    await flush(5_000, 10);

    expect(notice()).not.toBeInTheDocument();
  });
});

describe("a microphone that stalls without ending", () => {
  /**
   * The camera's stall, on the microphone, where it is worse: a frozen frame is
   * at least visible to the person it happens to, and silence is what a
   * listener who has not spoken yet also sends. Windows hands an exclusive
   * input to another application, a Bluetooth headset drops its microphone
   * profile, a phone takes a call — the track stays `live` and fires `mute`,
   * and the member talks to a room that cannot hear them. The camera is only
   * told about; being heard is the floor of a call, so the microphone is
   * reopened first and told about only when that does not help.
   */
  let getUserMedia: jest.Mock;
  /** Every microphone handed out, in order. The first is the one joined on. */
  let mics: ReturnType<typeof eventedTrack>[];

  function withEventedMic() {
    mics = [];
    getUserMedia = jest.fn(async (c: { audio?: unknown; video?: unknown }) => {
      const tracks: FakeTrack[] = [];
      if (c.audio) {
        const mic = eventedTrack("audio", `audio-local-${mics.length}`);
        mics.push(mic);
        tracks.push(mic as unknown as FakeTrack);
      }
      if (c.video) tracks.push(fakeTrack("video"));
      return fakeStream(tracks);
    });
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia,
        getDisplayMedia: async () => fakeStream([fakeTrack("video")]),
        enumerateDevices: async () => [
        { kind: "audioinput", deviceId: "default", groupId: "group-local", label: "Default - Built-in" },
      ],
        addEventListener: () => {}, removeEventListener: () => {},
      },
    });
  }

  /** The requests made after the join, which is the first. */
  const reopens = () => getUserMedia.mock.calls.slice(1) as Array<[{ audio?: unknown; video?: unknown }]>;
  const notice = () => screen.queryByText(/stopped picking up sound/i);
  const stall = async (mic: ReturnType<typeof eventedTrack>) => {
    mic.muted = true;
    await act(async () => { mic.fire("mute"); await Promise.resolve(); });
  };
  const resume = async (mic: ReturnType<typeof eventedTrack>) => {
    mic.muted = false;
    await act(async () => { mic.fire("unmute"); await Promise.resolve(); });
  };

  beforeEach(() => { joinChoice.micEnabled = true; });

  it("reopens the microphone after sound stops for a sustained stretch", async () => {
    withEventedMic();
    await enterCall();
    expect(getUserMedia).toHaveBeenCalledTimes(1);

    await stall(mics[0]);
    await flush(5_000, 10);

    // Asked for the microphone, and only the microphone: the camera was never
    // the problem.
    expect(reopens()).toHaveLength(1);
    expect(reopens()[0][0].audio).toBeTruthy();
    expect(reopens()[0][0].video).toBeFalsy();
    // The replacement is live on the wire, in the state the member asked for.
    expect(mics).toHaveLength(2);
    expect(mics[1].enabled).toBe(true);
    // A reopen that worked is not something to put a banner over.
    expect(notice()).not.toBeInTheDocument();
    // And the room is told again that this member can be heard, because the
    // track arriving is invisible to everyone else.
    const announced = sent.filter((m) => (m as { payload?: { type?: string; micOn?: boolean } }).payload?.type === "mic");
    expect((announced[announced.length - 1] as { payload: { micOn: boolean } }).payload.micOn).toBe(true);
  });

  it("tells the member, rather than reopening again, when the replacement stalls too", async () => {
    withEventedMic();
    await enterCall();

    await stall(mics[0]);
    await flush(5_000, 10);
    expect(reopens()).toHaveLength(1);

    // The device that comes back muted every time: another application has it
    // for good, or the headset's microphone is gone while its speakers remain.
    await stall(mics[1]);
    await flush(5_000, 10);

    expect(reopens()).toHaveLength(1);
    expect(notice()).toBeInTheDocument();

    // Sound resumes — the other app let go — and the notice goes with it.
    await resume(mics[1]);
    expect(notice()).not.toBeInTheDocument();
  });

  it("says nothing about a blip that resolves itself", async () => {
    withEventedMic();
    await enterCall();

    await stall(mics[0]);
    await flush(1_000, 4);
    await resume(mics[0]);
    await flush(5_000, 10);

    expect(reopens()).toHaveLength(0);
    expect(notice()).not.toBeInTheDocument();
  });

  // A muted member's track is disabled, and the browser may mute it as well.
  // They asked for silence; reopening would be a device opened for somebody
  // who had just switched it off.
  it("leaves a member who muted themselves alone", async () => {
    joinChoice.micEnabled = false;
    withEventedMic();
    await enterCall();

    await stall(mics[0]);
    await flush(5_000, 10);

    expect(reopens()).toHaveLength(0);
    expect(notice()).not.toBeInTheDocument();
  });

  // A phone that is backgrounded mutes its capture and un-mutes it on return;
  // a reopen while hidden is refused, or replaces a track about to recover by
  // itself. The return is what the judgement waits for.
  it("waits while the page is hidden, and acts once it is back", async () => {
    withEventedMic();
    await enterCall();

    let visibility = "hidden";
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
    await stall(mics[0]);
    await flush(5_000, 10);
    expect(reopens()).toHaveLength(0);
    expect(notice()).not.toBeInTheDocument();

    visibility = "visible";
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); await Promise.resolve(); });
    await flush(5_000, 10);
    expect(reopens()).toHaveLength(1);
  });
});

describe("a participant whose browser cannot transcribe", () => {
  // The ownership rule means their words reach no transcript anywhere, and
  // until the room was told, nobody — least of all the host reading the
  // report — had any way to know. See transcription-coverage.ts.
  const notice = () => screen.queryByText(/being transcribed/);

  async function peerReports(id: string, transcribing: boolean, displayName?: string) {
    await act(async () => {
      realtime.signal({ type: "sr", from: id, transcribing, displayName });
      await Promise.resolve();
    });
  }

  it("names them to the room, and withdraws when their transcription recovers", async () => {
    await enterCall();
    await peerArrives("peer-1", "Maya");

    await peerReports("peer-1", false, "Maya");
    expect(notice()).toBeInTheDocument();
    expect(notice()!.textContent).toContain("Maya isn't being transcribed");
    expect(notice()!.textContent).toContain("not reaching the transcript or the report");

    await peerReports("peer-1", true, "Maya");
    expect(notice()).not.toBeInTheDocument();
  });

  it("stays dismissed for the problem it was dismissed for, and returns for a new one", async () => {
    await enterCall();
    await peerArrives("peer-1", "Maya");
    await peerArrives("peer-2", "Li");

    await peerReports("peer-1", false, "Maya");
    await act(async () => {
      screen.getByRole("button", { name: /dismiss/i }).click();
      await Promise.resolve();
    });
    expect(notice()).not.toBeInTheDocument();

    // The same fact repeated must not re-open it…
    await peerReports("peer-1", false, "Maya");
    expect(notice()).not.toBeInTheDocument();

    // …but a second person losing coverage is new information.
    await peerReports("peer-2", false, "Li");
    expect(notice()).toBeInTheDocument();
    expect(notice()!.textContent).toContain("Maya and Li aren't being transcribed");
  });

  it("tells the room about its own coverage, which in this browser is none", async () => {
    // jsdom has no SpeechRecognition — exactly the Firefox case. The announce
    // effect must have said so, or every peer would file this member's silence
    // in the transcript as a person with nothing to say.
    await enterCall();
    const srClaims = sent
      .map((m) => (m as { payload?: { type?: string; transcribing?: boolean } }).payload)
      .filter((p) => p?.type === "sr");
    expect(srClaims.length).toBeGreaterThan(0);
    expect(srClaims[srClaims.length - 1]!.transcribing).toBe(false);
  });

  it("repeats its coverage to a newcomer, the way mic state is repeated", async () => {
    await enterCall();
    sent.length = 0;
    await peerArrives("peer-1", "Maya");
    const srClaims = sent
      .map((m) => (m as { payload?: { type?: string } }).payload)
      .filter((p) => p?.type === "sr");
    expect(srClaims.length).toBeGreaterThan(0);
  });
});

describe("the last sentence before a mute", () => {
  /**
   * The engine finalizes a sentence a second or two AFTER it ends, and "say
   * your piece, hit mute" lands the click exactly in that gap. Judged by the
   * mic's state at delivery, the member's final sentence of every topic they
   * closed with a mute was dropped as "heard while you were muted" — spoken on
   * a live microphone and in nobody's transcript.
   */
  function installSpeakingRecognition() {
    const instances: Array<{
      onstart: (() => void) | null;
      onspeechstart: (() => void) | null;
      onresult: ((ev: unknown) => void) | null;
    }> = [];
    class SpeakingRecognition {
      continuous = false; interimResults = false; lang = "";
      onstart: (() => void) | null = null;
      onspeechstart: (() => void) | null = null;
      onresult: ((ev: unknown) => void) | null = null;
      onerror = null; onend = null;
      constructor() { instances.push(this); }
      start() { this.onstart?.(); }
      stop() {}
    }
    const w = window as unknown as { SpeechRecognition?: unknown };
    const previous = w.SpeechRecognition;
    w.SpeechRecognition = SpeakingRecognition;
    return { instances, restore: () => { w.SpeechRecognition = previous; } };
  }

  /** One settled engine result, in the Web Speech API's array-of-arrays shape. */
  const finalResult = (text: string) => ({
    resultIndex: 0,
    results: [Object.assign([{ transcript: text, confidence: 0.92 }], { isFinal: true })],
  });

  const broadcastLines = () =>
    sent
      .map((m) => (m as { payload?: { type?: string; text?: string } }).payload)
      .filter((p) => p?.type === "transcript")
      .map((p) => p!.text);

  it("keeps words spoken on a live mic even when the final lands after the mute", async () => {
    joinChoice.micEnabled = true;
    const sr = installSpeakingRecognition();
    try {
      await enterCall();

      // The member talks, audibly, with the mic on…
      await act(async () => { sr.instances[0]?.onspeechstart?.(); await Promise.resolve(); });
      await talkFor(2_000, "audio-local");

      // …mutes the moment they finish…
      const mute = document.querySelector('button[title="Mute"]') as HTMLButtonElement;
      expect(mute).not.toBeNull();
      await act(async () => { mute.click(); await Promise.resolve(); });

      // …and only then does the engine hand the sentence over.
      await act(async () => {
        sr.instances[0]?.onresult?.(finalResult("let's wire on Friday"));
        await Promise.resolve();
      });

      expect(broadcastLines()).toContain("let's wire on Friday");
    } finally {
      sr.restore();
    }
  });

  it("still drops what a mic heard while its owner was muted throughout", async () => {
    // The other half of the rule: a member muted before the words began is not
    // their speaker — the recognizer heard the room, and relabelling it would
    // put someone else's words under their name.
    joinChoice.micEnabled = false;
    const sr = installSpeakingRecognition();
    try {
      await enterCall();
      await flush(2_000, 8);

      await act(async () => {
        sr.instances[0]?.onresult?.(finalResult("words from the room"));
        await Promise.resolve();
      });

      expect(broadcastLines()).toEqual([]);
    } finally {
      sr.restore();
    }
  });
});

describe("a phrase the engine invented from silence", () => {
  /**
   * A speech engine fed room tone does not stay silent — it flushes short
   * fluent phrases it made up, usually unscored. One of those used to land at
   * exactly the model floor and reach the report as something the member said.
   * The record keeps it either way; what changes is that nothing in the room
   * now presents it to the model as speech.
   */
  function installRecognition() {
    const instances: Array<{
      onstart: (() => void) | null;
      onspeechstart: (() => void) | null;
      onresult: ((ev: unknown) => void) | null;
    }> = [];
    class Recognition {
      continuous = false; interimResults = false; lang = "";
      onstart: (() => void) | null = null;
      onspeechstart: (() => void) | null = null;
      onresult: ((ev: unknown) => void) | null = null;
      onerror = null; onend = null;
      constructor() { instances.push(this); }
      start() { this.onstart?.(); }
      stop() {}
    }
    const w = window as unknown as { SpeechRecognition?: unknown };
    const previous = w.SpeechRecognition;
    w.SpeechRecognition = Recognition;
    return { instances, restore: () => { w.SpeechRecognition = previous; } };
  }

  const finalResult = (text: string, confidence: number) => ({
    resultIndex: 0,
    results: [Object.assign([{ transcript: text, confidence }], { isFinal: true })],
  });

  const broadcastConfidences = () =>
    sent
      .map((m) => (m as { payload?: { type?: string; confidence?: number } }).payload)
      .filter((p) => p?.type === "transcript")
      .map((p) => p!.confidence!);

  it("is published below the model floor when nobody was audible and the engine never scored it", async () => {
    joinChoice.micEnabled = true;
    const sr = installRecognition();
    try {
      await enterCall();
      // The meter runs over genuine silence — a measurement, not a missing meter.
      await flush(2_000, 8);

      await act(async () => {
        // Confidence 0 is an engine that did not score, not one that scored zero.
        sr.instances[0]?.onresult?.(finalResult("Thank you.", 0));
        await Promise.resolve();
      });

      const sentConf = broadcastConfidences();
      expect(sentConf.length).toBe(1);
      expect(sentConf[0]).toBeLessThan(0.35);
    } finally {
      sr.restore();
    }
  });

  it("leaves real speech alone, scored or spoken aloud", async () => {
    joinChoice.micEnabled = true;
    const sr = installRecognition();
    try {
      await enterCall();
      await act(async () => { sr.instances[0]?.onspeechstart?.(); await Promise.resolve(); });
      await talkFor(2_000, "audio-local");

      await act(async () => {
        sr.instances[0]?.onresult?.(finalResult("let's begin", 0.92));
        await Promise.resolve();
      });

      const sentConf = broadcastConfidences();
      expect(sentConf.length).toBe(1);
      expect(sentConf[0]).toBeGreaterThan(0.6);
    } finally {
      sr.restore();
    }
  });
});

describe("the last sentence before leaving", () => {
  /**
   * The engine settles a sentence up to two seconds after it ends, and every
   * exit used to stop the microphone in the same tick as the click and then
   * keep only FINAL lines — so "say the decision, press Leave" lost the
   * decision. Under the ownership rule nobody else saves a participant's
   * words: for the person leaving there was no other copy anywhere.
   */
  function installRecognition() {
    const instances: Array<{
      onstart: (() => void) | null;
      onspeechstart: (() => void) | null;
      onresult: ((ev: unknown) => void) | null;
      stopped: number;
    }> = [];
    class Recognition {
      continuous = false; interimResults = false; lang = "";
      onstart: (() => void) | null = null;
      onspeechstart: (() => void) | null = null;
      onresult: ((ev: unknown) => void) | null = null;
      onerror = null; onend = null;
      stopped = 0;
      constructor() { instances.push(this); }
      start() { this.onstart?.(); }
      stop() { this.stopped += 1; }
    }
    const w = window as unknown as { SpeechRecognition?: unknown };
    const previous = w.SpeechRecognition;
    w.SpeechRecognition = Recognition;
    return { instances, restore: () => { w.SpeechRecognition = previous; } };
  }

  const result = (text: string, isFinal: boolean) => ({
    resultIndex: 0,
    results: [Object.assign([{ transcript: text, confidence: isFinal ? 0.92 : 0 }], { isFinal })],
  });

  /** Every line any flush posted to the transcript table. */
  const savedLines = () =>
    (global.fetch as jest.Mock).mock.calls
      .filter(([u]) => String(u).includes("/transcript"))
      .flatMap(([, init]) =>
        (JSON.parse(String((init as RequestInit).body)) as { lines: Array<{ text: string; confidence: number }> }).lines,
      );

  it("waits for the engine's stop-flush, so the settled words are saved exactly", async () => {
    joinChoice.micEnabled = true;
    const sr = installRecognition();
    try {
      await enterCall();
      await act(async () => { sr.instances[0]?.onspeechstart?.(); await Promise.resolve(); });
      await talkFor(2_000, "audio-local");

      // Mid-sentence: the engine has only an interim when Leave is pressed.
      await act(async () => {
        sr.instances[0]?.onresult?.(result("so let's wire on", false));
        await Promise.resolve();
      });
      const leave = screen.getByRole("button", { name: "Leave" });
      await act(async () => { leave.click(); await Promise.resolve(); });

      // The exit stopped the recognizer rather than abandoning the sentence…
      expect(sr.instances[0]?.stopped).toBeGreaterThan(0);

      // …and the engine's flush lands while the exit is still waiting.
      await act(async () => {
        sr.instances[0]?.onresult?.(result("so let's wire on Friday", true));
        await Promise.resolve();
      });
      await flush(1_000, 10);

      const texts = savedLines().map((l) => l.text);
      expect(texts).toContain("so let's wire on Friday");
    } finally {
      sr.restore();
    }
  });

  it("keeps an interim the engine never settles, marked uncertain rather than lost", async () => {
    joinChoice.micEnabled = true;
    const sr = installRecognition();
    try {
      await enterCall();
      await act(async () => { sr.instances[0]?.onspeechstart?.(); await Promise.resolve(); });
      await talkFor(2_000, "audio-local");

      await act(async () => {
        sr.instances[0]?.onresult?.(result("book the follow-up for Monday", false));
        await Promise.resolve();
      });
      const leave = screen.getByRole("button", { name: "Leave" });
      await act(async () => { leave.click(); await Promise.resolve(); });

      // The engine dies silently; the bounded wait runs out.
      await flush(2_500, 10);

      const saved = savedLines().find((l) => l.text === "book the follow-up for Monday");
      expect(saved).toBeDefined();
      // Readable by the report model, but never presented as certain.
      expect(saved!.confidence).toBeLessThan(0.6);
      expect(saved!.confidence).toBeGreaterThan(0.35);
    } finally {
      sr.restore();
    }
  });
});

describe("what a saved line says about the engine that produced it", () => {
  /**
   * Read against the host's meetings of 2 to 9 October: every line of theirs
   * after the recogniser was handed the call's track is a few words of
   * nonsense at confidence 1.0, while Chrome guests kept whole sentences.
   * Nothing stored said which path a line came from, which browser's engine
   * produced it, or whether the engine scored it. Now every own final line
   * carries exactly that, so the next bad transcript is read against facts.
   */
  function installRecognition() {
    const instances: Array<{
      onstart: (() => void) | null;
      onspeechstart: (() => void) | null;
      onresult: ((ev: unknown) => void) | null;
    }> = [];
    class Recognition {
      continuous = false; interimResults = false; lang = "";
      onstart: (() => void) | null = null;
      onspeechstart: (() => void) | null = null;
      onresult: ((ev: unknown) => void) | null = null;
      onerror = null; onend = null;
      constructor() { instances.push(this); }
      start() { this.onstart?.(); }
      stop() {}
    }
    const w = window as unknown as { SpeechRecognition?: unknown };
    const previous = w.SpeechRecognition;
    w.SpeechRecognition = Recognition;
    return { instances, restore: () => { w.SpeechRecognition = previous; } };
  }

  it("records the run's path, ordinal and age, the browser, and the engine's raw score", async () => {
    joinChoice.micEnabled = true;
    const sr = installRecognition();
    try {
      await enterCall();
      await act(async () => { sr.instances[0]?.onspeechstart?.(); await Promise.resolve(); });
      await talkFor(2_000, "audio-local");
      await act(async () => {
        sr.instances[0]?.onresult?.({
          resultIndex: 0,
          results: [Object.assign([{ transcript: "we close on Friday", confidence: 0.92 }], { isFinal: true })],
        });
        await Promise.resolve();
      });
      await flush(16_000, 10);

      const saved = (global.fetch as jest.Mock).mock.calls
        .filter(([u]) => String(u).includes("/transcript"))
        .flatMap(([, init]) =>
          (JSON.parse(String((init as RequestInit).body)) as {
            lines: Array<{ text: string; recognizer: Record<string, unknown> | null }>;
          }).lines,
        )
        .find((l) => l.text === "we close on Friday");
      expect(saved).toBeDefined();
      expect(saved!.recognizer).toEqual(expect.objectContaining({
        path: "track",
        run: 1,
        engineConfidence: 0.92,
        lang: navigator.language,
        available: false,
      }));
      expect(typeof saved!.recognizer!.brand).toBe("string");
      expect(saved!.recognizer!.runAgeMs).toBeGreaterThanOrEqual(0);
    } finally {
      sr.restore();
    }
  });
});

describe("what the recogniser is handed on Edge", () => {
  /**
   * Room fcb-xff-yq, 12 October 2026: the host on Edge, the picked mic the
   * system default, every line four punctuated words of nonsense at a reported
   * confidence of 1.0, the engine dying every thirty seconds — while the
   * Chrome guest kept thirty-word lines in one run. Edge returns nonsense
   * from the call's processed track. It gets a capture of its own, of the
   * PICKED device, so the recogniser still hears the microphone the member
   * chose. See recognizer-input.ts.
   */
  function installRecognition() {
    const starts: unknown[][] = [];
    const instances: Array<{
      onstart: (() => void) | null;
      onspeechstart: (() => void) | null;
      onresult: ((ev: unknown) => void) | null;
    }> = [];
    class Recognition {
      continuous = false; interimResults = false; lang = "";
      onstart: (() => void) | null = null;
      onspeechstart: (() => void) | null = null;
      onresult: ((ev: unknown) => void) | null = null;
      onerror = null; onend = null;
      constructor() { instances.push(this); }
      start(...args: unknown[]) { starts.push(args); this.onstart?.(); }
      stop() {}
    }
    const w = window as unknown as { SpeechRecognition?: unknown };
    const previous = w.SpeechRecognition;
    w.SpeechRecognition = Recognition;
    return { starts, instances, restore: () => { w.SpeechRecognition = previous; } };
  }

  function pretendEdge() {
    Object.defineProperty(navigator, "userAgentData", {
      configurable: true,
      value: { brands: [{ brand: "Not_A Brand" }, { brand: "Chromium" }, { brand: "Microsoft Edge" }] },
    });
    return () => { delete (navigator as unknown as Record<string, unknown>).userAgentData; };
  }

  const isCaptureRequest = (c: MediaStreamConstraints) =>
    typeof c.audio === "object" && (c.audio as MediaTrackConstraints).echoCancellation === false;

  /**
   * Records every getUserMedia request. The recogniser's own capture is the
   * one with processing OFF; it gets a track of its own so the test can tell
   * which track the engine was started on. The call's own request keeps the
   * harness's answer.
   */
  function recordCaptures() {
    const md = navigator.mediaDevices as unknown as { getUserMedia: (c: MediaStreamConstraints) => Promise<unknown> };
    const original = md.getUserMedia;
    const requests: MediaStreamConstraints[] = [];
    let n = 0;
    md.getUserMedia = async (c: MediaStreamConstraints) => {
      requests.push(c);
      if (isCaptureRequest(c)) {
        n += 1;
        const t = fakeTrack("audio", `audio-capture-${n}`);
        t.getSettings = () => ({ deviceId: "audio-dev", groupId: "group-local" });
        return fakeStream([t]);
      }
      return original(c);
    };
    return { requests, restore: () => { md.getUserMedia = original; } };
  }

  const savedRecognizers = () =>
    (global.fetch as jest.Mock).mock.calls
      .filter(([u]) => String(u).includes("/transcript"))
      .flatMap(([, init]) =>
        (JSON.parse(String((init as RequestInit).body)) as {
          lines: Array<{ text: string; recognizer: Record<string, unknown> | null }>;
        }).lines,
      );

  it("gives Edge a capture of the picked device, with processing off, instead of the call's track", async () => {
    joinChoice.micEnabled = true;
    const edge = pretendEdge();
    const sr = installRecognition();
    const captures = recordCaptures();
    try {
      await enterCall();
      await flush(50, 5);

      const own = captures.requests.filter(isCaptureRequest);
      expect(own).toHaveLength(1);
      expect(own[0].audio).toEqual({
        echoCancellation: false, noiseSuppression: false, autoGainControl: false,
        deviceId: { exact: "audio-dev" },
      });

      expect(sr.starts.length).toBeGreaterThan(0);
      const [track] = sr.starts[0] as [{ id?: string } | undefined];
      expect(track?.id).toBe("audio-capture-1");
    } finally {
      captures.restore();
      sr.restore();
      edge();
    }
  });

  it("records the capture path on the lines it saves", async () => {
    joinChoice.micEnabled = true;
    const edge = pretendEdge();
    const sr = installRecognition();
    const captures = recordCaptures();
    try {
      await enterCall();
      await flush(50, 5);
      await act(async () => { sr.instances[0]?.onspeechstart?.(); await Promise.resolve(); });
      await talkFor(2_000, "audio-local");
      await act(async () => {
        sr.instances[0]?.onresult?.({
          resultIndex: 0,
          results: [Object.assign([{ transcript: "the term sheet is signed", confidence: 1 }], { isFinal: true })],
        });
        await Promise.resolve();
      });
      await flush(16_000, 10);
      const saved = savedRecognizers().find((l) => l.text === "the term sheet is signed");
      expect(saved?.recognizer).toEqual(expect.objectContaining({ brand: "Microsoft Edge", path: "capture", run: 1 }));
    } finally {
      captures.restore();
      sr.restore();
      edge();
    }
  });

  it("hands every other engine the call's own track and opens nothing of its own", async () => {
    joinChoice.micEnabled = true;
    const sr = installRecognition();
    const captures = recordCaptures();
    try {
      await enterCall();
      await flush(50, 5);
      expect(captures.requests.filter(isCaptureRequest)).toHaveLength(0);
      const [track] = sr.starts[0] as [{ id?: string } | undefined];
      expect(track?.id).toBe("audio-local");
    } finally {
      captures.restore();
      sr.restore();
    }
  });
});

describe("a background the room simplifies", () => {
  /**
   * The suspension paths used to go through applyBackground like any pick and
   * overwrite the stored choice with "none": one slow-machine moment, described
   * to the member as the effect being "paused", silently erased their standing
   * preference — and the member who always joins wearing a blur joined their
   * next call broadcasting the room the blur exists to hide.
   *
   * It is no longer given up at all. The room keeps the effect in its simplest
   * form, out of focus and with nothing segmented, so it stays private on a
   * machine that cannot keep up, and puts the full one back by itself.
   */
  async function enterWithRememberedBlur() {
    mockMaskDriver.reset();
    window.localStorage.setItem(BACKGROUND_PREF_KEY, "blur:heavy");
    await enterCall();
    await flush(500, 5);
    // The remembered blur was carried into the call.
    expect(mockMaskDriver.created).toBe(1);
  }

  const reportSlowRun = async () => {
    await act(async () => {
      mockMaskDriver.callbacks?.onSlowFrames(SLOW_FRAME_RUN);
      await Promise.resolve();
    });
    await flush(200, 3);
  };

  it("simplifies the effect instead of giving it up, and keeps the remembered choice", async () => {
    await enterWithRememberedBlur();
    await reportSlowRun();

    // The room stays out of focus: the driver is kept, not destroyed, and told to
    // simplify. Destroying it put the camera out as it is, room and all.
    expect(mockMaskDriver.destroyed).toBe(0);
    expect(mockMaskDriver.lite).toEqual([true]);
    // And the CHOICE survives for the next call. A simplification is the room
    // protecting itself, not the member changing their mind.
    expect(window.localStorage.getItem(BACKGROUND_PREF_KEY)).toBe("blur:heavy");
    // The member is told what everybody else sees, and that it will come back.
    expect(screen.getAllByText(/Background effect simplified/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/come back on its own/).length).toBeGreaterThan(0);
  });

  it("puts the full effect back by itself after a while, with no button pressed", async () => {
    await enterWithRememberedBlur();
    await reportSlowRun();
    expect(mockMaskDriver.lite).toEqual([true]);

    await flush(liteRetryDelayMs(0)! + 1_000, 6);
    expect(mockMaskDriver.lite).toEqual([true, false]);
    expect(screen.queryByText(/Background effect simplified/)).not.toBeInTheDocument();
    expect(mockMaskDriver.destroyed).toBe(0);
  });

  it("waits longer each time the machine proves it cannot keep up", async () => {
    await enterWithRememberedBlur();
    await reportSlowRun();
    await flush(liteRetryDelayMs(0)! + 1_000, 6);
    expect(mockMaskDriver.lite).toEqual([true, false]);

    // It trips again. The second wait is twice the first, so a full retry before
    // the first delay has passed again must not have happened.
    await reportSlowRun();
    expect(mockMaskDriver.lite).toEqual([true, false, true]);
    await flush(liteRetryDelayMs(0)! + 1_000, 6);
    expect(mockMaskDriver.lite).toEqual([true, false, true]);
    await flush(liteRetryDelayMs(1)!, 6);
    expect(mockMaskDriver.lite).toEqual([true, false, true, false]);
  });

  it("lets the member bring it back at once", async () => {
    await enterWithRememberedBlur();
    await reportSlowRun();
    const user = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });
    await user.click(screen.getAllByRole("button", { name: "Turn it back on" })[0]);
    expect(mockMaskDriver.lite).toEqual([true, false]);
    expect(screen.queryByText(/Background effect simplified/)).not.toBeInTheDocument();
  });
});

describe("when the host ends the meeting", () => {
  /**
   * The exit most people take, and until now the only one that saved nothing
   * on the way out: the handler for the `end` signal tore the call down at
   * once, with no settling of the sentence in flight and no drain. A guest
   * whose closing sentence was still interim when the host pressed End lost
   * it everywhere — under the ownership rule nobody else had a copy.
   */
  function installRecognition() {
    const instances: Array<{
      onstart: (() => void) | null;
      onspeechstart: (() => void) | null;
      onresult: ((ev: unknown) => void) | null;
    }> = [];
    class Recognition {
      continuous = false; interimResults = false; lang = "";
      onstart: (() => void) | null = null;
      onspeechstart: (() => void) | null = null;
      onresult: ((ev: unknown) => void) | null = null;
      onerror = null; onend = null;
      constructor() { instances.push(this); }
      start() { this.onstart?.(); }
      stop() {}
    }
    const w = window as unknown as { SpeechRecognition?: unknown };
    const previous = w.SpeechRecognition;
    w.SpeechRecognition = Recognition;
    return { instances, restore: () => { w.SpeechRecognition = previous; } };
  }

  const result = (text: string, isFinal: boolean) => ({
    resultIndex: 0,
    results: [Object.assign([{ transcript: text, confidence: isFinal ? 0.92 : 0 }], { isFinal })],
  });

  const savedRows = () =>
    (global.fetch as jest.Mock).mock.calls
      .filter(([u]) => String(u).includes("/transcript"))
      .flatMap(([, init]) =>
        (JSON.parse(String((init as RequestInit).body)) as { lines: Array<{ text: string; speaker_id: string }> }).lines,
      );

  it("settles and saves a non-host's last sentence before the room goes away", async () => {
    joinChoice.micEnabled = true;
    const sr = installRecognition();
    try {
      await enterCall();
      await act(async () => { sr.instances[0]?.onspeechstart?.(); await Promise.resolve(); });
      await talkFor(2_000, "audio-local");
      await act(async () => {
        sr.instances[0]?.onresult?.(result("we're a yes on the Series B", false));
        await Promise.resolve();
      });

      await act(async () => {
        realtime.signal({ type: "end", from: "host-1" });
        await Promise.resolve();
      });
      // The settle wait, then the drain.
      await flush(3_000, 12);

      const rows = savedRows();
      expect(rows.map((r) => r.text)).toContain("we're a yes on the Series B");
      // Under this client's signaling id, not the in-memory placeholder that
      // used to make every row in the table say "local".
      const hello = sent.map((m) => (m as { payload?: { type?: string; from?: string } }).payload)
        .find((p) => p?.type === "join");
      expect(hello?.from).toBeTruthy();
      for (const row of rows) expect(row.speaker_id).toBe(hello!.from);
    } finally {
      sr.restore();
    }
  });

  it("retries a save that fails once on the way out", async () => {
    joinChoice.micEnabled = true;
    const sr = installRecognition();
    const base = global.fetch as jest.Mock;
    let transcriptPosts = 0;
    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("/transcript")) {
        transcriptPosts += 1;
        // The first attempt collides with the teardown; the second lands.
        if (transcriptPosts === 1) return { ok: false, status: 503, headers: new Headers(), json: async () => ({}) } as Response;
      }
      return base(input, init);
    }) as unknown as typeof fetch;
    try {
      await enterCall();
      await act(async () => { sr.instances[0]?.onspeechstart?.(); await Promise.resolve(); });
      await talkFor(2_000, "audio-local");
      await act(async () => {
        sr.instances[0]?.onresult?.(result("closing on the fifteenth", true));
        await Promise.resolve();
      });

      await act(async () => {
        realtime.signal({ type: "end", from: "host-1" });
        await Promise.resolve();
      });
      await flush(4_000, 16);

      expect(transcriptPosts).toBeGreaterThanOrEqual(2);
    } finally {
      sr.restore();
    }
  });
});

describe("a recogniser that keeps dying", () => {
  /**
   * Brave, Chromium without API keys, a network that blocks the speech
   * endpoint: every run goes start → `network` → end. The status used to stay
   * "active" from the first onstart, the lamp said Live, and the room was told
   * this member was transcribed, for the whole call.
   */
  function installDyingRecognition(error: string) {
    const instances: Array<{ starts: number }> = [];
    class Recognition {
      continuous = false; interimResults = false; lang = "";
      onstart: (() => void) | null = null;
      onspeechstart: (() => void) | null = null;
      onresult: ((ev: unknown) => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;
      onend: (() => void) | null = null;
      starts = 0;
      constructor() { instances.push(this); }
      start() {
        this.starts += 1;
        this.onstart?.();
        this.onerror?.({ error });
        this.onend?.();
      }
      stop() {}
    }
    const w = window as unknown as { SpeechRecognition?: unknown };
    const previous = w.SpeechRecognition;
    w.SpeechRecognition = Recognition;
    return { instances, restore: () => { w.SpeechRecognition = previous; } };
  }

  const lastCoverage = () => {
    const srs = sent
      .map((m) => (m as { payload?: { type?: string; transcribing?: boolean } }).payload)
      .filter((p) => p?.type === "sr");
    return srs[srs.length - 1]?.transcribing;
  };

  it("stops claiming to transcribe, tells the room, and names the cause", async () => {
    joinChoice.micEnabled = true;
    const sr = installDyingRecognition("network");
    try {
      await enterCall();
      await flush(1_000, 4);

      expect(lastCoverage()).toBe(false);
      expect(screen.getByText(/can't reach its speech service/)).toBeInTheDocument();
      // The panel lamp (CallParts) reads "Not transcribing" from the same status;
      // the panel is closed here, so the signal and the notice are the assertions.
    } finally {
      sr.restore();
    }
  });

  it("keeps retrying, with a pause, rather than looping at once", async () => {
    joinChoice.micEnabled = true;
    const sr = installDyingRecognition("network");
    try {
      await enterCall();
      const after1s = sr.instances[0]!.starts;
      await flush(10_000, 20);
      const after11s = sr.instances[0]!.starts;
      // A handful of attempts over ten seconds, not hundreds.
      expect(after11s).toBeGreaterThan(after1s);
      expect(after11s - after1s).toBeLessThan(10);
    } finally {
      sr.restore();
    }
  });
});

describe("dismissing the deaf-microphone notice", () => {
  // Dismiss used to clear the fact itself, which re-announced "transcribing"
  // to every peer and cleared their coverage banner: a notice closed on one
  // screen told the whole room the problem was fixed.
  function installDeafRecognition() {
    class Recognition {
      continuous = false; interimResults = false; lang = "";
      onstart: (() => void) | null = null;
      onspeechstart = null; onresult = null; onerror = null; onend = null;
      start() { this.onstart?.(); }
      stop() {}
    }
    const w = window as unknown as { SpeechRecognition?: unknown };
    const previous = w.SpeechRecognition;
    w.SpeechRecognition = Recognition;
    return { restore: () => { w.SpeechRecognition = previous; } };
  }

  const coverageSignals = () => sent
    .map((m) => (m as { payload?: { type?: string; transcribing?: boolean } }).payload)
    .filter((p) => p?.type === "sr")
    .map((p) => p!.transcribing);

  it("hides the notice without telling the room transcription recovered", async () => {
    joinChoice.micEnabled = true;
    const sr = installDeafRecognition();
    try {
      await enterCall();
      // The member audibly talks for long enough that an engine on the right
      // microphone would have answered.
      await talkFor(13_000, "audio-local");
      expect(screen.getByText(/Transcription can't hear you/)).toBeInTheDocument();
      expect(coverageSignals().slice(-1)).toEqual([false]);
      const before = coverageSignals().length;

      const dismiss = screen.getByText(/Transcription can't hear you/).parentElement!.querySelector("button")!;
      await act(async () => { dismiss.click(); await Promise.resolve(); });

      expect(screen.queryByText(/Transcription can't hear you/)).not.toBeInTheDocument();
      // Nothing new was announced, and what stands is still "not transcribing".
      expect(coverageSignals().length).toBe(before);
      expect(coverageSignals().slice(-1)).toEqual([false]);
    } finally {
      sr.restore();
    }
  });
});

describe("saves that keep being refused", () => {
  /**
   * A 403 — the attendance row never got written, or the session expired —
   * was retried every thirty seconds for the rest of the call, silently,
   * while the room was told this member was covered.
   */
  function installRecognition() {
    const instances: Array<{
      onstart: (() => void) | null;
      onspeechstart: (() => void) | null;
      onresult: ((ev: unknown) => void) | null;
    }> = [];
    class Recognition {
      continuous = false; interimResults = false; lang = "";
      onstart: (() => void) | null = null;
      onspeechstart: (() => void) | null = null;
      onresult: ((ev: unknown) => void) | null = null;
      onerror = null; onend = null;
      constructor() { instances.push(this); }
      start() { this.onstart?.(); }
      stop() {}
    }
    const w = window as unknown as { SpeechRecognition?: unknown };
    const previous = w.SpeechRecognition;
    w.SpeechRecognition = Recognition;
    return { instances, restore: () => { w.SpeechRecognition = previous; } };
  }

  const finalResult = (text: string) => ({
    resultIndex: 0,
    results: [Object.assign([{ transcript: text, confidence: 0.92 }], { isFinal: true })],
  });

  const lastCoverage = () => {
    const srs = sent
      .map((m) => (m as { payload?: { type?: string; transcribing?: boolean } }).payload)
      .filter((p) => p?.type === "sr");
    return srs[srs.length - 1]?.transcribing;
  };

  it("tells the member to rejoin and the room that they are not covered", async () => {
    joinChoice.micEnabled = true;
    const sr = installRecognition();
    const base = global.fetch as jest.Mock;
    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("/transcript")) {
        return { ok: false, status: 403, headers: new Headers(), json: async () => ({}) } as Response;
      }
      return base(input, init);
    }) as unknown as typeof fetch;
    try {
      await enterCall();
      await act(async () => { sr.instances[0]?.onspeechstart?.(); await Promise.resolve(); });
      await talkFor(2_000, "audio-local");
      await act(async () => {
        sr.instances[0]?.onresult?.(finalResult("the first thing nobody will read"));
        await Promise.resolve();
      });
      expect(lastCoverage()).toBe(true);

      // Three flushes, with the backoff between them.
      await flush(240_000, 48);

      expect(screen.getByText(/Leave and rejoin/)).toBeInTheDocument();
      expect(lastCoverage()).toBe(false);
    } finally {
      sr.restore();
    }
  });
});

describe("a microphone the engine will not follow", () => {
  /**
   * On an engine without MediaStreamTrack support — every Chrome and Edge
   * that predates it, and Safari — the recognizer silently captures the
   * computer's DEFAULT microphone, whatever the call uses. The old notice
   * guessed by browser brand and warned Safari alone, so a member on such a
   * Chrome with a conference microphone was transcribed from the laptop
   * across the table and told nothing. The rule now asks the engine itself,
   * and compares the physical devices.
   */
  function installRecognition() {
    const instances: Array<{ onstart: (() => void) | null }> = [];
    class Recognition {
      continuous = false; interimResults = false; lang = "";
      onstart: (() => void) | null = null;
      onspeechstart = null; onresult = null; onerror = null; onend = null;
      constructor() { instances.push(this); }
      start() { this.onstart?.(); }
      stop() {}
    }
    const w = window as unknown as { SpeechRecognition?: unknown };
    const previous = w.SpeechRecognition;
    w.SpeechRecognition = Recognition;
    return { instances, restore: () => { w.SpeechRecognition = previous; } };
  }

  it("warns when transcription listens to a different device than the call", async () => {
    const sr = installRecognition();
    const devices = navigator.mediaDevices as unknown as { enumerateDevices: () => Promise<unknown[]> };
    const original = devices.enumerateDevices;
    // The system default is a DIFFERENT physical device from the call's mic.
    devices.enumerateDevices = async () => [
      { kind: "audioinput", deviceId: "default", groupId: "group-builtin", label: "Default - Built-in" },
    ];
    try {
      await enterCall();
      await flush(300, 5);
      expect(await screen.findByText(/default microphone/)).toBeInTheDocument();
    } finally {
      devices.enumerateDevices = original;
      sr.restore();
    }
  });

  it("stays quiet when the chosen microphone IS the system default device", async () => {
    const sr = installRecognition();
    try {
      await enterCall();
      await flush(300, 5);
      expect(screen.queryByText(/default microphone/)).not.toBeInTheDocument();
    } finally {
      sr.restore();
    }
  });
});

describe("one screen at a time", () => {
  const shareButton = () => {
    const el = document.querySelector<HTMLButtonElement>('button[title="Share screen"]');
    if (!el) throw new Error("no share control on screen");
    return el;
  };

  it("refuses to open a second capture while someone else is presenting, and says who", async () => {
    await enterCall();
    await peerArrives("peer-1", "Dana");
    await act(async () => {
      realtime.signal({ type: "video", from: "peer-1", camOn: true, paused: false, sharing: true });
      await Promise.resolve();
    });
    await flush(20, 3);

    const picker = jest.spyOn(navigator.mediaDevices, "getDisplayMedia");
    await act(async () => { shareButton().click(); await Promise.resolve(); });
    await flush(20, 3);

    // No picker: a second share is a second capture on this machine and a
    // second stream on every link, for a room that can only show one.
    expect(picker).not.toHaveBeenCalled();
    expect(screen.getByText(/Dana is already sharing their screen/)).toBeInTheDocument();

    // And the notice goes when the share it is about does.
    await act(async () => {
      realtime.signal({ type: "video", from: "peer-1", camOn: true, paused: false, sharing: false });
      await Promise.resolve();
    });
    await flush(20, 3);
    expect(screen.queryByText(/already sharing their screen/)).not.toBeInTheDocument();
  });

  it("opens the picker once when nobody else is sharing, however many times it is pressed", async () => {
    await enterCall();
    const picker = jest.spyOn(navigator.mediaDevices, "getDisplayMedia");
    await act(async () => { shareButton().click(); shareButton().click(); await Promise.resolve(); });
    await flush(20, 3);
    expect(picker).toHaveBeenCalledTimes(1);
  });
});

describe("a returning guest", () => {
  it("has the name they joined with kept for the next meeting", async () => {
    localStorage.removeItem("fx_guest_name");
    await enterCall();
    // The harness is a guest named Ada. The next invite link prefills it, so a
    // guest who comes back is one press from the room.
    expect(localStorage.getItem("fx_guest_name")).toBe("Ada");
  });
});

describe("a phone whose recognizer captures the microphone itself", () => {
  // On an engine that ignores `start(track)`, recognition is a second raw
  // capture of the microphone beside the call's and a recognition stream for
  // the whole call — on a laptop a cost worth the transcript, on a phone not.
  // See recognizer-policy.ts.
  const IPHONE_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1";

  function onAnIphone() {
    Object.defineProperty(navigator, "userAgent", { configurable: true, get: () => IPHONE_UA });
    return () => { delete (navigator as unknown as Record<string, unknown>).userAgent; };
  }

  function withRecognizer(followsTrack: boolean) {
    const starts: unknown[][] = [];
    class FakeRecognition {
      continuous = false; interimResults = false; lang = "";
      onstart: (() => void) | null = null; onresult = null; onerror = null; onend = null; onspeechstart = null;
      start(...args: unknown[]) { starts.push(args); }
      stop() {}
    }
    if (followsTrack) {
      (FakeRecognition as unknown as { available: () => Promise<string> }).available = async () => "available";
    }
    const w = window as unknown as { SpeechRecognition?: unknown };
    const previous = w.SpeechRecognition;
    w.SpeechRecognition = FakeRecognition;
    return { starts, restore: () => { w.SpeechRecognition = previous; } };
  }

  const notice = () => screen.queryByText(/transcription is off on this phone/i);

  it("does not start the engine, tells the member once, and tells the room it is not covered", async () => {
    const restoreUa = onAnIphone();
    const { starts, restore } = withRecognizer(false);
    try {
      await enterCall();
      await flush(200, 4);
      expect(starts).toEqual([]);
      expect(notice()).toBeInTheDocument();
      expect(notice()!.textContent).toContain("still be heard");
      const srClaims = sent
        .map((m) => (m as { payload?: { type?: string; transcribing?: boolean } }).payload)
        .filter((p) => p?.type === "sr");
      expect(srClaims[srClaims.length - 1]!.transcribing).toBe(false);
    } finally {
      restore();
      restoreUa();
    }
  });

  it("runs as on a laptop when the engine follows the call's track", async () => {
    const restoreUa = onAnIphone();
    const { starts, restore } = withRecognizer(true);
    try {
      await enterCall();
      await flush(200, 4);
      expect(starts.length).toBeGreaterThan(0);
      expect(notice()).not.toBeInTheDocument();
    } finally {
      restore();
      restoreUa();
    }
  });
});

describe("a camera switched off and left off", () => {
  // "Off" used to disable the track and leave the device open: light on,
  // capture running. See camera-release.ts for the wait and why there is one.
  function withStoppableCamera() {
    const stops: string[] = [];
    let opened = 0;
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: async (constraints: { video?: unknown; audio?: unknown }) => {
          opened += 1;
          const id = `video-local-${opened}`;
          const camera = { ...fakeTrack("video", id), stop: () => { stops.push(id); } };
          return constraints.audio
            ? fakeStream([fakeTrack("audio"), camera])
            : fakeStream([camera]);
        },
        getDisplayMedia: async () => fakeStream([fakeTrack("video")]),
        enumerateDevices: async () => [
          { kind: "audioinput", deviceId: "default", groupId: "group-local", label: "Default - Built-in" },
          { kind: "videoinput", deviceId: "video-dev", groupId: "group-cam", label: "FaceTime HD" },
        ],
        addEventListener: () => {}, removeEventListener: () => {},
      },
    });
    return { stops, opens: () => opened };
  }

  const cameraButton = () => screen.getByRole("button", { name: /camera off|camera on/i });
  async function press() {
    await act(async () => { cameraButton().click(); await Promise.resolve(); });
    await flush(100, 4);
  }

  it("holds the device through a quick off-and-on, and releases it after the wait", async () => {
    joinChoice.cameraEnabled = true;
    const { stops, opens } = withStoppableCamera();
    await enterCall();
    const atJoin = opens();

    await press();                       // off
    await flush(3_000, 6);
    await press();                       // and straight back on
    await flush(15_000, 10);
    expect(stops).toEqual([]);
    expect(opens()).toBe(atJoin);        // nothing was reopened: the device was never let go

    await press();                       // off, and left off
    await flush(15_000, 10);
    expect(stops).toEqual(["video-local-1"]);

    await press();                       // on again: the device is reopened
    expect(opens()).toBe(atJoin + 1);
  });
});

describe("a headset plugged in mid-call", () => {
  // It used to appear in the picker and nothing else. See device-follow.ts.
  const laptop = [
    { kind: "audioinput", deviceId: "default", groupId: "group-local", label: "Default - Built-in" },
    { kind: "audioinput", deviceId: "builtin-mic", groupId: "group-local", label: "Built-in Microphone" },
  ];
  const headset = { kind: "audioinput", deviceId: "jabra-in", groupId: "group-jabra", label: "Jabra Evolve2" };

  function withPluggableDevices() {
    const listeners: Array<() => void> = [];
    const opened: Array<{ audio?: unknown; video?: unknown }> = [];
    let devices = laptop;
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: async (constraints: { audio?: unknown; video?: unknown }) => {
          opened.push(constraints);
          return fakeStream([fakeTrack("audio"), fakeTrack("video")]);
        },
        getDisplayMedia: async () => fakeStream([fakeTrack("video")]),
        enumerateDevices: async () => devices,
        addEventListener: (type: string, fn: () => void) => { if (type === "devicechange") listeners.push(fn); },
        removeEventListener: () => {},
      },
    });
    return {
      opened,
      plugIn: async () => {
        devices = [...laptop, headset];
        await act(async () => { listeners.forEach((fn) => fn()); await Promise.resolve(); });
        await flush(200, 4);
      },
    };
  }

  const micOpens = (opened: Array<{ audio?: unknown }>) =>
    opened.map((c) => c.audio).filter((a): a is { deviceId?: { exact?: string } } => typeof a === "object" && a !== null);

  it("moves the microphone to it, says so, and offers the way back", async () => {
    const { opened, plugIn } = withPluggableDevices();
    await enterCall();
    const before = micOpens(opened).length;

    await plugIn();
    const after = micOpens(opened);
    expect(after.length).toBe(before + 1);
    expect(after[after.length - 1].deviceId).toEqual({ exact: "jabra-in" });
    const notice = screen.getByText(/your microphone moved to jabra evolve2/i);
    expect(notice).toBeInTheDocument();

    // Undo reopens the device the call was on — by the id the join settled
    // on, which is what the picker shows — and the notice goes.
    await act(async () => { screen.getByRole("button", { name: /^undo$/i }).click(); await Promise.resolve(); });
    await flush(100, 4);
    const undone = micOpens(opened);
    expect(undone.length).toBe(before + 2);
    expect(undone[undone.length - 1].deviceId).toEqual({ exact: "audio-dev" });
    expect(screen.queryByText(/moved to jabra/i)).not.toBeInTheDocument();
  });

  it("is not fooled by the device list merely being re-read", async () => {
    const { opened, plugIn } = withPluggableDevices();
    await enterCall();
    await plugIn();
    const after = micOpens(opened).length;
    // A second devicechange with the same list — the default moving, a
    // re-enumeration — plugs nothing in.
    await plugIn();
    expect(micOpens(opened).length).toBe(after);
  });
});
