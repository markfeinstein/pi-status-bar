// Only normalized, explicitly reported values cross the adapter boundary.
export interface Metric {
  label: string;
  remaining?: number;
  unit?: string;
  reset?: number;
  detailsOnly?: boolean;
  kind?: "manual-resets" | "plan";
  windowKey?: string;
  windowPeriod?: string;
}

type RecordValue = Record<string, unknown>;
function record(value: unknown): RecordValue {
  return value && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : {};
}

function number(value: unknown): number | undefined {
  if (typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value)) value = Number(value);
  return typeof value === "number" && value >= 0 && value <= Number.MAX_SAFE_INTEGER ? value : undefined;
}

function count(value: unknown): number | undefined {
  const n = number(value);
  return Number.isSafeInteger(n) ? n : undefined;
}

function timestamp(value: unknown): number | undefined {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)) return;
  const day = value.slice(0, 10);
  const date = new Date(day);
  if (!Number.isFinite(date.getTime()) || !date.toISOString().startsWith(day)) return;
  const time = Date.parse(value);
  if (Number.isFinite(time)) return time;
}

function duration(value: unknown): number | undefined {
  if (typeof value !== "string" || !value || value.length > 64) return;
  const match = /^(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?(?:(\d+)ms)?$/.exec(value);
  if (!match) return;
  return number(match.slice(1).reduce((sum, n, i) => sum + Number(n ?? 0) * [86400000, 3600000, 60000, 1000, 1][i], 0));
}

function present(metrics: Metric[]): Metric[] {
  return metrics.filter(m => m.remaining !== undefined || m.reset !== undefined);
}

const rateNames = new Map([["requests", "req"], ["tokens", "tok"], ["input-tokens", "in tok"], ["output-tokens", "out tok"], ["project-tokens", "project tok"]]);

export function headerMetrics(headers: Record<string, string>, now: number): Metric[] {
  const fields = new Map<string, string>();
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (/^(x|anthropic)-ratelimit-/i.test(name) && typeof value === "string") fields.set(name.toLowerCase(), value.trim());
  }
  const result: Metric[] = [];
  for (const [name, label] of rateNames) {
    const prefix = `anthropic-ratelimit-${name}-`;
    result.push({ label: `API ${label}`, remaining: count(fields.get(prefix + "remaining")), reset: timestamp(fields.get(prefix + "reset")) });
    const raw = fields.get(`x-ratelimit-reset-${name}`);
    const ms = duration(raw);
    result.push({ label: `API ${label}`, remaining: count(fields.get(`x-ratelimit-remaining-${name}`)),
      reset: ms === undefined ? timestamp(raw) : now + ms });
  }
  return present(result);
}

// OpenAI Realtime format. Ordinary Responses usage/token events aren't quota.
export function streamMetrics(data: unknown, now: number): Metric[] | undefined {
  const event = record(data);
  if (event.type !== "rate_limits.updated" || !Array.isArray(event.rate_limits)) return;
  const metrics: Metric[] = [];
  for (const entry of event.rate_limits) {
    const item = record(entry);
    const label = typeof item.name === "string" && rateNames.get(item.name);
    if (!label) continue;
    const seconds = number(item.reset_seconds);
    metrics.push({ label: `API ${label}`, remaining: count(item.remaining), reset: seconds === undefined ? undefined : now + seconds * 1000 });
  }
  return present(metrics);
}

// Codex Responses sends these snapshots in-band, including over WebSocket.
export function codexStreamMetrics(data: unknown, now: number): Metric[] | undefined {
  const event = record(data);
  if (event.type !== "codex.rate_limits") return;
  const limits = record(event.rate_limits);
  const window = (value: unknown) => {
    const raw = record(value);
    const absolute = count(raw.reset_at);
    const relative = count(raw.reset_after_seconds);
    return {
      usedPercent: raw.used_percent,
      windowDurationMins: raw.window_minutes,
      resetsAt: absolute !== undefined && absolute > 0 ? absolute
        : relative !== undefined && relative <= 366 * 86400 ? Math.floor(now / 1000) + relative : undefined,
    };
  };
  const credits = record(event.credits);
  const metrics = codexMetrics({
    rateLimits: {
      primary: window(limits.primary),
      secondary: window(limits.secondary),
      credits: { hasCredits: credits.has_credits, unlimited: credits.unlimited, balance: credits.balance },
    },
  });
  // An event with only flags (no usable values) shouldn't clear a known snapshot.
  return metrics.length ? metrics : undefined;
}

