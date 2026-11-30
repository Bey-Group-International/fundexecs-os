/**
 * A report is written from the transcript the host has corrected.
 *
 * Renamed speakers and fixed lines used to reach the panel, the exports and the
 * clip page and never the report, so a host who put "Dana" on "Speaker 2" and
 * regenerated got a summary and action items about Speaker 2. What is STORED
 * stays as it was heard, because the next regenerate merges against it.
 */
const analysisMock = jest.fn();
const overlayMock = jest.fn();
const inserted: Array<Record<string, unknown>> = [];

jest.mock("@/lib/meetings/crm-activity.server", () => ({ recordMeetingOnTimelines: async () => ({ written: 0, failed: false }) }));
jest.mock("@/lib/meetings/report-analysis", () => ({ generateMeetingReport: (...a: unknown[]) => analysisMock(...a) }));
jest.mock("@/lib/meetings/chat-for-report.server", () => ({ loadChatForReport: async () => "" }));
jest.mock("@/lib/meetings/meeting-brief.server", () => ({ loadMeetingBrief: async () => null }));
jest.mock("@/lib/meetings/notetaker.server", () => ({ loadNotetakerForReport: async () => ({ text: "", glossary: [] }) }));
jest.mock("@/lib/meetings/report-roles.server", () => ({ loadReportRoles: async () => ({ host: null, recipients: [] }) }));
jest.mock("@/lib/meetings/recipients.server", () => ({ loadPresentPeople: async () => [] }));
jest.mock("@/lib/meetings/directory.server", () => ({ loadOrgDirectory: async () => [] }));
jest.mock("@/lib/meetings/action-items.server", () => ({ createActionItemTasks: async () => [] }));
jest.mock("@/lib/meetings/transcript-tools.server", () => ({ loadOverlay: (...a: unknown[]) => overlayMock(...a) }));
jest.mock("@/lib/meetings/transcript-quality", () => ({
  transcriptQuality: () => ({ verdict: "ok" }),
  qualityPreamble: () => "",
  transcriptForModel: (t: string) => t,
  meanRowConfidence: () => null,
}));

import { generateReportFromStoredTranscript, type ReportableMeeting } from "./report-generation.server";
import { overlayFrom } from "./transcript-tools";

const ROWS = [
  { id: "l1", speaker: "Speaker 2", text: "The fund is at forty million.", ts: "2026-11-10T10:05:00Z", confidence: 0.9, overlapped: false },
  { id: "l2", speaker: "Speaker 1", text: "Great.", ts: "2026-11-10T10:06:00Z", confidence: 0.9, overlapped: false },
];

function fakeSupabase() {
  const chain = (table: string): Record<string, unknown> => {
    const q: Record<string, unknown> = {};
    for (const m of ["select", "eq", "order", "limit", "update"]) q[m] = () => q;
    q.insert = (row: Record<string, unknown>) => (inserted.push(row), q);
    q.maybeSingle = async () => ({ data: null, error: null });
    q.single = async () => ({ data: { summary: "x", key_points: [], action_items: [], analysis: {} }, error: null });
    q.range = async () => ({ data: table === "live_meeting_transcripts" ? ROWS : [], error: null });
    q.then = (resolve: (v: unknown) => unknown) => resolve({ data: [], error: null });
    return q;
  };
  return { from: (table: string) => chain(table) } as never;
}

const MEETING: ReportableMeeting = {
  id: "m1", title: "LP call", host_id: "h", organization_id: "o", attendees: [],
  status: "ended", started_at: "2026-11-10T10:00:00Z", ended_at: "2026-11-10T10:30:00Z",
};

beforeEach(() => {
  jest.clearAllMocks();
  inserted.length = 0;
  analysisMock.mockResolvedValue({ summary: "Fund is at forty-four million.", key_points: [], action_items: [], decisions: [], follow_up_draft: "" });
  overlayMock.mockResolvedValue(overlayFrom(
    [{ original: "Speaker 2", display: "Dana Whitfield" }],
    [{ line_id: "l1", text: "The fund is at forty-four million." }],
  ));
});

const run = () => generateReportFromStoredTranscript(fakeSupabase(), { meeting: MEETING, hostEmail: null, client: null, model: "m" });

it("gives the model the host's names and corrections", async () => {
  await run();
  const sent = analysisMock.mock.calls[0][2] as { transcript: string; participants: string[] };
  expect(sent.transcript).toContain("Dana Whitfield: The fund is at forty-four million.");
  expect(sent.transcript).not.toContain("Speaker 2");
  expect(sent.transcript).not.toContain("forty million");
  expect(sent.participants).toContain("Dana Whitfield");
});

it("stores the transcript as it was heard, so the next regenerate can still merge against it", async () => {
  await run();
  const stored = String(inserted.find((r) => "full_transcript" in r)?.full_transcript);
  expect(stored).toContain("Speaker 2: The fund is at forty million.");
  expect(stored).not.toContain("Dana");
});

it("reads the overlay for this meeting", async () => {
  await run();
  expect(overlayMock.mock.calls[0][1]).toBe("m1");
});

it("is unchanged for a meeting with no names or corrections", async () => {
  overlayMock.mockResolvedValue(overlayFrom([], []));
  await run();
  expect((analysisMock.mock.calls[0][2] as { transcript: string }).transcript).toContain("Speaker 2: The fund is at forty million.");
});
