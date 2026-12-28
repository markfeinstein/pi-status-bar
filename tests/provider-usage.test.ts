import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { readCodex } from "../codex-usage.ts";
import { ProviderUsage } from "../provider-usage.ts";
import { adapters, codexMetrics, codexStreamMetrics, formatMetrics, headerMetrics, streamMetrics } from "../usage-adapters.ts";

const originalDir = process.env.PI_CODING_AGENT_DIR;
const fixtureDir = await mkdtemp(join(tmpdir(), "provider-usage-"));
process.env.PI_CODING_AGENT_DIR = fixtureDir;
after(async () => {
  if (originalDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalDir;
  await rm(fixtureDir, { recursive: true, force: true });
});

const now = Date.parse("2030-01-01T00:00:00Z");
const headers = {
  "X-RateLimit-Remaining-Requests": "0", "x-ratelimit-reset-requests": "1m0.5s",
  "x-ratelimit-remaining-tokens": "1800", "x-ratelimit-reset-tokens": "500ms",
};
const codex = {
  rateLimits: { limitId: "codex", primary: { usedPercent: 75, windowDurationMins: 300, resetsAt: now / 1000 + 3600 },
    secondary: { usedPercent: 0, windowDurationMins: 10080, resetsAt: now / 1000 + 60 } },
  rateLimitResetCredits: { availableCount: 2, credits: [] },
};

test("provider usage is in the default preset and missing reports have no placeholder", async () => {
  const { PRESETS } = await import("../presets.ts");
  const { parseStatusBarConfig } = await import("../status-bar-config.ts");
  const { renderSegment } = await import("../segments.ts");
  for (const preset of Object.values(PRESETS)) {
    const ids = [...preset.leftSegments, ...preset.rightSegments, ...(preset.secondarySegments ?? [])];
    assert.equal(ids.includes("provider_usage"), preset === PRESETS.default);
  }
  const layout = { secondary: ["provider_usage"] };
  assert.deepEqual(parseStatusBarConfig({ layout }, Object.keys(PRESETS)).layout, layout);
  assert.equal(renderSegment("provider_usage", { contextWindow: 200000, usageStats: { input: 15 } }).visible, false);
});

test("HTTP request/token windows tick independently; a reset never refills capacity", () => {
  const metrics = headerMetrics(headers, now);
  assert.equal(formatMetrics(metrics, now), "API req 0 ↻1m1s · API tok 1800 ↻1s");
  assert.equal(formatMetrics(metrics, now + 1000), "API req 0 ↻1m0s");
  assert.equal(formatMetrics(metrics, now + 61000), "");
  assert.match(formatMetrics(metrics, now + 61000, true), /reset time passed/);
});

test("Anthropic ISO timestamps, independent input/output and missing fields", () => {
  const metrics = headerMetrics({
    "anthropic-ratelimit-input-tokens-remaining": "99",
    "anthropic-ratelimit-output-tokens-reset": "2030-01-01T00:00:12Z",
    "anthropic-ratelimit-requests-remaining": "", "anthropic-ratelimit-requests-reset": "later",
    "x-ratelimit-remaining-tokens": "-1", "x-ratelimit-reset-tokens": "24seconds",
  }, now);
  assert.equal(formatMetrics(metrics, now), "API in tok 99 · API out tok ? ↻12s");
  assert.match(formatMetrics(metrics, now, true), /remaining unknown/);
  assert.deepEqual(headerMetrics({ "retry-after": "12", "x-ratelimit-limit-tokens": "2000" }, now), []);
});

test("Codex windows, buckets and authoritative earned credits, not list length or purchased balance", () => {
  const metrics = codexMetrics({ ...codex, rateLimitsByLimitId: { codex: codex.rateLimits,
    extra: { primary: { usedPercent: 100 }, credits: { hasCredits: true, balance: "21.2" } } } });
  assert.equal(formatMetrics(metrics, now), "25% left ↻ 1h0m · 100% left ↻ 1m0s · 0% left · extra balance 21.2 credits · 2 resets");
  assert.deepEqual(codexMetrics({ rateLimits: { primary: { usedPercent: 101 } }, rateLimitResetCredits: { credits: [{}] } }), []);
  assert.equal(formatMetrics(codexMetrics({ rateLimitResetCredits: { availableCount: 0 } }), now), "0 resets");
  assert.equal(formatMetrics(codexMetrics({ rateLimitResetCredits: { availableCount: 1 } }), now), "1 reset");
  assert.deepEqual(codexMetrics(null), []);
});

test("quota details show days, hours, and minutes for multi-day resets", () => {
  const hour = 3_600_000;
  const window = (ms: number) => [{ label: "Plan codex 7d", remaining: 96, unit: "%", reset: now + ms }];
  const weekly = window(163 * hour + 33 * 60_000);
  assert.equal(formatMetrics(weekly, now, true), "Plan codex 7d: 96% left; reset in 6d 19h 33m");
  assert.equal(formatMetrics(weekly, now), "96% left ↻ 6d 19h");
  assert.equal(formatMetrics(window(24 * hour), now, true), "Plan codex 7d: 96% left; reset in 1d");
  assert.equal(formatMetrics(window(24 * hour - 60_000), now, true), "Plan codex 7d: 96% left; reset in 23h59m");
});

test("Codex wire windows use absolute reset time first and report only known values", () => {
  const event = { type: "codex.rate_limits", rate_limits: {
    primary: { used_percent: 75, window_minutes: 300, reset_at: now / 1000 + 60, reset_after_seconds: 10 },
    secondary: { used_percent: 100, window_minutes: 10080, reset_after_seconds: 120 },
  }, credits: { has_credits: true, unlimited: false, balance: "2.5" } };
  assert.equal(formatMetrics(codexStreamMetrics(event, now) ?? [], now),
    "25% left ↻ 1m0s · 0% left ↻ 2m0s · codex balance 2.5 credits");
  assert.equal(codexStreamMetrics({ ...event, type: "response.completed" }, now), undefined);
  assert.equal(codexStreamMetrics({ type: "codex.rate_limits", rate_limits: {
    allowed: true, primary: { used_percent: 101, reset_at: "invalid", reset_after_seconds: -1 },
  } }, now), undefined);
});

test("balances and key spend remain distinct; absent, invalid and unlimited are not zero", () => {
  const parse = (provider, data) => formatMetrics(adapters.get(provider).parse(data), now);
  assert.equal(parse("deepseek", { balance_infos: [{ currency: "CNY", total_balance: "12.30" }, { currency: "USD", total_balance: "NaN" }] }), "Balance 12.3 CNY");
  assert.equal(parse("moonshotai", { data: { available_balance: 0 } }), "Balance 0 USD");
  assert.equal(parse("vercel-ai-gateway", { balance: "95.50" }), "Team balance 95.5 credits");
  assert.equal(parse("openrouter", { data: { limit_remaining: null, usage: 123 } }), "");
  assert.equal(parse("openrouter", { data: { limit_remaining: 5, budgets: [{ scope: "key_limit", resets_at: "2030-01-01T00:00:15Z" }, { remaining_usd: 3 }] } }), "Key spend 5 USD ↻15s · Budget 1 3 USD");
  for (const adapter of adapters.values()) assert.deepEqual(adapter.parse({ data: null }), []);
});

function context(provider = "proxy", baseUrl = "https://example.invalid") {
  return { model: { id: "fixture", api: "custom", provider, baseUrl }, modelRegistry: {
    getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "fixture-only" }), isUsingOAuth: () => false,
  } };
}

