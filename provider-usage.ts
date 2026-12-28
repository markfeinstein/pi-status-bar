import { createHash } from "node:crypto";
import { unwatchFile, watchFile, type Stats } from "node:fs";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAgentPath } from "./paths.ts";
import { chatgptAccount, readCodex } from "./codex-usage.ts";
import { adapters, formatMetrics, headerMetrics, streamMetrics, type Metric } from "./usage-adapters.ts";

type Context = Pick<ExtensionContext, "model" | "modelRegistry">;
type Model = NonNullable<Context["model"]>;
type Snapshot = { metrics: Metric[]; at: number; source: string };
type Lookup = (signal: AbortSignal) => Promise<Metric[]>;
const TTL = 5 * 60_000;

function target(model: Model) {
  return JSON.stringify([model.provider, model.api, model.id, model.baseUrl]);
}

async function identify(ctx: Context, model: Model) {
  const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
  if (!auth.ok) throw new Error("No auth");
  const oauth = ctx.modelRegistry.isUsingOAuth(model);
  // Fingerprint the resolved credential *and* routing headers/env (project,
  // deployment, workspace). Neither credentials nor headers enter snapshots.
  const scope = createHash("sha256").update(JSON.stringify([target(model), oauth, auth, model.headers])).digest("hex");
  const key = auth.apiKey;
  const provider = model.provider;
  const adapter = adapters.get(provider);
  let reason = provider === "openai"
    ? oauth
      ? "Direct ChatGPT sign-in: no supported numerical plan quota source for this login. This route can show only reported request limits. See https://chatgpt.com/settings/usage. Extensions that show plan or app quotas here use a separate openai-codex companion login and experimental ChatGPT endpoints; this plugin does not query those endpoints."
      : "This OpenAI API route can show request and token rate limits from response headers, not account quota. Send a prompt, then check again. If the provider does not send those headers, usage remains unavailable."
    : "No supported account quota source for this route. Only documented rate-limit headers or stream metadata are used; some transports never send them.";
  let lookup: Lookup | undefined;
  let source = "";
  const base = (auth.baseUrl ?? model.baseUrl)?.replace(/\/$/, "");
  const original = model.baseUrl?.replace(/\/$/, "");
  const overridden = Object.keys({ ...model.headers, ...auth.headers }).some(h => /^(authorization|x-api-key|api-key|chatgpt-account-id)$/i.test(h));
  if (adapter || (oauth && provider === "openai-codex")) {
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
      if (!binary) reason = "Codex quota needs PI_STATUS_BAR_CODEX_BIN pointing to a trusted App Server executable. WebSockets have no HTTP response hook.";
      else if (!chatgptAccount(key)) reason = "Cannot verify the ChatGPT account for this credential.";
      else {
        source = "Codex account/rateLimits/read";
        lookup = signal => readCodex(binary, key, signal);
      }
    } else reason = "Nonstandard endpoint: account API disabled; only reported rate limits are supported.";
  }
  return { scope, lookup, reason, source };
}

// Single-entry cache: switching scope evicts the entire entry, including its
// in-flight work. Never reuse a previous account's data, even on switch-back.
class Entry {
  scope: string;
  snapshots = new Map<string, Snapshot>();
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
      if (active) this.checkAt = Date.now() + 15_000;
      if (this.entry && identity.scope !== this.entry.scope) {
        this.invalidate();
        return;
      }
      const entry = this.entry ??= new Entry(identity.scope);
      const { lookup, reason, source } = identity;
      if (!lookup) entry.reason = reason;
      else if (active && !entry.pending && Date.now() >= entry.retryAt) {
        entry.pending = this.load(entry, lookup, source, ctx);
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

  private async load(entry: Entry, lookup: Lookup, source: string, ctx: Context) {
    try {
      const metrics = await lookup(AbortSignal.any([entry.abort.signal, AbortSignal.timeout(10_000)]));
      if (this.entry !== entry || await this.resolve(ctx, false) !== entry) return;
      entry.snapshots.set("account", { metrics, source, at: Date.now() });
      entry.reason = metrics.length ? "" : `${source}: no supported limits reported for this account.`;
      entry.failures = 0;
      entry.retryAt = Date.now() + 60_000;
      this.publish();
    } catch {
      entry.retryAt = Date.now() + Math.min(TTL, 15_000 * 2 ** entry.failures++);
      entry.reason = `${source} unavailable; backing off.`;
      entry.snapshots.delete("account");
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
    const metrics = streamMetrics(event.data, Date.now());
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
      this.publish();
    });
  }

  private publish() {
    const next = this.ctx ? this.segment(this.ctx) : "";
    if (next === this.last) return;
    this.last = next;
    this.changed();
  }

  segment(ctx: Context, now = Date.now()) {
    if (!this.entry || !this.matches(ctx)) return "";
    // Keep the default status segment compact. The command shows every window;
    // the bar shows one current reading, preferring the account-level source.
    for (const source of ["account", "Stream", "HTTP"]) {
      const snapshot = this.entry.snapshots.get(source);
      if (!snapshot || now - snapshot.at >= TTL) continue;
      const metric = snapshot.metrics.find(m => m.reset === undefined || m.reset > now);
      if (metric) return formatMetrics([metric], now);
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
    for (const { metrics, source, at } of this.entry.snapshots.values()) {
      if (!metrics.length) continue;
      lines.push(`${source} · ${Math.floor((now - at) / 1000)}s ago`, now - at >= TTL ? "Snapshot expired; waiting for fresh data." : formatMetrics(metrics, now, true));
    }
    if (this.entry.reason) lines.push(this.entry.reason);
    return lines.join("\n");
  }
}
