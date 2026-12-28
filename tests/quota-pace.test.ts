import assert from "node:assert/strict";
import { test } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { QuotaPace } from "../quota-pace.ts";
import { alignQuotaFooter, fitQuotaFooter, fitQuotaRail } from "../quota-footer.ts";
import { ASCII_ICONS, NERD_ICONS } from "../icons.ts";
import { renderProgressPill } from "../pills.ts";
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

test("identical used percentages can land in all three pace bands", () => {
  for (const [rate, tone] of [[8, "neutral"], [16, "warning"], [30, "danger"]] as const) {
    const pace = new QuotaPace();
    const latest = plan(40);
    samples(pace, rate, latest);
    assert.deepEqual(pace.display([snapshot(latest)], now), {
      used: 60, tone, ...(tone !== "neutral" ? { countdown: "3h" } : {}),
    });
  }
});

test("at least three spaced readings; short bursts and backend changes do not imply a rate", () => {
  const pace = new QuotaPace();
  pace.observe("account", [plan(90)], now - 120_000);
  pace.observe("account", [plan(40)], now);
  assert.deepEqual(pace.display([snapshot(plan(40))], now), { used: 60, tone: "neutral" });
  assert.deepEqual(pace.display([snapshot(plan(18))], now), { used: 82, tone: "warning", countdown: "3h" });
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
  assert.deepEqual(pace.display([snapshot(plan(18))], now), { used: 82, tone: "neutral" });
});

test("largest projected shortfall wins, then exhausted takes precedence; expired isn't zero", () => {
  const pace = new QuotaPace();
  const short = plan(20, "5h", now + HOUR);
  const week = plan(40, "7d", now + 3 * HOUR);
  samples(pace, 40, short);
  samples(pace, 30, week);
  assert.equal(pace.display([snapshot(short, week)], now)?.used, 60);
  assert.equal(pace.display([snapshot({ ...short, remaining: 0 }, week)], now)?.used, 100);
  assert.equal(pace.display([snapshot({ ...short, reset: now })], now), undefined);
});

test("only the known Codex plan can drive pacing, and reported reset credits are read-only", () => {
  const window = (usedPercent: number) => ({ usedPercent, windowDurationMins: 300, resetsAt: now / 1000 + 3600 });
  const metrics = codexMetrics({ rateLimitsByLimitId: { codex: { primary: window(82) }, unrelated: { primary: window(100) } },
    rateLimitResetCredits: { availableCount: 2 } });
  const pace = new QuotaPace();
  assert.deepEqual(pace.display([snapshot(...metrics)], now), { used: 82, tone: "warning", countdown: "1h", manualResets: 2 });
  assert.equal(pace.display([snapshot(...metrics.filter(metric => metric.label !== "Plan codex 5h"))], now), undefined);
  assert.equal(pace.display([snapshot(...metrics.map(metric => metric.kind === "manual-resets" ? { ...metric, remaining: 0 } : metric))], now)?.manualResets, undefined);
});

test("right-aligned chip precedes the countdown, collapsing safely on narrow terminals", () => {
  const plain = (value: string) => value.replace(/\x1b\[[\d;]*m/g, "");
  const quota = { used: 82, tone: "warning", countdown: "1d8h", manualResets: 2 } as const;
  const full = fitQuotaFooter(quota, 64);
  assert.match(plain(full), /2 manual resets +82% used +↻ 1d8h$/);
  const row = alignQuotaFooter("model · context", full, 64, 2);
  assert.equal(visibleWidth(row), 64);
  assert.match(plain(row), /^model · context +2 manual resets +82% used +↻ 1d8h {2}$/);
  assert.match(plain(fitQuotaFooter(quota, 15)), /^ 82% +↻ 1d8h$/);
  assert.equal(plain(fitQuotaFooter(quota, 5)), " 82% ");
  assert.equal(fitQuotaFooter(quota, 4), "");
  assert.equal(alignQuotaFooter("", "", 0, 0), "");
});

test("context memory icon stays beside quota, with quota compacted or dropped first", () => {
  const quota = { used: 82, tone: "warning", countdown: "1d8h", manualResets: 2 } as const;
  for (const [icon, nerd] of [[ASCII_ICONS.context, false], [NERD_ICONS.context, true]] as const) {
    const context = renderProgressPill(`${icon} 272k`, 25, nerd);
    const width = visibleWidth(context);
    const wide = fitQuotaRail(quota, 64, context, " ");
    assert.equal(wide.includesContext, true);
    assert.ok(wide.content.includes(icon));
    assert.match(wide.content, /manual resets/);
    const narrow = fitQuotaRail(quota, width + 6, context, " ");
    assert.equal(narrow.includesContext, true);
    assert.equal(visibleWidth(narrow.content), width + 6);
    assert.ok(narrow.content.includes(icon));
    assert.match(narrow.content, /82%/);
    assert.deepEqual(fitQuotaRail(quota, width, context, " "), { content: context, includesContext: true });
    assert.equal(fitQuotaRail(quota, width - 1, context, " ").includesContext, false);
  }
});