function setup(t) {
  const usage = new ProviderUsage(() => {});
  t.after(() => usage.stop());
  return usage;
}

test("opt-in only, HTTP capture, expiry and provider switch including late responses", async t => {
  const ctx = context();
  const usage = setup(t);
  usage.select(ctx, false);
  usage.begin(ctx);
  usage.headers(ctx, headers);
  await tick();
  assert.equal(usage.segment(ctx), "");
  assert.match(await usage.details(ctx), /No supported account quota/);
  usage.begin(ctx);
  usage.headers(ctx, { ...headers, "x-ratelimit-reset-tokens": "30s" });
  await tick();
  assert.match(usage.segment(ctx), /^API req 0/);
  assert.doesNotMatch(usage.segment(ctx), /API tok/);
  assert.match(await usage.details(ctx), /API tok: 1800 left/);
  usage.headers(ctx, { "x-ratelimit-remaining-tokens": "9" });
  await tick();
  assert.equal(usage.segment(ctx, Date.now() + 301000), "");
  const sameProvider = context();
  sameProvider.model.id = "other-model";
  assert.equal(usage.segment(sameProvider), "");
  const other = context("another");
  assert.equal(usage.segment(other), "");
  usage.headers(ctx, headers);
  usage.select(other, true);
  usage.headers(other, headers);
  await tick();
  assert.equal(usage.segment(other), "");
  assert.equal(usage.segment(ctx), "");
});

