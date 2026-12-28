import type { Metric } from "./usage-adapters.ts";

const HOUR = 3_600_000;
const MIN_SPAN = 120_000;
const MIN_GAP = 30_000;
const SAMPLE_WINDOW = 15 * 60_000;
const MAX_GAP = 5 * 60_000;

export type QuotaTone = "neutral" | "warning" | "danger";
export type QuotaDisplay = { remaining: number; tone: QuotaTone; windowPeriod?: string; countdown?: string; manualResets?: number };
type Plan = Metric & { windowKey: string; remaining: number };
type Reading = { at: number; remaining: number };
type Window = { reset: number; latest: Reading; readings: Reading[] };

function isPlan(metric: Metric): metric is Plan {
  return metric.kind === "plan" && !!metric.windowKey && metric.remaining !== undefined;
}

function duration(ms: number): string {
  const minutes = Math.ceil(ms / 60_000);
  if (ms <= 60_000) return `${Math.ceil(ms / 1000)}s`;
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h${minutes % 60 ? `${minutes % 60}m` : ""}`;
  return `${Math.floor(minutes / 1440)}d${Math.floor(minutes / 60) % 24 ? `${Math.floor(minutes / 60) % 24}h` : ""}`;
}

/** In-memory history owned by one verified provider scope. Rendering never adds samples. */
export class QuotaPace {
  private windows = new Map<string, Window>();

  observe(source: string, metrics: readonly Metric[], at: number): void {
    for (const [key, window] of this.windows) {
      if (window.reset <= at || at - window.latest.at > SAMPLE_WINDOW) this.windows.delete(key);
    }
    for (const metric of metrics) {
      if (!isPlan(metric) || metric.reset === undefined || metric.reset <= at) continue;
      const key = JSON.stringify([source, metric.windowKey]);
      const latest = { at, remaining: metric.remaining };
      const window = this.windows.get(key);
      if (window && at <= window.latest.at) continue;
      if (!window || window.reset !== metric.reset || at - window.latest.at > MAX_GAP || metric.remaining > window.latest.remaining) {
        this.windows.set(key, { reset: metric.reset, latest, readings: [latest] });
        continue;
      }
      window.latest = latest;
      window.readings = window.readings.filter(reading => at - reading.at <= SAMPLE_WINDOW);
      const last = window.readings.at(-1);
      if (!last || at - last.at >= MIN_GAP) window.readings.push(latest);
    }
  }

  private burnRate(source: string, metric: Plan, now: number): number | undefined {
    const window = this.windows.get(JSON.stringify([source, metric.windowKey]));
    if (!window || window.reset !== metric.reset || now - window.latest.at >= MAX_GAP) return;
    const readings = window.readings.filter(reading => window.latest.at - reading.at <= SAMPLE_WINDOW);
    if (readings.length < 3) return;
    const first = readings[0]!;
    const interval = window.latest.at - first.at;
    if (interval < MIN_SPAN) return;
    return (first.remaining - window.latest.remaining) * HOUR / interval;
  }

  display(snapshots: Iterable<{ source: string; metrics: readonly Metric[]; at: number }>, now: number): QuotaDisplay | undefined {
    const candidates: { metric: Plan; tone: QuotaTone; shortfall: number }[] = [];
    let manualResets: number | undefined;
    const seen = new Set<string>();
    for (const snapshot of [...snapshots].sort((a, b) => b.at - a.at)) {
      for (const metric of snapshot.metrics) {
        if (metric.kind === "manual-resets") manualResets ??= metric.remaining;
        if (!isPlan(metric) || seen.has(metric.windowKey) || (metric.reset !== undefined && metric.reset <= now)) continue;
        seen.add(metric.windowKey);
        const time = metric.reset === undefined ? undefined : metric.reset - now;
        const rate = this.burnRate(snapshot.source, metric, now);
        const shortfall = time !== undefined && rate !== undefined && rate > 0
          ? Math.max(0, time - metric.remaining / rate * HOUR) : 0;
        const ratio = time !== undefined && rate !== undefined && metric.remaining > 0 ? rate * time / HOUR / metric.remaining : 0;
        const tone = metric.remaining === 0 || ratio >= 1.5 ? "danger"
          : ratio > 1 || ((rate === undefined || time === undefined) && metric.remaining <= 20) ? "warning" : "neutral";
        candidates.push({ metric, tone, shortfall });
      }
    }
    candidates.sort((a, b) => Number(b.metric.remaining === 0) - Number(a.metric.remaining === 0)
      || b.shortfall - a.shortfall
      || Number(b.tone !== "neutral") - Number(a.tone !== "neutral")
      || a.metric.remaining - b.metric.remaining
      || (a.metric.reset ?? Infinity) - (b.metric.reset ?? Infinity));
    const selected = candidates[0];
    if (!selected) return;
    const { metric, tone } = selected;
    return {
      remaining: metric.remaining, tone,
      ...(metric.windowPeriod ? { windowPeriod: metric.windowPeriod } : {}),
      ...(tone !== "neutral" && metric.reset !== undefined ? { countdown: duration(metric.reset - now) } : {}),
      ...(manualResets !== undefined && manualResets > 0 ? { manualResets } : {}),
    };
  }
}
