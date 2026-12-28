import { createHash } from "node:crypto";
import { unwatchFile, watchFile, type Stats } from "node:fs";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAgentPath } from "./paths.ts";
import { chatgptAccount, readCodex } from "./codex-usage.ts";
import { CompanionRateLimited, directClientId, readChatGPTCompanion, readCodexPlan } from "./chatgpt-companion.ts";
import { QuotaPace, type QuotaDisplay } from "./quota-pace.ts";
import { adapters, codexStreamMetrics, formatMetrics, headerMetrics, streamMetrics, type Metric } from "./usage-adapters.ts";

type Context = Pick<ExtensionContext, "model" | "modelRegistry">;
type Model = NonNullable<Context["model"]>;
type Snapshot = { metrics: Metric[]; at: number; source: string };
type Lookup = (signal: AbortSignal) => Promise<Metric[]>;
const TTL = 5 * 60_000;
const CHECK_INTERVAL = 15_000;

function hasFreshPlan(snapshot: Snapshot | undefined, now: number, margin = 0) {
  return !!snapshot && now + margin - snapshot.at < TTL && snapshot.metrics.some(metric =>
    metric.unit === "%" && metric.remaining !== undefined && (metric.reset === undefined || metric.reset > now + margin));
}

function target(model: Model) {
  return JSON.stringify([model.provider, model.api, model.id, model.baseUrl]);
}

async function identify(ctx: Context, model: Model) {
  const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
  if (!auth.ok) throw new Error("No auth");
  const oauth = ctx.modelRegistry.isUsingOAuth(model);
  // Fingerprint the resolved credential *and* routing headers/env (project,
  // deployment, workspace). Neither credentials nor headers enter snapshots.
  const scopeHash = createHash("sha256").update(JSON.stringify([target(model), oauth, auth, model.headers]));
  const key = auth.apiKey;
  const provider = model.provider;
  const adapter = adapters.get(provider);
  let reason = provider === "openai"
    ? oauth
      ? "Direct ChatGPT sign-in has no numerical quota source of its own. To opt in to experimental quota reads, set PI_STATUS_BAR_OPENAI_COMPANION=1 and run /login openai-codex with the same ChatGPT account and workspace. See https://chatgpt.com/settings/usage."
      : "This OpenAI API route can show request and token rate limits from response headers, not account quota. Send a prompt, then check again. If the provider does not send those headers, usage remains unavailable."
    : "No supported account quota source for this route. Only documented rate-limit headers or stream metadata are used; some transports never send them.";
  let lookup: Lookup | undefined;
  let fallback = false;
  let source = "";
  const base = (auth.baseUrl ?? model.baseUrl)?.replace(/\/$/, "");
  const original = model.baseUrl?.replace(/\/$/, "");
  const overridden = Object.keys({ ...model.headers, ...auth.headers }).some(h => /^(authorization|x-api-key|api-key|chatgpt-account-id)$/i.test(h));
  if (provider === "openai" && oauth && process.env.PI_STATUS_BAR_OPENAI_COMPANION === "1") {
    scopeHash.update("companion-enabled");
    const directBase = "https://api.openai.com/v1";
    const codexBase = "https://chatgpt.com/backend-api";
    if (!key || overridden || base !== directBase || original !== directBase) {
      reason = "Companion usage is only available with the official OpenAI route and unmodified OAuth authentication.";
    } else {
      const native = await ctx.modelRegistry.getProviderAuth?.("openai");
      const nativeAuth = native?.auth;
      const clientId = directClientId(key);
      if (native?.source !== "OAuth" || nativeAuth?.apiKey !== key || !clientId
        || (nativeAuth.baseUrl && nativeAuth.baseUrl.replace(/\/$/, "") !== directBase)) {
        reason = "Could not validate the direct ChatGPT registration. Reconnect with /login openai.";
      } else {
        const companion = await ctx.modelRegistry.getProviderAuth?.("openai-codex");
        const token = companion?.auth.apiKey;
        const account = token && chatgptAccount(token);
        const nativeAccount = chatgptAccount(key);
        const companionBase = companion?.auth.baseUrl?.replace(/\/$/, "");
        const headers = Object.entries(companion?.auth.headers ?? {});
        const badHeaders = headers.some(([name, value]) => {
          if (/^chatgpt-account-id$/i.test(name)) return value !== account;
          if (/^authorization$/i.test(name)) return value !== `Bearer ${token}`;
          return /^(x-api-key|api-key)$/i.test(name);
        });
        if (companion?.source !== "OAuth" || !token || token === key || !account || badHeaders
          || (companionBase && companionBase !== codexBase) || (nativeAccount && nativeAccount !== account)) {
          reason = "Companion OAuth unavailable or invalid. Run /login openai-codex with the same ChatGPT account and workspace; keep your active OpenAI model.";
        } else {
          scopeHash.update(JSON.stringify([clientId, token, account, companion.auth]));
          source = "ChatGPT shared plan (experimental Codex companion)";
          lookup = signal => readChatGPTCompanion(token, clientId, signal);
        }
      }
    }
  } else if (adapter || (oauth && provider === "openai-codex")) {
    const official = (url: string) => url === adapter?.base || (provider === "openrouter" && url === "https://openrouter.ai/api");
    if (!key || overridden) reason = "Cannot verify this route's account or authentication override.";
    else if (adapter && official(base) && official(original)) {
      source = adapter.path;
      lookup = async signal => {
        const response = await fetch(adapter.base + adapter.path, {
          headers: { Authorization: `Bearer ${key}` }, redirect: "error", signal,
        });
        if (!response.ok) throw new Error("Usage read failed");
        return adapter.parse(await response.json());
      };
    } else if (!adapter && base === original && base === "https://chatgpt.com/backend-api") {
      const binary = process.env.PI_STATUS_BAR_CODEX_BIN;
      const allowUsage = model.api === "openai-codex-responses" && process.env.PI_STATUS_BAR_CODEX_USAGE !== "0";
      scopeHash.update(JSON.stringify([binary, allowUsage]));
      if (!binary && !allowUsage) reason = "No Codex quota event received yet. Send a prompt and check again; Codex may not report quota on every turn.";
      else if (!chatgptAccount(key)) reason = "Cannot verify the ChatGPT account for this credential.";
      else if (binary) {
        source = "Codex account/rateLimits/read";
        lookup = signal => readCodex(binary, key, signal);
      } else {
        fallback = true;
        source = "Codex plan (ChatGPT usage)";
        lookup = signal => readCodexPlan(key, signal);
      }
    } else reason = "Nonstandard endpoint: account API disabled; only reported rate limits are supported.";
  }
  return { scope: scopeHash.digest("hex"), lookup, reason, source, fallback };
}