test("WebSocket-compatible stream event requires matching model; session usage ignored", async t => {
  const usage = setup(t);
  const ctx = context();
  usage.select(ctx, true);
  usage.begin(ctx);
  assert.equal(streamMetrics({ type: "response.completed", usage: { total_tokens: 99 } }, now), undefined);
  const event = { provider: "proxy", api: "custom", model: "fixture", data: { type: "rate_limits.updated", rate_limits: [{ name: "requests", remaining: 3, reset_seconds: 5 }] } };
  usage.stream(ctx, { ...event, model: "different" });
  await tick();
  assert.equal(usage.segment(ctx), "");
  usage.stream(ctx, event);
  await tick();
  assert.match(usage.segment(ctx), /API req 3/);
  ctx.modelRegistry.getApiKeyAndHeaders = async () => ({ ok: true, apiKey: "second" });
  usage.begin(ctx);
  await tick();
  assert.equal(usage.segment(ctx), "");
});

test("Codex stream quota reaches the segment and details without any account fetch", async t => {
  setCodexFallback(t, false);
  const fetch = t.mock.method(globalThis, "fetch", () => { throw new Error("Unexpected quota lookup"); });
  const usage = setup(t);
  const ctx = context("openai-codex", "https://chatgpt.com/backend-api");
  ctx.model.api = "openai-codex-responses";
  ctx.modelRegistry.isUsingOAuth = () => true;
  usage.select(ctx, true);
  assert.match(await usage.details(ctx), /No Codex quota event received yet/);
  usage.begin(ctx);
  const event = { provider: ctx.model.provider, api: ctx.model.api, model: ctx.model.id, data: {
    type: "codex.rate_limits", rate_limits: { primary: { used_percent: 7, window_minutes: 10080 } },
  } };
  usage.stream(ctx, { ...event, model: "wrong" });
  await tick();
  assert.equal(usage.segment(ctx), "");
  usage.stream(ctx, event);
  await tick();
  assert.equal(usage.segment(ctx), "93% left");
  assert.match(await usage.details(ctx), /Plan codex 7d: 93% left/);
  usage.stream(ctx, { ...event, data: { type: "codex.rate_limits", rate_limits: { allowed: true } } });
  await tick();
  assert.equal(usage.segment(ctx), "93% left");
  assert.equal(fetch.mock.callCount(), 0);
});

test("deduplicate lookups, recheck workspace before publishing, deny proxy forwarding", async t => {
  const ctx = context("deepseek", "https://api.deepseek.com");
  const usage = setup(t);
  let workspace = "first";
  ctx.modelRegistry.getApiKeyAndHeaders = async () => ({ ok: true, apiKey: "fixture-only", headers: { project: workspace } });
  const gate = Promise.withResolvers();
  const fetch = t.mock.method(globalThis, "fetch", async () => (await gate.promise).clone());
  const first = usage.details(ctx);
  const second = usage.details(ctx);
  await tick();
  assert.equal(fetch.mock.callCount(), 1);
  workspace = "second";
  gate.resolve(Response.json({ balance_infos: [{ currency: "USD", total_balance: "123" }] }));
  for (const message of await Promise.all([first, second])) assert.doesNotMatch(message, /123/);
  assert.equal(usage.segment(ctx), "");
  assert.match(await usage.details(ctx), /123 USD/);
  assert.match(await usage.details(ctx), /123 USD/);
  assert.equal(fetch.mock.callCount(), 2);
  assert.match(await usage.details(context("deepseek")), /Nonstandard/);
  assert.equal(fetch.mock.callCount(), 2);
});

test("stock hooks and /status-bar usage work without a layout change", async t => {
  const { default: register } = await import("../index.ts");
  const events = new Map();
  const commands = new Map();
  register({
    on: (name, handler) => events.set(name, handler),
    registerCommand: (name, command) => commands.set(name, command),
  });
  const messages = [];
  const ctx = { ...context(), sessionManager: { getSessionId: () => "fixture" }, ui: { notify: text => messages.push(text) } };
  t.after(() => events.get("session_shutdown")({ reason: "quit" }, ctx));
  const details = commands.get("status-bar").handler;
  await details("usage", ctx);
  assert.match(messages.pop(), /No supported account quota/);
  events.get("before_provider_request")({}, ctx);
  events.get("after_provider_response")({ headers }, ctx);
  await tick();
  await details("usage", ctx);
  assert.match(messages.pop(), /API req: 0 left/);
  const other = { ...context("new"), ui: ctx.ui };
  await events.get("model_select")({}, other);
  await details("usage", other);
  assert.doesNotMatch(messages.pop(), /API req/);
  await details("usage", { ...ctx, model: undefined });
  assert.equal(messages.pop(), "No active model.");
});

