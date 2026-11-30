/** The duplicate guard's read: who this meeting's follow-up just went, or was just scheduled, to. */
import { DUPLICATE_WINDOW_MS, recentlyHandled } from "./follow-up-sends.server";

type Call = [string, unknown[]];

function fakeDb(result: { data: unknown; error: unknown } | "throws") {
  const calls: Call[] = [];
  const q: Record<string, unknown> = {};
  for (const m of ["select", "eq", "in", "gte"]) q[m] = (...a: unknown[]) => (calls.push([m, a]), q);
  q.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
    result === "throws" ? reject(new Error("network")) : resolve(result);
  return { db: { from: () => q }, calls };
}

const NOW = Date.parse("2026-11-10T12:00:00Z");

it("returns the lowercased addresses of sent and scheduled rows from the last two minutes", async () => {
  const { db, calls } = fakeDb({ data: [{ email: "Ana@X.com " }, { email: "tom@lp.test" }], error: null });
  const got = await recentlyHandled(db, "m1", NOW);
  expect([...got].sort()).toEqual(["ana@x.com", "tom@lp.test"]);
  expect(calls).toContainEqual(["eq", ["meeting_id", "m1"]]);
  // A failed or cancelled row must NOT count: a retry after a failure has to go.
  expect(calls).toContainEqual(["in", ["status", ["sent", "scheduled"]]]);
  expect(calls).toContainEqual(["gte", ["created_at", new Date(NOW - DUPLICATE_WINDOW_MS).toISOString()]]);
});

it("fails open on a read error, because the guard must never be the reason a send is lost", async () => {
  expect((await recentlyHandled(fakeDb({ data: null, error: { message: "boom" } }).db, "m1", NOW)).size).toBe(0);
});

it("fails open when the read throws", async () => {
  expect((await recentlyHandled(fakeDb("throws").db, "m1", NOW)).size).toBe(0);
});

it("ignores rows with no address", async () => {
  expect((await recentlyHandled(fakeDb({ data: [{ email: null }, {}], error: null }).db, "m1", NOW)).size).toBe(0);
});
