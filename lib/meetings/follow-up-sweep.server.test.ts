/** The follow-up sweep: scheduled sends, nudges and chases, against a fake database. */
const sendEmailMock = jest.fn();
const mailboxMock = jest.fn();
const mandateMock = jest.fn();
const taskMock = jest.fn();
const threadsMock = jest.fn();

jest.mock("@/lib/email", () => ({ sendEmail: (...a: unknown[]) => sendEmailMock(...a) }));
jest.mock("@/lib/meetings/mailbox.server", () => ({ mailboxFor: (...a: unknown[]) => mailboxMock(...a) }));
jest.mock("@/lib/mandates", () => ({ getActiveMandateForOrg: (...a: unknown[]) => mandateMock(...a) }));
jest.mock("@/lib/team-tasks", () => ({ createTeamTask: (...a: unknown[]) => taskMock(...a) }));
jest.mock("@/lib/meetings/follow-up-threads.server", () => ({ recordFollowUpThreads: (...a: unknown[]) => threadsMock(...a) }));

import { runFollowUpSweep } from "./follow-up-sweep.server";

type Update = { table: string; patch: Record<string, unknown>; id?: unknown };
type Filter = [op: string, col: string, val: unknown];
type Row = Record<string, unknown>;

/** The filters the sweep uses, applied the way Postgres applies them (null never matches a comparison). */
function matches(rows: Row[], filters: Filter[]): Row[] {
  return rows.filter((r) =>
    filters.every(([op, col, val]) => {
      const v = r[col];
      if (op === "eq") return v === val;
      if (op === "in") return (val as unknown[]).includes(v);
      if (op === "is") return val === null ? v == null : v === val;
      if (op === "not-null") return v != null;
      if (op === "lte") return v != null && (v as string | number) <= (val as string | number);
      if (op === "lt") return v != null && (v as string | number) < (val as string | number);
      return true;
    }),
  );
}

/** Adds the filter methods both a read and an update take. */
function filterable<T extends Record<string, unknown>>(target: T, filters: Filter[]): T {
  const t = target as Record<string, unknown>;
  t.eq = (col: string, val: unknown) => (filters.push(["eq", col, val]), t);
  t.in = (col: string, val: unknown) => (filters.push(["in", col, val]), t);
  t.is = (col: string, val: unknown) => (filters.push(["is", col, val]), t);
  t.lte = (col: string, val: unknown) => (filters.push(["lte", col, val]), t);
  t.lt = (col: string, val: unknown) => (filters.push(["lt", col, val]), t);
  // `.not(col, "is", null)` is the only form the sweep uses.
  t.not = (col: string, op: string, val: unknown) => {
    if (op === "is" && val === null) filters.push(["not-null", col, null]);
    return t;
  };
  return target;
}

/**
 * A fake database whose updates really change its rows, so a claim one run makes
 * is what the next run reads. Updates are also logged, in order, in `updates`.
 */
function fakeDb(tables: Record<string, Row[]>) {
  const updates: Update[] = [];
  const db = {
    from(table: string) {
      const filters: Filter[] = [];
      const q: Record<string, unknown> = {};
      for (const m of ["select", "order", "limit"]) q[m] = () => q;
      filterable(q, filters);
      q.maybeSingle = async () => {
        const rows = matches(tables[table] ?? [], filters);
        const id = filters.find(([op, col]) => op === "eq" && col === "id")?.[2];
        return { data: rows.find((r) => r.id === id) ?? rows[0] ?? null, error: null };
      };
      q.then = (resolve: (v: unknown) => unknown) => resolve({ data: matches(tables[table] ?? [], filters), error: null });
      q.update = (patch: Record<string, unknown>) => {
        const uf: Filter[] = [];
        const u: Record<string, unknown> = {};
        let returning = false;
        filterable(u, uf);
        u.select = () => ((returning = true), u);
        u.then = (resolve: (v: unknown) => unknown) => {
          const rows = matches(tables[table] ?? [], uf);
          updates.push({ table, patch, id: uf.find(([op, col]) => op === "eq" && col === "id")?.[2] });
          rows.forEach((r) => Object.assign(r, patch));
          return resolve({ data: returning ? rows.map((r) => ({ id: r.id })) : null, error: null });
        };
        return u;
      };
      return q;
    },
  };
  return { db, updates };
}

const NOW = new Date("2026-11-10T12:00:00Z");
const base = {
  meeting_id: "m1", organization_id: "o1", created_by: "host", subject: "Follow-up: Dunbar", body: "Hi Ana",
  email: "ana@x.com", name: "Ana", scheduled_for: null, sent_at: null, error: null, nudge_after_days: null,
  nudged_at: null, replied_at: null, created_at: "2026-11-01T00:00:00Z",
};