test("direct OpenAI reports why account quota is unavailable for each authentication mode", async t => {
  setCompanion(t, false);
  const usage = setup(t);
  const ctx = context("openai", "https://api.openai.com/v1");
  assert.match(await usage.details(ctx), /response headers, not account quota/);
  ctx.modelRegistry.isUsingOAuth = () => true;
  usage.stop();
  const details = await usage.details(ctx);
  assert.match(details, /https:\/\/chatgpt\.com\/settings\/usage/);
  assert.match(details, /PI_STATUS_BAR_OPENAI_COMPANION=1/);
});

function setCompanion(t, enabled = true) {
  const previous = process.env.PI_STATUS_BAR_OPENAI_COMPANION;
  if (enabled) process.env.PI_STATUS_BAR_OPENAI_COMPANION = "1";
  else delete process.env.PI_STATUS_BAR_OPENAI_COMPANION;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_STATUS_BAR_OPENAI_COMPANION;
    else process.env.PI_STATUS_BAR_OPENAI_COMPANION = previous;
  });
}

const token = claims => `fixture.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.fixture`;
const nativeToken = token({ scope: "chatgpt.tokens.use.direct", client_id: "fixture-app" });
const companionToken = account => token({ "https://api.openai.com/auth": { chatgpt_account_id: account } });
const companionWindow = (seconds, used = 20) => ({ used_percent: used, limit_window_seconds: seconds, reset_at: now / 1000 + 7200 });

function setCodexFallback(t, enabled = true) {
  const keys = ["PI_STATUS_BAR_CODEX_BIN", "PI_STATUS_BAR_CODEX_USAGE"];
  const original = keys.map(key => process.env[key]);
  delete process.env.PI_STATUS_BAR_CODEX_BIN;
  process.env.PI_STATUS_BAR_CODEX_USAGE = enabled ? "1" : "0";
  t.after(() => keys.forEach((key, i) => {
    if (original[i] === undefined) delete process.env[key];
    else process.env[key] = original[i];
  }));
}

function codexContext(base = "https://chatgpt.com/backend-api") {
  const ctx = context("openai-codex", base);
  ctx.model.api = "openai-codex-responses";
  ctx.modelRegistry.isUsingOAuth = () => true;
  ctx.modelRegistry.getApiKeyAndHeaders = async () => ({ ok: true, apiKey: companionToken("codex-fixture") });
  return ctx;
}

test("Codex fallback refreshes automatically, caches the read, and gives live quota priority", async t => {
  setCodexFallback(t);
  const fetch = t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, "https://chatgpt.com/backend-api/wham/usage");
    assert.equal(options.redirect, "error");
    assert.equal(options.headers.Authorization, `Bearer ${companionToken("codex-fixture")}`);
    assert.equal(options.headers["ChatGPT-Account-Id"], "codex-fixture");
    return Response.json({ rate_limit: { primary_window: companionWindow(18000), secondary_window: companionWindow(604800, 5) } });
  });
  const usage = setup(t);
  const ctx = codexContext();
  usage.select(ctx, true);
  await tick();
  assert.match(usage.segment(ctx), /^80% left ↻ /);
  assert.match(await usage.details(ctx), /Plan codex 7d: 95% left/);
  assert.deepEqual(usage.display(ctx), { quota: { remaining: 80, tone: "neutral", windowPeriod: "5h" } });
  assert.equal(fetch.mock.callCount(), 1);

  usage.begin(ctx);
  usage.stream(ctx, { provider: ctx.model.provider, api: ctx.model.api, model: ctx.model.id, data: {
    type: "codex.rate_limits", rate_limits: { primary: { used_percent: 25, window_minutes: 300 } },
  } });
  await tick();
  assert.equal(usage.segment(ctx), "75% left");
  assert.deepEqual(usage.display(ctx), { quota: { remaining: 75, tone: "neutral", windowPeriod: "5h" } });
  assert.doesNotMatch(await usage.details(ctx), /Codex plan \(ChatGPT usage\)/);
  assert.equal(fetch.mock.callCount(), 1);
});

