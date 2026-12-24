import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export const plans = { Lite: [1200, 9000, 18000], Pro: [6000, 45000, 90000] };
export const hour = 3600000,
  week = 168 * hour;
export type Calibration = {
  at: number;
  plan: keyof typeof plans;
  left: number[];
  weekly: number;
  monthly: number;
};
type State = Calibration & {
  tick: number;
  anchor: number;
  blocked: boolean;
  generation: number[];
};
const local = (time: number) => new Date(time + 8 * hour);
function nextMonth(time: number, anchor: number) {
  const d = local(time);
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + 1);
  const end = new Date(d);
  end.setUTCMonth(end.getUTCMonth() + 1, 0);
  d.setUTCDate(Math.min(anchor, end.getUTCDate()));
  return +d - 8 * hour;
}
function initial(c: Calibration): State {
  if (
    !Object.hasOwn(plans, c.plan) ||
    ![c.at, c.weekly, c.monthly].every(
      (n) => Number.isSafeInteger(n) && n > 0 && n < 8e15,
    ) ||
    c.weekly <= c.at ||
    c.monthly <= c.at ||
    !Array.isArray(c.left) ||
    c.left.length !== 3 ||
    c.left.some((n, i) => !Number.isInteger(n) || n < 0 || n > plans[c.plan][i])
  )
    throw Error("请检查套餐、余量和重置时间");
  return {
    ...c,
    tick: Math.floor(c.at / hour),
    anchor: local(c.monthly).getUTCDate(),
    blocked: false,
    generation: [0, 0, 0],
  };
}
function advance(s: State, now: number) {
  const [h, w, m] = plans[s.plan],
    tick = Math.floor(now / hour);
  if (tick > s.tick) {
    s.left[0] = Math.min(h, s.left[0] + ((tick - s.tick) * h) / 5);
    if (s.left[0] === h) s.generation[0]++;
    s.tick = tick;
  }
  if (now >= s.weekly) {
    s.generation[1]++;
    s.left[1] = w;
    s.weekly += week * (1 + Math.floor((now - s.weekly) / week));
  }
  while (now >= s.monthly) {
    s.generation[2]++;
    s.left[2] = m;
    s.monthly = nextMonth(s.monthly, s.anchor);
  }
}
const nextHour = (s: State) => (s.tick + 1) * hour;

export function recovery(s: State) {
  return Math.max(
    ...[nextHour(s), s.weekly, s.monthly].filter((_, i) => s.left[i] === 0),
    0,
  );
}
export class Ledger {
  db: Database;
  constructor(
    file: string,
    private clock = Date.now,
  ) {
    if (file !== ":memory:")
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    this.db = new Database(file, { create: true });
    this.db.exec(
      "PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS ledger(id INTEGER PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE IF NOT EXISTS calibrations(at INTEGER PRIMARY KEY, data TEXT NOT NULL); PRAGMA user_version=1",
    );
  }
  private update<T>(fn: (s: State) => T, c?: Calibration): T {
    return this.db
      .transaction(() => {
        const row = this.db
          .query("SELECT data FROM ledger WHERE id=1")
          .get() as { data: string } | null;
        let state: State | undefined = row ? JSON.parse(row.data) : undefined;
        if (c && (!state || c.at > state.at)) {
          state = initial(c);
          this.db.run("INSERT INTO calibrations VALUES (?,?)", [
            c.at,
            JSON.stringify(state),
          ]);
        }
        if (!state) throw Error("请先在腾讯套餐校准页面设置余量");
        state.generation ??= [0, 0, 0];
        advance(state, this.clock());
        const before = row?.data;
        const result = fn(state);
        if (JSON.stringify(state) === before) return result;
        this.db.run("INSERT OR REPLACE INTO ledger VALUES (1,?)", [
          JSON.stringify(state),
        ]);
        return result;
      })
      .immediate();
  }
  read(c?: Calibration) {
    return this.update((s) => s, c);
  }
  reserve(c?: Calibration) {
    return this.update((s) => {
      if (s.blocked || s.left.includes(0))
        return { ok: false as const, until: recovery(s), blocked: s.blocked };
      s.left = s.left.map((n) => n - 1);
      return { ok: true as const, state: s };
    }, c);
  }
  // The receipt belongs only to its original calibration and reset periods.
  reject(receipt: State, exhausted?: number) {
    this.update((s) => {
      if (receipt.at !== s.at) return;

      for (let i = 0; i < 3; i++) {
        if (receipt.generation[i] !== s.generation[i]) continue;
        if (i === exhausted) {
          s.left[i] = 0;
          s.generation[i]++;
        } else s.left[i] = Math.min(plans[s.plan][i], s.left[i] + 1);
      }
      if (exhausted === -1) s.blocked = true;
    });
  }
}
export function report(s: State, free: boolean) {
  const names = ["5 hours", "Weekly", "Monthly"];
  const capacity = plans[s.plan][0];
  const refill = capacity / 5;
  const gain = Math.min(refill, capacity - s.left[0]);
  const next = nextHour(s);
  // Magpie clears cached usage at resetsAt. A partial refill is not a reset.
  const hoursToFull = Math.max(1, Math.ceil((capacity - s.left[0]) / refill));
  const fullAt = next + (hoursToFull - 1) * hour;
  const time = local(next).toISOString().slice(11, 16);
  const hint = gain
    ? ` · 北京时间 ${time} 预计补充 ${gain} 次，至 ${s.left[0] + gain} 次`
    : ` · 已满，北京时间 ${time} 可补充上限 ${refill} 次`;
  return {
    plan: "Tencent Coding Plan · " + s.plan,
    windows: plans[s.plan].map((limit, i) => {
      const amount = s.blocked ? limit : limit - s.left[i];
      return {
        name: names[i],
        amount,
        limit,
        used: (100 * amount) / limit,
        unit: "requests",
        free,
        ...(i === 0
          ? {
              span: 18000,
              // Only capacity displaced by the refill is worth spending before
              // the boundary. Magpie subtracts outlasts from remaining units.
              ...(!s.blocked && {
                resetsAt: new Date(fullAt).toISOString(),
                outlasts: Math.min(s.left[0], capacity - refill),
              }),
            }
          : i === 1
            ? { span: 604800, resetsAt: new Date(s.weekly).toISOString() }
            : { resetsAt: new Date(s.monthly).toISOString() }),
        display: s.blocked
          ? "套餐耗尽，请校准"
          : "估算剩余 " +
            s.left[i] +
            " / " +
            limit +
            " 次" +
            (i === 0 ? hint : ""),
      };
    }),
  };
}
