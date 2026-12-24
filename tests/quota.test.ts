import { test, expect } from "bun:test";
import {
  Ledger,
  hour,
  week,
  report,
  recovery,
  type Calibration,
} from "../src/quota";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const at = Date.parse("2026-12-18T00:00:00+08:00");
const c: Calibration = {
  at,
  plan: "Lite",
  left: [1200, 9000, 18000],
  weekly: at + 3 * 24 * hour,
  monthly: Date.parse("2027-01-07T00:00:00+08:00"),
};
test("350 calls debit three windows and refill only on Beijing hour boundaries", () => {
  let now = at;
  const l = new Ledger(":memory:", () => now);
  l.read(c);
  for (let i = 0; i < 350; i++) expect(l.reserve().ok).toBe(true);
  now += hour - 1;
  expect(l.read(c).left).toEqual([850, 8650, 17650]);
  now++;
  expect(l.read().left).toEqual([1090, 8650, 17650]);
  now -= 1000;
  l.read();
  now += 1000;
  expect(l.read().left[0]).toBe(1090);
  now += hour;
  expect(l.read().left[0]).toBe(1200);
  now = c.weekly;
  expect(l.read().left).toEqual([1200, 9000, 17650]);
  expect(l.read().weekly).toBe(c.weekly + week);
  now = c.monthly;
  expect(l.read().left).toEqual(c.left);
});
test("month anchor survives leap February and short months", () => {
  let now = at;
  const l = new Ledger(":memory:", () => now);
  l.read({ ...c, monthly: Date.parse("2028-01-31T16:00:00Z") - 8 * hour });
  now = Date.parse("2028-01-31T08:00:00Z");
  expect(new Date(l.read().monthly).toISOString()).toBe(
    "2028-02-29T08:00:00.000Z",
  );
  now += 30 * 24 * hour;
  expect(new Date(l.read().monthly).toISOString()).toBe(
    "2028-03-31T08:00:00.000Z",
  );
});
test("simultaneous exhaustion and Pro offline refill", () => {
  let now = at;
  const l = new Ledger(":memory:", () => now);
  const s = l.read({ ...c, plan: "Pro", left: [0, 0, 0] });
  expect(recovery(s)).toBe(c.monthly);
  now += 3 * hour;
  expect(l.read().left).toEqual([3600, 0, 0]);
  expect(l.reserve().ok).toBe(false);
  now = c.monthly;
  expect(l.read().left).toEqual([6000, 45000, 90000]);
  expect(
    report(l.read(), true).windows.every((w) => w.free && w.used === 0),
  ).toBe(true);
});
test("SQLite restart and competing connections cannot spend the last unit twice", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tc-"));
  try {
    const open = () => new Ledger(join(dir, "db"), () => at);
    const a = open(),
      b = open();
    a.read({ ...c, left: [1, 1, 1] });
    const results = await Promise.all(
      Array.from({ length: 10 }, async (_, i) => (i % 2 ? a : b).reserve()),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    a.db.close();
    b.db.close();
    const d = open();
    expect(d.read(c).left).toEqual([0, 0, 0]);
    d.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("calibration overrides outstanding requests, stale instructions and invalid data", () => {
  const l = new Ledger(":memory:", () => at + 10);
  expect(() => l.read()).toThrow();
  expect(() => l.read({ ...c, left: [1201, 1, 1] })).toThrow();
  l.read(c);
  const r = l.reserve();
  l.read({ ...c, at: at + 1, left: [10, 20, 30] });
  if (r.ok) l.reject(r.state);
  expect(l.read(c).left).toEqual([10, 20, 30]);
});
test("exhaustion retries at the next hour but cached usage resets only at full capacity", () => {
  let now = at;
  const l = new Ledger(":memory:", () => now);
  const empty = l.read({ ...c, left: [0, 77, 88] });
  expect(recovery(empty)).toBe(at + hour);
  expect(report(empty, false).windows[0].resetsAt).toBe(
    new Date(at + 5 * hour).toISOString(),
  );
  now += hour;
  const recovered = l.read();
  expect(recovered.left).toEqual([240, 77, 88]);
  expect(report(recovered, false).windows[0].resetsAt).toBe(
    new Date(at + 5 * hour).toISOString(),
  );
  expect(report(recovered, false).windows[0].used).toBe(80);
});
test("a late rejection cannot undo an explicit quota denial", () => {
  const l = new Ledger(":memory:", () => at);
  l.read(c);
  const a = l.reserve(),
    b = l.reserve();
  if (!a.ok || !b.ok) throw Error("reservation");
  l.reject(a.state, 1);
  l.reject(b.state);
  expect(l.read().left).toEqual([1200, 0, 18000]);
});
test("report partial refill, carryover and capacity without altering usage", () => {
  let now = at + hour / 2;
  const l = new Ledger(":memory:", () => now);
  l.read({ ...c, left: [850, 8650, 17650] });
  const read = () => report(l.read(), true).windows;
  const [short, weekly, monthly] = read();
  expect(short).toMatchObject({
    span: 18000,
    limit: 1200,
    amount: 350,
    free: true,
    outlasts: 850,
    resetsAt: new Date(at + 2 * hour).toISOString(),
  });
  expect(short.display).toContain("01:00 预计补充 240 次，至 1090 次");
  now += hour;
  expect(read()[0]).toMatchObject({ amount: 110, outlasts: 960 });
  expect(read()[0].display).toContain("02:00 预计补充 110 次，至 1200 次");
  now += hour;
  expect(read()[0]).toMatchObject({ amount: 0, outlasts: 960 });
  expect(read()[0].display).toContain("已满");
  expect(read().slice(1)).toEqual([weekly, monthly]);
});
test("Pro refill crosses Beijing midnight and cannot clear a manual block", () => {
  const now = at + 23.5 * hour;
  const l = new Ledger(":memory:", () => now);
  const s = l.read({ ...c, at: now, plan: "Pro", left: [5000, 1000, 2000] });
  const short = report(s, false).windows[0];
  expect(short).toMatchObject({ amount: 1000, outlasts: 4800, free: false });
  expect(short.display).toContain("00:00 预计补充 1000 次，至 6000 次");
  const ticket = l.reserve();
  if (!ticket.ok) throw Error("reservation");
  l.reject(ticket.state, -1);
  expect(report(l.read(), false).windows[0].resetsAt).toBeUndefined();
});

test("11:00 restores 240 of 300 Lite calls without resetting Magpie usage", () => {
  let now = at + 10.5 * hour;
  const l = new Ledger(":memory:", () => now);
  l.read(c);
  for (let i = 0; i < 300; i++) l.reserve();
  const short = () => report(l.read(), false).windows[0];
  const resetsAt = new Date(at + 12 * hour).toISOString();
  expect(short()).toMatchObject({ amount: 300, used: 25, resetsAt });
  expect(short().display).toContain("11:00 预计补充 240 次，至 1140 次");
  now = at + 11 * hour;
  expect(short()).toMatchObject({ amount: 60, used: 5, resetsAt });
  expect(l.read().left).toEqual([1140, 8700, 17700]);
  now += hour;
  expect(short().amount).toBe(0);
});