test("Codex fallback skips fresh stream quota and never forwards credentials for proxies or overrides", async t => {
  setCodexFallback(t);
  const fetch = t.mock.method(globalThis, "fetch", () => { throw new Error("Unexpected quota lookup"); });
  const usage = setup(t);
  const ctx = codexContext();
  usage.select(ctx, false, true);
  usage.begin(ctx);
  usage.stream(ctx, { provider: ctx.model.provider, api: ctx.model.api, model: ctx.model.id, data: {
    type: "codex.rate_limits", rate_limits: { primary: { used_percent: 40, window_minutes: 300 } },
  } });
  await tick();
  assert.match(await usage.details(ctx), /60% left/);
  assert.match(await usage.details(codexContext("https://proxy.invalid")), /Nonstandard/);
  const override = codexContext();
  override.model.headers = { "ChatGPT-Account-Id": "custom" };
  assert.match(await usage.details(override), /authentication override/);
  assert.equal(fetch.mock.callCount(), 0);
});

function companionContext() {
  const ctx = context("openai", "https://api.openai.com/v1");
  const auth = { source: "OAuth", auth: { apiKey: companionToken("fixture-account") } };
  ctx.modelRegistry = {
    isUsingOAuth: () => true,
    getApiKeyAndHeaders: async () => ({ ok: true, apiKey: nativeToken }),
    getProviderAuth: async provider => provider === "openai" ? { source: "OAuth", auth: { apiKey: nativeToken } } : auth,
  };
  return { ctx, auth };
}

const companionUrl = "https://chatgpt.com/backend-api/wham/usage";
const appFixture = { items: [{ id: "fixture-app", windows: [companionWindow(18000, 90)], allowed_usage_percent: 10 }] };
const planFixture = { rate_limit: { primary_window: companionWindow(18000), secondary_window: companionWindow(604800, 10) } };

test("companion reports shared plan quota and app resets using only the Codex credential", async t => {
  setCompanion(t);
  const { ctx, auth } = companionContext();
  const usage = setup(t);
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push([url, options]);
    return Response.json(url.endsWith("/apps") ? appFixture : planFixture);
  });
  const details = await usage.details(ctx);
  assert.deepEqual(calls.map(([url]) => url), [`${companionUrl}/chatpass/apps`, companionUrl]);
  for (const [, options] of calls) {
    assert.equal(options.redirect, "error");
    assert.equal(options.method ?? "GET", "GET");
    assert.equal(options.headers.Authorization, `Bearer ${auth.auth.apiKey}`);
    assert.equal(options.headers["ChatGPT-Account-Id"], "fixture-account");
    assert.ok(!JSON.stringify(options).includes(nativeToken));
  }
  assert.match(details, /^openai\/fixture\nChatGPT shared plan/m);
  assert.match(details, /Plan 5h: 80% left/);
  assert.match(details, /Plan 7d: 90% left/);
  assert.match(details, /App 5h: reset in/);
  assert.doesNotMatch(details, /10% left/);
  assert.match(usage.segment(ctx), /^80% left ↻ /);
  assert.deepEqual(usage.display(ctx), { quota: { remaining: 80, tone: "neutral", windowPeriod: "5h" } });
});

test("companion is off by default even with two usable logins", async t => {
  setCompanion(t, false);
  const { ctx } = companionContext();
  const auth = t.mock.method(ctx.modelRegistry, "getProviderAuth");
  const fetch = t.mock.method(globalThis, "fetch");
  assert.match(await setup(t).details(ctx), /To opt in/);
  assert.equal(auth.mock.callCount(), 0);
  assert.equal(fetch.mock.callCount(), 0);
});

test("companion honors Retry-After instead of polling a throttled endpoint", async t => {
  setCompanion(t);
  const clock = t.mock.method(Date, "now", () => now);
  const { ctx } = companionContext();
  const usage = setup(t);
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 429, headers: { "Retry-After": "300" } }));
  assert.match(await usage.details(ctx), /backing off/);
  clock.mock.mockImplementation(() => now + 240_000);
  await usage.details(ctx);
  assert.equal(fetch.mock.callCount(), 1);
  clock.mock.mockImplementation(() => now + 301_000);
  await usage.details(ctx);
  assert.equal(fetch.mock.callCount(), 2);
});

