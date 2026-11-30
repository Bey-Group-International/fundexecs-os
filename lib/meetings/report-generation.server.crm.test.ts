/**
 * Every path that writes a report files the meeting on the CRM timeline.
 *
 * The entry used to be written only by the first-report route, so a regenerate,
 * the retry of a failed report and the sweep that closes a stale meeting all left
 * the timeline without it. These run the real generator against a fake database,
 * with the model and the loaders stubbed out, and look only at the CRM call.
 */
const recordMock = jest.fn();
const analysisMock = jest.fn();

jest.mock("@/lib/meetings/crm-activity.server", () => ({ recordMeetingOnTimelines: (...a: unknown[]) => recordMock(...a) }));
jest.mock("@/lib/meetings/report-analysis", () => ({ generateMeetingReport: (...a: unknown[]) => analysisMock(...a) }));
jest.mock("@/lib/meetings/chat-for-report.server", () => ({ loadChatForReport: async () => "" }));
jest.mock("@/lib/meetings/meeting-brief.server", () => ({ loadMeetingBrief: async () => null }));
jest.mock("@/lib/meetings/notetaker.server", () => ({ loadNotetakerForReport: async () => ({ text: "", glossary: [] }) }));
jest.mock("@/lib/meetings/report-roles.server", () => ({ loadReportRoles: async () => ({ host: null, recipients: [] }) }));
jest.mock("@/lib/meetings/recipients.server", () => ({ loadPresentPeople: async () => [] }));
jest.mock("@/lib/meetings/directory.server", () => ({ loadOrgDirectory: async () => [] }));
jest.mock("@/lib/meetings/action-items.server", () => ({ createActionItemTasks: async () => [] }));

let verdict: "ok" | "silent" = "ok";
jest.mock("@/lib/meetings/transcript-quality", () => ({
  transcriptQuality: () => ({ verdict }),
  qualityPreamble: () => "",
  transcriptForModel: (t: string) => t,
  meanRowConfidence: () => null,
}));

import { generateReportFromStoredTranscript, type ReportableMeeting } from "./report-generation.server";

const ROWS = [{ speaker: "Ana", text: "We agreed to close on Friday.", ts: "2026-11-10T10:05:00Z", confidence: 0.9, overlapped: false }];

/** Every method returns the same chain; the terminal ones answer by table. */
function fakeSupabase() {
  const chain = (table: string): Record<string, unknown> => {
    const q: Record<string, unknown> = {};
    for (const m of ["select", "eq", "order", "limit", "insert", "update"]) q[m] = () => q;
    q.maybeSingle = async () => ({ data: null, error: null });
    q.single = async () => ({
      data: { summary: "Closing Friday.", key_points: [], action_items: [], analysis: {} },
      error: null,
    });
    q.range = async () => ({ data: table === "live_meeting_transcripts" ? ROWS : [], error: null });
    q.then = (resolve: (v: unknown) => unknown) => resolve({ data: [], error: null });
    return q;
  };
  return { from: (table: string) => chain(table) } as never;
}

const MEETING: ReportableMeeting = {
  id: "m1",
  title: "Dunbar LP call",
  host_id: "host-1",
  organization_id: "org-1",
  attendees: [{ name: "Ana", email: "ana@lp.test" }],
  status: "ended",
  started_at: "2026-11-10T10:00:00Z",
  ended_at: "2026-11-10T10:30:00Z",
  room_code: "abc-def",
  scheduled_at: "2026-11-10T10:00:00Z",
};

beforeEach(() => {
  jest.clearAllMocks();
  verdict = "ok";
  analysisMock.mockResolvedValue({ summary: "Closing Friday.", key_points: [], action_items: [], decisions: ["Close on Friday"], follow_up_draft: "" });
});

const run = (meeting: ReportableMeeting = MEETING) =>
  generateReportFromStoredTranscript(fakeSupabase(), { meeting, hostEmail: "host@fund.test", client: null, model: "m" });

it("files the meeting on the CRM timeline with the new report", async () => {
  const outcome = await run();
  expect(outcome.kind).toBe("written");
  expect(recordMock).toHaveBeenCalledTimes(1);
  expect(recordMock.mock.calls[0][1]).toMatchObject({
    actorId: "host-1",
    endedAt: "2026-11-10T10:30:00Z",
    durationMinutes: 30,
    report: { summary: "Closing Friday.", decisions: ["Close on Friday"] },
    meeting: { id: "m1", organizationId: "org-1", roomCode: "abc-def", hostEmail: "host@fund.test" },
  });
});

it("files it with no report when the meeting was too quiet to summarise", async () => {
  verdict = "silent";
  const outcome = await run();
  expect(outcome.kind).toBe("unsummarised");
  expect(recordMock).toHaveBeenCalledTimes(1);
  expect(recordMock.mock.calls[0][1].report).toBeNull();
});

it("writes nothing for a meeting with no organisation, which has no CRM", async () => {
  await run({ ...MEETING, organization_id: null });
  expect(recordMock).not.toHaveBeenCalled();
});

it("does not lose the report if the timeline write fails", async () => {
  // recordMeetingOnTimelines never throws by contract; a rejection must still not cost the report.
  recordMock.mockRejectedValueOnce(new Error("crm down"));
  const spy = jest.spyOn(console, "error").mockImplementation(() => {});
  const outcome = await run();
  spy.mockRestore();
  expect(outcome.kind).toBe("written");
});
