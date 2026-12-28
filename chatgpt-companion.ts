import { chatgptAccount } from "./codex-usage.ts";
import type { Metric } from "./usage-adapters.ts";

const USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";

export class CompanionRateLimited extends Error {
  readonly retryAt: number;
  constructor(header: string | null) {
    super("Companion rate limited");
    const now = Date.now();
    const serverTime = header && /^\d+$/.test(header) ? now + Number(header) * 1000 : Date.parse(header ?? "");
    this.retryAt = Math.max(now + 60_000, Number.isFinite(serverTime) ? serverTime : 0);
  }
}

type JsonObject = Record<string, unknown>;
function object(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {};
}

// The client ID only selects an app registration. JWT claims are not proof
// that two logins belong to the same user or workspace.
export function directClientId(token: string): string | undefined {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return;
    const claims = object(JSON.parse(Buffer.from(parts[1], "base64url").toString()));
    if (typeof claims.scope !== "string" || !claims.scope.split(/\s+/).includes("chatgpt.tokens.use.direct")) return;
    if (typeof claims.client_id === "string" && /^[\w.-]{1,128}$/.test(claims.client_id)) return claims.client_id;
  } catch { /* No usable registration claim. */ }
}

function integer(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}

function percent(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100;
}

function window(value: unknown) {
  const { limit_window_seconds: duration, reset_at: reset } = object(value);
  if (!integer(duration, 1, 366 * 86400)) return;
  if (reset != null && !integer(reset, 1, 253402300799)) return;
  return {
    period: duration % 86400 === 0 ? `${duration / 86400}d` : duration % 3600 === 0 ? `${duration / 3600}h`
      : duration % 60 === 0 ? `${duration / 60}m` : `${duration}s`,
    reset: reset == null ? undefined : reset * 1000,
  };
}

function planWindow(value: unknown, slot: string, label = "Plan"): Metric | undefined {
  const timing = window(value);
  const { used_percent: used, remaining_percent: remaining } = object(value);
  if (!timing || !percent(used) || (remaining != null && (!percent(remaining) || Math.abs(used + remaining - 100) > 1))) return;
  return { label: `${label} ${timing.period}`, remaining: remaining ?? 100 - used, unit: "%", reset: timing.reset,
    kind: "plan", windowKey: `${slot}:${timing.period}`, windowPeriod: timing.period };
}

function appWindows(payload: unknown, clientId: string): Metric[] {
  const { items, has_more, next_cursor } = object(payload);
  if (!Array.isArray(items) || items.length > 128 || (has_more != null && has_more !== false) || (next_cursor != null && next_cursor !== "")) {
    throw new Error("Incomplete app registrations");
  }
  const apps = items.map(object);
  if (apps.some(app => typeof app.id !== "string" || !app.id)) throw new Error("Invalid app registration");
  const matches = apps.filter(app => app.id === clientId);
  if (matches.length !== 1) throw new Error("App registration could not be matched");
  const { windows } = matches[0];
  if (!Array.isArray(windows) || windows.length > 32) return [];
  // App percentages are not verified against the ChatGPT UI. Only show
  // reported reset times and never treat an app's cap as remaining quota.
  return windows.flatMap(value => {
    const timing = window(value);
    return timing?.reset === undefined ? [] : [{ label: `App ${timing.period}`, reset: timing.reset, detailsOnly: true }];
  });
}

async function readUsage(token: string, signal: AbortSignal, apps = false): Promise<unknown> {
  signal.throwIfAborted();
  const account = chatgptAccount(token);
  if (!account) throw new Error("No ChatGPT account");
  const response = await fetch(apps ? `${USAGE_URL}/chatpass/apps` : USAGE_URL, {
    headers: { Authorization: `Bearer ${token}`, "ChatGPT-Account-Id": account, Accept: "application/json" },
    signal, redirect: "error",
  });
  if (response.status === 429) throw new CompanionRateLimited(response.headers.get("Retry-After"));
  if (!response.ok) throw new Error("ChatGPT usage read failed");
  return response.json();
}

function planWindows(payload: unknown, label?: string): Metric[] {
  const limits = object(object(payload).rate_limit);
  return [planWindow(limits.primary_window, "primary", label), planWindow(limits.secondary_window, "secondary", label)]
    .filter((m): m is Metric => !!m);
}

export async function readCodexPlan(token: string, signal: AbortSignal): Promise<Metric[]> {
  return planWindows(await readUsage(token, signal), "Plan codex");
}

export async function readChatGPTCompanion(token: string, clientId: string, signal: AbortSignal): Promise<Metric[]> {
  const app = appWindows(await readUsage(token, signal, true), clientId);
  return [...planWindows(await readUsage(token, signal)), ...app];
}
