import assert from "node:assert/strict";
import { test } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { QuotaPace } from "../quota-pace.ts";
import { alignQuotaFooter, fitQuotaFooter } from "../quota-footer.ts";
import { codexMetrics, type Metric } from "../usage-adapters.ts";

const HOUR = 3_600_000;
const now = Date.parse("2030-01-01T00:00:00Z");
const plan = (remaining: number, key = "weekly", reset = now + 3 * HOUR): Metric => ({
  label: key, kind: "plan", windowKey: key, unit: "%", remaining, reset,
});
const snapshot = (...metrics: Metric[]) => ({ source: "account", at: now, metrics });

function samples(pace: QuotaPace, rate: number, last: Metric, source = "account") {
  for (const minutes of [2, 1, 0]) pace.observe(source, [{ ...last, remaining: last.remaining! + rate * minutes / 60 }], now - minutes * 60_000);
}

test("identical remaining percentages can land in all three pace bands", () => {
  for (const [rate, tone] of [[8, "neutral"], [16, "warning"], [30, "danger"]] as const) {
    const pace = new QuotaPace();
    const latest = plan(40);
    samples(pace, rate, latest);
    assert.deepEqual(pace.display([snapshot(latest)], now), {
      remaining: 40, tone, ...(tone !== "neutral" ? { countdown: "3h" } : {}),
    });
  }
});

test("at least three spaced readings; short bursts and backend changes do not imply a rate", () => {
  const pace = new QuotaPace();
  pace.observe("account", [plan(90)], now - 120_000);
  pace.observe("account", [plan(40)], now);
  assert.deepEqual(pace.display([snapshot(plan(40))], now), { remaining: 40, tone: "neutral" });
  assert.deepEqual(pace.display([snapshot(plan(18))], now), { remaining: 18, tone: "warning", countdown: "3h" });
  const clean = new QuotaPace();
  samples(clean, 30, plan(40), "other");
  assert.equal(clean.display([snapshot(plan(40))], now)?.tone, "neutral");
});

test("history resets on a changed reset timestamp, a quota increase, or an observation gap", () => {
  for (const [next, time] of [[plan(40, "weekly", now + 4 * HOUR), now + 1000],
    [plan(41), now + 1000], [plan(40), now + 6 * 60_000]] as const) {
    const pace = new QuotaPace();
    samples(pace, 30, plan(40));
    assert.equal(pace.display([snapshot(plan(40))], now)?.tone, "danger");
    pace.observe("account", [next], time);
    assert.equal(pace.display([snapshot(next)], time)?.tone, "neutral");
  }
});

test("on pace can stay neutral above 80% once measured", () => {
  const pace = new QuotaPace();
  samples(pace, 1, plan(18));
  assert.deepEqual(pace.display([snapshot(plan(18))], now), { remaining: 18, tone: "neutral" });
});

test("largest projected shortfall wins, then exhausted takes precedence; expired isn't zero", () => {
  const pace = new QuotaPace();
  const short = plan(20, "5h", now + HOUR);
  const week = plan(40, "7d", now + 3 * HOUR);
  samples(pace, 40, short);
  samples(pace, 30, week);
  assert.equal(pace.display([snapshot(short, week)], now)?.remaining, 40);
  assert.equal(pace.display([snapshot({ ...short, remaining: 0 }, week)], now)?.remaining, 0);
  assert.equal(pace.display([snapshot({ ...short, reset: now })], now), undefined);
});

test("only the known Codex plan can drive pacing, and reported reset credits are read-only", () => {
  const window = (usedPercent: number) => ({ usedPercent, windowDurationMins: 300, resetsAt: now / 1000 + 3600 });
  const metrics = codexMetrics({ rateLimitsByLimitId: { codex: { primary: window(82) }, unrelated: { primary: window(100) } },
    rateLimitResetCredits: { availableCount: 2 } });
  const pace = new QuotaPace();
  assert.deepEqual(pace.display([snapshot(...metrics)], now), { remaining: 18, tone: "warning", countdown: "1h", manualResets: 2 });
  assert.equal(pace.display([snapshot(...metrics.filter(metric => metric.label !== "Plan codex 5h"))], now), undefined);
  assert.equal(pace.display([snapshot(...metrics.map(metric => metric.kind === "manual-resets" ? { ...metric, remaining: 0 } : metric))], now)?.manualResets, undefined);
});

const plain = (value: string) => value.replace(/\x1b\[[\d;]*m/g, "");

test("right-aligned quota keeps the left label even on narrow terminals", () => {
  const quota = { remaining: 18, tone: "warning", countdown: "1d8h", manualResets: 2 } as const;
  const full = fitQuotaFooter(quota, 64);
  assert.match(plain(full), /2 manual resets +Quota 18% left +↻ 1d8h$/);
  const row = alignQuotaFooter("model · context", full, 64, 2);
  assert.equal(visibleWidth(row), 64);
  assert.match(plain(row), /^model · context +2 manual resets +Quota 18% left +↻ 1d8h {2}$/);
  assert.match(plain(fitQuotaFooter(quota, 17)), /^ 18% left +↻ 1d8h$/);
  assert.equal(plain(fitQuotaFooter(quota, 10)), " 18% left ");
  assert.equal(fitQuotaFooter(quota, 9), "");
  assert.equal(alignQuotaFooter("", "", 0, 0), "");
});

test("tiny positive quota is distinct from exhaustion", () => {
  const pace = new QuotaPace();
  for (const [remaining, label] of [[0, "0%"], [0.01, "<0.1%"], [12.345, "12.3%"], [100, "100%"]] as const) {
    const quota = pace.display([snapshot(plan(remaining))], now)!;
    assert.ok(plain(fitQuotaFooter(quota, 64)).startsWith(` Quota ${label} left `));
  }
});
