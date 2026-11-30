const hostMock = jest.fn();
const calls: Array<[string, unknown[]]> = [];
let selected: Array<{ id: string }> = [];
jest.mock("../host.server", () => ({ requireMeetingHost: () => hostMock() }));

import { NextRequest } from "next/server";
import { POST } from "./route";

beforeEach(() => {
  calls.length = 0;
  const q: Record<string, unknown> = {};
  for (const m of ["update", "eq", "in", "is"]) q[m] = (...a: unknown[]) => (calls.push([m, a]), q);
  selected = [{ id: "s1" }];
  q.select = async () => ({ data: selected, error: null });
  hostMock.mockResolvedValue({ ok: true, db: { from: () => q } });
});

const post = (body: unknown) => new NextRequest("http://localhost/x", { method: "POST", body: JSON.stringify(body) });

it("cancels only this meeting's scheduled sends", async () => {
  const body = await (await POST(post({}), { params: Promise.resolve({ id: "m1" }) })).json();
  expect(body.cancelled).toBe(1);
  expect(calls).toContainEqual(["eq", ["meeting_id", "m1"]]);
  expect(calls).toContainEqual(["eq", ["status", "scheduled"]]);
  expect(calls.find(([m]) => m === "in")).toBeUndefined();
});

it("cancels just the ones named", async () => {
  await POST(post({ ids: ["s1", 5] }), { params: Promise.resolve({ id: "m1" }) });
  expect(calls).toContainEqual(["in", ["id", ["s1"]]]);
});

it("leaves a send the sweep has already claimed alone", async () => {
  // A claimed row has `sent_at` set; it is on its way and cannot be cancelled.
  await POST(post({}), { params: Promise.resolve({ id: "m1" }) });
  expect(calls).toContainEqual(["is", ["sent_at", null]]);
});

it("says how many it could not cancel, so the panel does not claim success", async () => {
  selected = [{ id: "s1" }];
  const body = await (await POST(post({ ids: ["s1", "s2", "s3"] }), { params: Promise.resolve({ id: "m1" }) })).json();
  expect(body).toEqual({ cancelled: 1, notCancelled: 2 });
});

it("reports no shortfall when everything asked for was cancelled", async () => {
  const body = await (await POST(post({ ids: ["s1"] }), { params: Promise.resolve({ id: "m1" }) })).json();
  expect(body).toEqual({ cancelled: 1 });
});