// Single-entry cache: switching scope evicts the entire entry, including its
// in-flight work. Never reuse a previous account's data, even on switch-back.
class Entry {
  scope: string;
  snapshots = new Map<string, Snapshot>();
  quotaPace = new QuotaPace();
  abort = new AbortController();
  pending?: Promise<void>;
  retryAt = 0;
  failures = 0;
  reason = "";
  constructor(scope: string) { this.scope = scope; }
}

export class ProviderUsage {
  private changed: () => void;
  private entry?: Entry;
  private ctx?: Context;
  private modelKey?: string;
  private timer?: NodeJS.Timeout;
  private generation = 0;
  private request?: Promise<Entry | undefined>;
  private observation = new Map<string, number>();
  private last = "";
  private watching = false;
  private authFile = getAgentPath("auth.json");
  private checkAt = 0;
  private checking?: Promise<void>;
  private authFailures = 0;

  constructor(changed: () => void) { this.changed = changed; }

  // watchFile can issue an initial ENOENT callback for env-only users.
  private authChanged = (current: Stats, previous: Stats) => {
    if (current.nlink || previous.nlink) this.invalidate();
  };

  private invalidate = () => {
    this.generation++;
    this.entry?.abort.abort();
    this.entry = undefined;
    this.request = undefined;
    this.observation.clear();
    this.checking = undefined;
    this.authFailures = this.checkAt = 0;
    this.publish();
  };

  stop() {
    if (this.timer) clearInterval(this.timer);
    if (this.watching) unwatchFile(this.authFile, this.authChanged);
    this.timer = this.ctx = this.modelKey = undefined;
    this.watching = false;
    this.invalidate();
  }