test("companion rejects proxy routes, missing OAuth and mismatched app registrations", async t => {
  setCompanion(t);
  const { ctx, auth } = companionContext();
  const usage = setup(t);
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ items: [{ id: "another-app" }] }));
  assert.match(await usage.details({ ...ctx, model: { ...ctx.model, baseUrl: "https://proxy.invalid/v1" } }), /official OpenAI route/);
  auth.source = "OpenAI API key";
  assert.match(await usage.details(ctx), /Companion OAuth unavailable/);
  assert.equal(fetch.mock.callCount(), 0);
  auth.source = "OAuth";
  await usage.details(ctx);
  assert.match(await usage.details(ctx), /backing off/);
  assert.equal(fetch.mock.callCount(), 1, "never fetch shared plan data for an unmatched registration");
  assert.equal(usage.segment(ctx), "");
});

test("changing the companion credential mid-read prevents publishing the previous account's quota", async t => {
  setCompanion(t);
  const { ctx, auth } = companionContext();
  const usage = setup(t);
  const started = Promise.withResolvers();
  const pending = Promise.withResolvers();
  t.mock.method(globalThis, "fetch", async url => {
    if (url.endsWith("/apps")) return Response.json(appFixture);
    started.resolve();
    return pending.promise;
  });
  const details = usage.details(ctx);
  await started.promise;
  auth.auth.apiKey = companionToken("other-account");
  pending.resolve(Response.json(planFixture));
  assert.doesNotMatch(await details, /80% left/);
  assert.equal(usage.segment(ctx), "");
});

test("failures back off without exposing server errors", async t => {
  const usage = setup(t);
  const ctx = context("openrouter", "https://openrouter.ai/api/v1");
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("private fixture"); });
  assert.match(await usage.details(ctx), /backing off/);
  assert.doesNotMatch(await usage.details(ctx), /private/);
  assert.equal(fetch.mock.callCount(), 1);
});

test("App Server fixture requires Pi's external account before read and never redeems", { skip: process.platform === "win32" }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "usage-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "fake-codex");
  const claims = { "https://api.openai.com/auth": { chatgpt_account_id: "fixture" } };
  const token = `fake.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.fixture`;
  const instant = Date.now();
  const payload = { ...codex, rateLimits: { limitId: "codex", primary: { usedPercent: 2, windowDurationMins: 10080,
    resetsAt: Math.floor(instant / 1000) + 6 * 86400 + 22 * 3600 + 43 * 60 } } };
  await writeFile(file, `#!/usr/bin/env node
    const methods = ['initialize','initialized','account/login/start','account/rateLimits/read'];
    require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      const {method,params,id} = JSON.parse(line);
      if (method !== methods.shift() || require('node:fs').realpathSync(process.env.CODEX_HOME) !== process.cwd()) process.exit(1);
      if (method === 'initialized') return;
      if (id === 2 && params.chatgptAccountId === 'rejected') {
        console.log(JSON.stringify({id,result:{type:'chatgptAuthTokens'}}));
        console.log(JSON.stringify({method:'account/login/completed',params:{success:false}}));
        return;
      }
      if (id === 2 && (params.chatgptAccountId !== 'fixture' || params.accessToken !== '${token}')) process.exit(2);
      console.log(JSON.stringify({id,result:id === 3 ? ${JSON.stringify(payload)} : {type:'chatgptAuthTokens'}}));
      if (id === 2) console.log(JSON.stringify({method:'account/login/completed',params:{success:true}}));
    });`, { mode: 0o700 });
  const signal = AbortSignal.timeout(5000);
  await assert.rejects(readCodex(file, "opaque", signal));
  const rejected = JSON.stringify(claims).replace("fixture", "rejected");
  await assert.rejects(readCodex(file, `fake.${Buffer.from(rejected).toString("base64url")}.fixture`, signal));
  assert.deepEqual(await readCodex(file, token, signal), codexMetrics(payload));

  setCodexFallback(t, false);
  process.env.PI_STATUS_BAR_CODEX_BIN = file;
  const usage = setup(t);
  const ctx = codexContext();
  ctx.modelRegistry.getApiKeyAndHeaders = async () => ({ ok: true, apiKey: token });
  assert.match(await usage.details(ctx), /Manual resets: 2 left/);
  assert.equal(usage.segment(ctx, instant), "98% left ↻ 6d 22h · 2 resets");
  assert.deepEqual(usage.display(ctx, instant), { quota: { remaining: 98, tone: "neutral", windowPeriod: "7d", manualResets: 2 } });
  assert.deepEqual(usage.display(ctx, Date.now() + 301_000), {});
  usage.select(context(), false, false);
  assert.deepEqual(usage.display(ctx), {});
});