beforeEach(() => {
  [sendEmailMock, mailboxMock, mandateMock, taskMock, threadsMock].forEach((m) => m.mockReset());
  sendEmailMock.mockResolvedValue({ ok: true });
  mailboxMock.mockResolvedValue({ ok: true, token: "t", email: "host@x.com", source: "member" });
  mandateMock.mockResolvedValue({ autoApprove: ["send_reply"], autonomyCeiling: 2 });
});

it("sends a scheduled follow-up whose time has come, and records it", async () => {
  const { db, updates } = fakeDb({
    live_meeting_followup_sends: [{ ...base, id: "s1", status: "scheduled", scheduled_for: "2026-11-10T11:00:00Z" }],
    principals: [{ id: "host", full_name: "Hana" }],
  });
  const stats = await runFollowUpSweep(db as never, { now: NOW });
  expect(stats.scheduledSent).toBe(1);
  expect(sendEmailMock).toHaveBeenCalledWith(expect.objectContaining({ to: { name: "Ana", email: "ana@x.com" }, subject: "Follow-up: Dunbar" }));
  expect(updates).toContainEqual(expect.objectContaining({ table: "live_meeting_followup_sends", id: "s1", patch: expect.objectContaining({ status: "sent" }) }));
  expect(updates).toContainEqual(expect.objectContaining({ table: "live_meetings", patch: { followup_status: "done" } }));
  expect(threadsMock).toHaveBeenCalled();
});

it("fails a scheduled send with no mailbox, saying why", async () => {
  mailboxMock.mockResolvedValue({ ok: false, problem: "not_connected" });
  const { db, updates } = fakeDb({ live_meeting_followup_sends: [{ ...base, id: "s1", status: "scheduled", scheduled_for: "2026-11-10T11:00:00Z" }] });
  const stats = await runFollowUpSweep(db as never, { now: NOW });
  expect(stats.scheduledFailed).toBe(1);
  expect(sendEmailMock).not.toHaveBeenCalled();
  expect(updates.find((u) => u.id === "s1")!.patch.status).toBe("failed");
});

it("does not send a scheduled follow-up once the firm requires approval", async () => {
  mandateMock.mockResolvedValue(undefined);
  const { db, updates } = fakeDb({ live_meeting_followup_sends: [{ ...base, id: "s1", status: "scheduled", scheduled_for: "2026-11-10T11:00:00Z" }] });
  await runFollowUpSweep(db as never, { now: NOW });
  expect(sendEmailMock).not.toHaveBeenCalled();
  expect(String(updates.find((u) => u.id === "s1")!.patch.error)).toMatch(/approves outbound email/);
});

it("nudges someone who has not replied, once", async () => {
  const { db, updates } = fakeDb({
    live_meeting_followup_sends: [{ ...base, id: "s2", status: "sent", sent_at: "2026-11-06T12:00:00Z", nudge_after_days: 3 }],
    inbox_threads: [],
    principals: [{ id: "host", full_name: "Hana" }],
  });
  const stats = await runFollowUpSweep(db as never, { now: NOW });
  expect(stats.nudged).toBe(1);
  expect(sendEmailMock).toHaveBeenCalledWith(expect.objectContaining({ subject: "Re: Follow-up: Dunbar" }));
  expect(updates.find((u) => u.id === "s2")!.patch.nudged_at).toBe(NOW.toISOString());
});

it("leaves someone who replied alone, and marks the reply", async () => {
  const { db, updates } = fakeDb({
    live_meeting_followup_sends: [{ ...base, id: "s2", status: "sent", sent_at: "2026-11-06T12:00:00Z", nudge_after_days: 3 }],
    inbox_threads: [{ id: "t1", counterparty_email: "Ana@X.com", counterparty_email_lower: "ana@x.com", meeting_id: "m1" }],
    inbox_messages: [{ thread_id: "t1", occurred_at: "2026-11-07T09:00:00Z", direction: "inbound" }],
  });
  const stats = await runFollowUpSweep(db as never, { now: NOW });
  expect(stats.nudged).toBe(0);
  expect(sendEmailMock).not.toHaveBeenCalled();
  expect(updates.find((u) => u.id === "s2")!.patch.replied_at).toBe("2026-11-07T09:00:00Z");
});

it("gives the host a task instead of nudging where sends need approval", async () => {
  mandateMock.mockResolvedValue(undefined);
  const { db } = fakeDb({
    live_meeting_followup_sends: [{ ...base, id: "s2", status: "sent", sent_at: "2026-11-06T12:00:00Z", nudge_after_days: 3 }],
    inbox_threads: [],
  });
  const stats = await runFollowUpSweep(db as never, { now: NOW });
  expect(stats.nudgeTasks).toBe(1);
  expect(taskMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ assignedTo: "host", meetingId: "m1" }));
  expect(sendEmailMock).not.toHaveBeenCalled();
});