  select(ctx: Context, configured: boolean, listening = this.watching) {
    this.stop();
    if (!configured && !listening) return;
    this.ctx = ctx;
    this.modelKey = ctx.model && target(ctx.model);
    this.watching = true;
    watchFile(this.authFile, { persistent: false, interval: 500 }, this.authChanged);
    if (configured) {
      this.timer = setInterval(() => {
        this.publish();
        if (Date.now() >= this.checkAt) void this.refresh();
      }, 1000);
      this.timer.unref();
      void this.refresh();
    }
  }

  private matches(ctx: Context) {
    return !!ctx.model && target(ctx.model) === this.modelKey;
  }

  private async resolve(ctx: Context, active: boolean): Promise<Entry | undefined> {
    const generation = this.generation;
    if (!ctx.model || !this.matches(ctx) || (this.authFailures && Date.now() < this.checkAt)) return;
    try {
      const identity = await identify(ctx, ctx.model);
      if (generation !== this.generation || !this.matches(ctx)) return;
      this.authFailures = 0;
      const now = Date.now();
      if (active) this.checkAt = now + CHECK_INTERVAL;
      if (this.entry && identity.scope !== this.entry.scope) {
        this.invalidate();
        return;
      }
      const entry = this.entry ??= new Entry(identity.scope);
      const { lookup, reason, source, fallback } = identity;
      if (!lookup) entry.reason = reason;
      else if (active && !entry.pending && now >= entry.retryAt && (!fallback ||
        (!hasFreshPlan(entry.snapshots.get("Stream"), now) &&
         !hasFreshPlan(entry.snapshots.get("fallback"), now, CHECK_INTERVAL)))) {
        entry.pending = this.load(entry, lookup, source, ctx, fallback ? "fallback" : "account");
      }
      if (active) await entry.pending;
      return this.entry === entry ? entry : undefined;
    } catch {
      if (generation === this.generation) {
        const failures = this.authFailures + 1;
        this.invalidate();
        this.authFailures = failures;
        this.checkAt = Date.now() + Math.min(TTL, 5000 * 2 ** failures);
      }
    }
  }

  private async load(entry: Entry, lookup: Lookup, source: string, ctx: Context, slot: "account" | "fallback") {
    try {
      const metrics = await lookup(AbortSignal.any([entry.abort.signal, AbortSignal.timeout(10_000)]));
      if (this.entry !== entry || await this.resolve(ctx, false) !== entry) return;
      if (metrics.length || slot === "account") {
        const at = Date.now();
        entry.snapshots.set(slot, { metrics, source, at });
        entry.quotaPace.observe(source, metrics, at);
      }
      entry.reason = metrics.length ? "" : `${source}: no supported limits reported for this account.`;
      entry.failures = 0;
      entry.retryAt = Date.now() + 60_000;
      this.publish();
    } catch (error) {
      entry.retryAt = Date.now() + Math.min(TTL, 15_000 * 2 ** entry.failures++);
      if (error instanceof CompanionRateLimited) entry.retryAt = Math.max(entry.retryAt, error.retryAt);
      entry.reason = `${source} unavailable; backing off.`;
      if (slot === "account") entry.snapshots.delete(slot);
      this.publish();
    } finally { entry.pending = undefined; }
  }

  private refresh(): Promise<void> {
    if (!this.ctx) return Promise.resolve();
    if (this.checking) return this.checking;
    const task = this.resolve(this.ctx, true).then(() => { if (this.checking === task) this.checking = undefined; });
    return this.checking = task;
  }

  begin(ctx: Context) {
    if (!this.watching) return;
    this.request = this.resolve(ctx, false);
    if (this.timer && Date.now() >= this.checkAt) void this.refresh();
  }

  headers(ctx: Context, headers: Record<string, string>) {
    if (this.request) this.observe(ctx, "HTTP", headerMetrics(headers, Date.now()));
  }

  stream(ctx: Context, event: { provider: string; model: string; api: string; data: unknown }) {
    const model = ctx.model;
    if (!this.request || !model || model.provider !== event.provider || model.id !== event.model || model.api !== event.api) return;
    const now = Date.now();
    const metrics = (event.provider === "openai-codex" && event.api === "openai-codex-responses"
      ? codexStreamMetrics(event.data, now) : undefined) ?? streamMetrics(event.data, now);
    if (metrics) this.observe(ctx, "Stream", metrics);
  }