export function codexMetrics(value: unknown): Metric[] {
  const result = record(value);
  const groups = new Map(Object.entries(record(result.rateLimitsByLimitId)));
  const main = record(result.rateLimits);
  const id = typeof main.limitId === "string" ? main.limitId : "codex";
  if (!groups.has(id)) groups.set(id, main);
  const metrics: Metric[] = [];
  for (const [key, value] of groups) {
    const group = record(value);
    const name = /^[\w.-]{1,50}$/.test(key) ? key : "group";
    for (const slot of ["primary", "secondary"]) {
      const window = record(group[slot]);
      const used = number(window.usedPercent);
      const minutes = count(window.windowDurationMins);
      const period = !minutes ? slot : minutes % 1440 === 0 ? `${minutes / 1440}d` : minutes % 60 === 0 ? `${minutes / 60}h` : `${minutes}m`;
      const seconds = count(window.resetsAt);
      metrics.push({ label: `Plan ${name} ${period}`, remaining: used !== undefined && used <= 100 ? 100 - used : undefined,
        unit: "%", reset: seconds !== undefined && seconds < 253402300800 ? seconds * 1000 : undefined,
        ...(key === id ? { kind: "plan" as const, windowKey: `${key}:${slot}:${minutes ?? "unknown"}`,
          windowPeriod: minutes ? period : undefined } : {}) });
    }
    const credits = record(group.credits);
    if (credits.hasCredits === true && credits.unlimited !== true) metrics.push({ label: `${name} balance`, remaining: number(credits.balance), unit: " credits" });
  }
  metrics.push({ label: "Manual resets", kind: "manual-resets", remaining: count(record(result.rateLimitResetCredits).availableCount) });
  return present(metrics);
}

export interface Adapter {
  base: string;
  path: string;
  parse: (response: unknown) => Metric[];
}

function moonshot(base: string, currency: string): Adapter {
  return { base, path: "/users/me/balance", parse: response => present([
    { label: "Balance", unit: ` ${currency}`, remaining: number(record(record(response).data).available_balance) },
  ]) };
}

export const adapters = new Map<string, Adapter>([
  ["moonshotai", moonshot("https://api.moonshot.ai/v1", "USD")],
  ["moonshotai-cn", moonshot("https://api.moonshot.cn/v1", "CNY")],
  ["vercel-ai-gateway", {
    base: "https://ai-gateway.vercel.sh", path: "/v1/credits",
    parse: response => present([{ label: "Team balance", unit: " credits", remaining: number(record(response).balance) }]),
  }],
  ["deepseek", {
    base: "https://api.deepseek.com", path: "/user/balance",
    parse(response) {
      const entries = record(response).balance_infos;
      if (!Array.isArray(entries)) return [];
      return present(entries.map(entry => {
        const info = record(entry);
        const unit = info.currency === "CNY" || info.currency === "USD" ? ` ${info.currency}` : undefined;
        return { label: "Balance", unit, remaining: unit ? number(info.total_balance) : undefined };
      }));
    },
  }],
  ["openrouter", {
    base: "https://openrouter.ai/api/v1", path: "/key",
    parse(response) {
      const data = record(record(response).data);
      const budgets = Array.isArray(data.budgets) && data.budgets.length ? data.budgets : [data.effective_budget];
      const key: Metric = { label: "Key spend", unit: " USD", remaining: number(data.limit_remaining) };
      const metrics = [key];
      for (const value of budgets) {
        const budget = record(value);
        const reset = timestamp(budget.resets_at);
        const remaining = number(budget.remaining_usd);
        if (budget.scope === "key_limit") {
          key.remaining ??= remaining;
          key.reset = reset;
        } else {
          metrics.push({ label: `Budget ${metrics.length}`, remaining, reset, unit: " USD" });
        }
      }
      return present(metrics);
    },
  }],
]);

export function formatMetrics(metrics: Metric[], now: number, details = false): string {
  return metrics.map(metric => {
    const { label, remaining, unit, reset } = metric;
    const expired = reset !== undefined && reset <= now;
    if (expired) return details ? `${label}: reset time passed; awaiting fresh data` : "";
    const value = remaining === undefined ? "?" : `${Number(remaining.toPrecision(10))}${unit ?? ""}`;
    const seconds = reset === undefined ? undefined : Math.ceil((reset - now) / 1000);
    const minutes = seconds === undefined ? 0 : Math.floor(seconds / 60) % 60;
    const days = seconds === undefined || seconds < 86400 ? undefined : Math.floor(seconds / 86400);
    const hours = seconds === undefined ? 0 : Math.floor(seconds / 3600);
    const dayHours = days === undefined ? "" : `${days}d${hours % 24 ? ` ${hours % 24}h` : ""}`;
    const time = seconds === undefined ? ""
      : details && dayHours ? `${dayHours}${minutes ? ` ${minutes}m` : ""}`
      : seconds < 60 ? `${seconds}s`
      : seconds < 3600 ? `${minutes}m${seconds % 60}s`
      : `${hours}h${minutes}m`;
    if (!details) {
      if (metric.detailsOnly) return "";
      if (metric.kind === "manual-resets") return remaining === undefined ? "" : `${remaining} ${remaining === 1 ? "reset" : "resets"}`;
      if (unit === "%") {
        const countdown = dayHours || time;
        return `${remaining === undefined ? "? left" : `${value} left`}${countdown ? ` ↻ ${countdown}` : ""}`;
      }
      return `${label} ${value}${time ? ` ↻${time}` : ""}`;
    }
    if (metric.detailsOnly) return `${label}: reset ${time ? `in ${time}` : "not reported"}`;
    return `${label}: ${remaining === undefined ? "remaining unknown" : value + " left"}; reset ${time ? `in ${time}` : "not reported"}`;
  }).filter(Boolean).join(details ? "\n" : " · ");
}