it("chases an overdue action item with its owner", async () => {
  const { db, updates } = fakeDb({
    team_tasks: [{ id: "k1", organization_id: "o1", assigned_to: "u2", title: "Send the model", status: "pending", due_at: "2026-11-06T23:59:00Z", chased_at: null, chase_count: 0, meeting_id: "m1" }],
    principals: [{ id: "u2", full_name: "Ana Ruiz", email: "ana@fund.com" }],
    live_meetings: [{ id: "m1", title: "Dunbar", room_code: "abc-def" }],
  });
  const stats = await runFollowUpSweep(db as never, { now: NOW });
  expect(stats.chased).toBe(1);
  const call = sendEmailMock.mock.calls[0][0];
  expect(call.to.email).toBe("ana@fund.com");
  expect(call.subject).toBe("Overdue: Send the model");
  expect(call.htmlBody).toContain("/meetings/abc-def/report");
  expect(updates).toContainEqual(expect.objectContaining({ table: "team_tasks", id: "k1", patch: expect.objectContaining({ chase_count: 1 }) }));
});

describe("scheduled sends are claimed before they are sent", () => {
  const due = { ...base, id: "s1", status: "scheduled", scheduled_for: "2026-11-10T11:00:00Z" };

  it("does not send a row twice when the sweep runs again", async () => {
    const { db } = fakeDb({ live_meeting_followup_sends: [{ ...due }], principals: [{ id: "host", full_name: "Hana" }] });
    await runFollowUpSweep(db as never, { now: NOW });
    await runFollowUpSweep(db as never, { now: new Date(NOW.getTime() + 3_600_000) });
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
  });

  it("does not send a row a concurrent sweep has already claimed", async () => {
    // The other run has claimed it: `sent_at` is set and the status is still
    // scheduled. It is mid-send, not due.
    const { db } = fakeDb({ live_meeting_followup_sends: [{ ...due, sent_at: NOW.toISOString() }] });
    const stats = await runFollowUpSweep(db as never, { now: new Date(NOW.getTime() + 60_000) });
    expect(sendEmailMock).not.toHaveBeenCalled();
    expect(stats.scheduledSent + stats.scheduledFailed).toBe(0);
  });

  it("does not send a row cancelled after it was read", async () => {
    const rows = [{ ...due }];
    const { db } = fakeDb({ live_meeting_followup_sends: rows });
    // The host cancels in the gap between the sweep's read and its claim: the
    // claim is the first write, so that is where the cancel is slipped in.
    const realFrom = db.from.bind(db);
    db.from = ((table: string) => {
      const q = realFrom(table) as Record<string, unknown> & { update: (p: Record<string, unknown>) => unknown };
      const update = q.update;
      q.update = (patch: Record<string, unknown>) => {
        if (table === "live_meeting_followup_sends" && patch.sent_at && rows[0].status === "scheduled") rows[0].status = "cancelled";
        return update(patch);
      };
      return q;
    }) as never;
    await runFollowUpSweep(db as never, { now: NOW });
    expect(sendEmailMock).not.toHaveBeenCalled();
    expect(rows[0].status).toBe("cancelled");
  });

  it("never flips a cancelled row back to sent after the send", async () => {
    const rows = [{ ...due }];
    const { db } = fakeDb({ live_meeting_followup_sends: rows, principals: [{ id: "host", full_name: "Hana" }] });
    // Cancelled while the email is in flight. The claim keeps the real cancel
    // route from doing this, but the sweep's own write must not depend on that.
    sendEmailMock.mockImplementation(async () => {
      rows[0].status = "cancelled";
      return { ok: true };
    });
    await runFollowUpSweep(db as never, { now: NOW });
    expect(rows[0].status).toBe("cancelled");
  });

  it("fails a claim that was never settled instead of resending it", async () => {
    const stuck = { ...due, sent_at: "2026-11-10T10:00:00Z" };
    const { db } = fakeDb({ live_meeting_followup_sends: [stuck] });
    const stats = await runFollowUpSweep(db as never, { now: NOW });
    expect(sendEmailMock).not.toHaveBeenCalled();
    expect(stats.scheduledFailed).toBe(1);
    expect(stuck.status).toBe("failed");
    expect(stuck.sent_at).toBeNull();
    expect(String(stuck.error)).toMatch(/Interrupted/);
  });

  it("leaves a fresh claim alone while its run is still going", async () => {
    const live = { ...due, sent_at: new Date(NOW.getTime() - 5 * 60_000).toISOString() };
    const { db } = fakeDb({ live_meeting_followup_sends: [live] });
    await runFollowUpSweep(db as never, { now: NOW });
    expect(live.status).toBe("scheduled");
  });

  it("gives the claim back when the send fails", async () => {
    sendEmailMock.mockResolvedValue({ ok: false, detail: "Mailbox full" });
    const row = { ...due };
    const { db } = fakeDb({ live_meeting_followup_sends: [row], principals: [{ id: "host", full_name: "Hana" }] });
    await runFollowUpSweep(db as never, { now: NOW });
    expect(row.status).toBe("failed");
    expect(row.sent_at).toBeNull();
  });
});