  private observe(ctx: Context, source: string, metrics: Metric[]) {
    const request = this.request;
    const at = Date.now();
    if (!request || !this.matches(ctx)) return;
    // Retried responses can complete their account checks out of order.
    const sequence = (this.observation.get(source) ?? 0) + 1;
    this.observation.set(source, sequence);
    void request.then(async entry => {
      if (!entry || this.entry !== entry || await this.resolve(ctx, false) !== entry) return;
      if (this.request !== request || this.entry !== entry || sequence !== this.observation.get(source)) return;
      entry.snapshots.set(source, { metrics, at, source });
      entry.quotaPace.observe(source, metrics, at);
      this.publish();
    });
  }

  private publish() {
    const next = this.ctx ? JSON.stringify(this.display(this.ctx)) : "";
    if (next === this.last) return;
    this.last = next;
    this.changed();
  }

  private visibleSnapshots(ctx: Context, now: number): Snapshot[] {
    if (!this.entry || !this.matches(ctx)) return [];
    // Prefer configured account readers, then fresh Codex stream quota over
    // fallback polling. A credits-only stream should not mask a plan window.
    const sources = hasFreshPlan(this.entry.snapshots.get("Stream"), now)
      ? ["account", "Stream", "fallback", "HTTP"] : ["account", "fallback", "Stream", "HTTP"];
    return sources.flatMap(source => {
      const snapshot = this.entry?.snapshots.get(source);
      return snapshot && now - snapshot.at < TTL ? [snapshot] : [];
    });
  }

  display(ctx: Context, now = Date.now()): { quota?: QuotaDisplay; fallback?: string } {
    const snapshots = this.visibleSnapshots(ctx, now);
    // Compare windows within the preferred source, not competing estimates
    // supplied by different transports for the same account allowance.
    const plan = snapshots.find(s => s.metrics.some(m => m.kind === "plan" && m.remaining !== undefined
      && (m.reset === undefined || m.reset > now)));
    const credits = snapshots.flatMap(s => s.metrics).find(m => m.kind === "manual-resets" && m.remaining !== undefined);
    if (plan) {
      const metrics = plan.metrics.filter(m => m.kind !== "manual-resets");
      if (credits) metrics.push(credits);
      const quota = this.entry?.quotaPace.display([{ ...plan, metrics }], now);
      if (quota) return { quota };
    }
    const fallback = this.segment(ctx, now);
    return fallback ? { fallback } : {};
  }

  segment(ctx: Context, now = Date.now()) {
    for (const snapshot of this.visibleSnapshots(ctx, now)) {
      const metric = snapshot.metrics.find(m => !m.detailsOnly && m.kind !== "manual-resets" && (m.reset === undefined || m.reset > now));
      const resets = snapshot.metrics.find(m => m.kind === "manual-resets");
      if (metric || resets) return formatMetrics([...(metric ? [metric] : []), ...(resets ? [resets] : [])], now);
    }
    return "";
  }

  async details(ctx: Context) {
    if (!ctx.model) return "No active model.";
    if (!this.matches(ctx)) {
      this.select(ctx, !!this.timer, true);
    }
    this.ctx = ctx;
    const generation = this.generation;
    await this.refresh();
    // A command can join a lookup that began before a credential switch.
    if (generation === this.generation && this.entry) await this.resolve(ctx, false);
    if (generation !== this.generation || !this.entry || !this.matches(ctx)) return "Usage unavailable: model or account changed, or authentication could not be verified.";
    const now = Date.now();
    const lines = [`${ctx.model.provider}/${ctx.model.id}`];
    const streamHasPlan = hasFreshPlan(this.entry.snapshots.get("Stream"), now);
    for (const [slot, { metrics, source, at }] of this.entry.snapshots) {
      if (!metrics.length || (slot === "fallback" && streamHasPlan)) continue;
      lines.push(`${source} · ${Math.floor((now - at) / 1000)}s ago`, now - at >= TTL ? "Snapshot expired; waiting for fresh data." : formatMetrics(metrics, now, true));
    }
    if (this.entry.reason && !streamHasPlan) lines.push(this.entry.reason);
    return lines.join("\n");
  }
}
