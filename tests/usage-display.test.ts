import test from "node:test";
import assert from "node:assert/strict";
import { visibleWidth } from "@earendil-works/pi-tui";
import { renderSegment } from "../segments.ts";
import { mergeSegmentOptions, parseStatusBarConfig } from "../status-bar-config.ts";
import { SEP_DOT } from "../icons.ts";
import { PILL_LEFT_CAP, PILL_RIGHT_CAP, renderProgressPill } from "../pills.ts";
import type { SegmentContext, StatusLineSegmentOptions } from "../types.ts";

const PRESET_NAMES = ["default", "compact"];

const originalNerdFonts = process.env.PI_STATUS_BAR_NERD_FONTS;
process.env.PI_STATUS_BAR_NERD_FONTS = "0";

test.after(() => {
  if (originalNerdFonts === undefined) {
    delete process.env.PI_STATUS_BAR_NERD_FONTS;
  } else {
    process.env.PI_STATUS_BAR_NERD_FONTS = originalNerdFonts;
  }
});

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, "");
}

function plainTheme(): any {
  return {
    fg: (_color: string, text: string) => text,
    bg: (_color: string, text: string) => text,
    bold: (text: string) => text,
  };
}

function createSegmentContext(options: StatusLineSegmentOptions = {}, overrides: Partial<SegmentContext> = {}): SegmentContext {
  return {
    model: undefined,
    thinkingLevel: "off",
    sessionId: undefined,
    usageStats: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, subagentCost: 0 },
    contextTokens: 0,
    contextPercent: 0,
    contextWindow: 0,
    contextApproximate: false,
    customCompactionEnabled: false,
    usingSubscription: false,
    queueSummary: { queueCount: 0, blockedCount: 0, compacting: false, leadingText: null, leadingIntent: null, leadingStatus: null },
    sessionStartTime: Date.now(),
    shellModeActive: false,
    shellRunning: false,
    shellName: null,
    shellCwd: null,
    git: { branch: null, staged: 0, unstaged: 0, untracked: 0 },
    extensionStatuses: new Map(),
    hiddenExtensionStatusKeys: new Set(),
    customItemsById: new Map(),
    options,
    theme: plainTheme(),
    colors: {},
    ...overrides,
  };
}

// ── context_pct format ──────────────────────────────────────────────────────

test("context_pct renders tokens, window, and percentage without a compaction badge", () => {
  const ctx = createSegmentContext({}, {
    contextTokens: 12300,
    contextWindow: 200000,
    contextPercent: 6.15,
  });

  const rendered = renderSegment("context_pct", ctx);
  assert.equal(stripAnsi(rendered.content), "◫ 12k/200k (6.2%)");
});

test("context_pct tokens format omits the percentage", () => {
  const ctx = createSegmentContext({ context: { format: "tokens" } }, {
    contextTokens: 12300,
    contextWindow: 200000,
    contextPercent: 6.15,
  });

  const rendered = renderSegment("context_pct", ctx);
  assert.equal(stripAnsi(rendered.content), "◫ 12k/200k");
});

test("context progress shows the context icon and window size with fill on one line", () => {
  const options = { context: { format: "progress", progress: { width: 8, fill: "ansi:4", track: "ansi:0", border: "ansi:12", text: "ansi:15" } } } as const;
  const render = (contextPercent: number | null) => renderSegment("context_pct", createSegmentContext(options, {
    contextTokens: contextPercent === null ? null : 73_440, contextWindow: 272_000, contextPercent,
  }));
  const partial = render(25);
  assert.equal(stripAnsi(partial.content), "[◫ 272k]");
  assert.match(partial.content, /\x1b\[48;5;4m◫\x1b\[0m/);
  assert.match(partial.content, /\x1b\[48;5;0m 272k\x1b\[0m/);
  assert.equal(partial.standalone, true);
  for (const percent of [null, NaN, 0, -10]) {
    assert.doesNotMatch(render(percent).content, /48;5;4m/);
  }
  assert.doesNotMatch(render(120).content, /48;5;0m/);
  assert.equal(renderSegment("context_pct", createSegmentContext(options)).visible, false);
  assert.equal(renderSegment("context_pct", createSegmentContext(options, {
    contextWindow: 272_000, customCompactionEnabled: true,
  })).visible, false);
});

test("remaining context label uses the same foreground for its icon and text across the fill", () => {
  const options = { context: { format: "progress", progress: {
    label: "remaining", fill: "ansi:1", track: "ansi:8", text: "terminal:foreground",
  } } } as const;
  const render = (contextPercent: number | null, contextApproximate = false) => renderSegment("context_pct", createSegmentContext(options, {
    contextWindow: 272_000, contextPercent, contextApproximate,
  })).content;
  const content = render(27);
  assert.equal(stripAnsi(content), "[◫ 73% left]");
  assert.match(content, /\x1b\[39m\x1b\[48;5;1m◫/);
  assert.match(content, /\x1b\[39m\x1b\[48;5;8m73% left/);
  assert.equal(stripAnsi(render(null)), "[◫ ? left]");
  assert.equal(stripAnsi(render(27, true)), "[◫ ~73% left]");
  assert.equal(stripAnsi(render(100)), "[◫ 0% left]");
});

test("percent-used context pill gives the icon and text the same foreground across the fill", () => {
  const config = parseStatusBarConfig({ context: { format: "progress", progress: {
    label: "used", fill: "ansi:1", track: "ansi:8", text: "terminal:foreground",
  } } }, PRESET_NAMES);
  assert.equal(config.segmentOptions.context?.progress?.label, "used");
  const render = (contextPercent: number | null, contextApproximate = false) => renderSegment("context_pct", createSegmentContext(config.segmentOptions, {
    contextWindow: 272_000, contextPercent, contextApproximate,
  })).content;
  const content = render(27.5);
  assert.equal(stripAnsi(content), "[◫ 27% used]");
  assert.match(content, /\x1b\[39m\x1b\[48;5;1m◫/);
  assert.match(content, /\x1b\[39m\x1b\[48;5;8m27% used/);
  assert.equal(stripAnsi(render(null)), "[◫ ? used]");
  assert.equal(stripAnsi(render(27.5, true)), "[◫ ~27% used]");
  assert.equal(stripAnsi(render(100)), "[◫ 100% used]");
});

test("context progress fills the leading cap before the label, without adding padding", () => {
  const style = { fill: "ansi:4", track: "ansi:0" };
  const empty = renderProgressPill("◫ 272k", 0, false, style);
  const early = renderProgressPill("◫ 272k", 2.5, false, style);
  const later = renderProgressPill("◫ 272k", 25, false, style);
  assert.match(empty, /\x1b\[48;5;0m\[/);
  assert.match(early, /\x1b\[48;5;4m\[/);
  assert.doesNotMatch(early, /\x1b\[48;5;4m◫/);
  assert.match(later, /\x1b\[48;5;4m◫/);
  for (const content of [empty, early, later]) {
    assert.equal(stripAnsi(content), "[◫ 272k]");
    assert.equal(visibleWidth(content), 8);
  }
  assert.equal(visibleWidth(renderProgressPill("◫ 272k", 0, false, { width: 10 })), 10);
});

test("RGB progress shades the boundary without changing the icon or number foreground", () => {
  const label = "◫ 272k";
  const render = (percent: number) => renderProgressPill(label, percent, true);
  assert.notEqual(render(2.5), render(8));
  for (const percent of [8, 18, 36, 54, 72, 91]) {
    const line = render(percent);
    assert.equal(stripAnsi(line), `${PILL_LEFT_CAP}${label}${PILL_RIGHT_CAP}`);
    assert.equal(visibleWidth(line), 8);
    const body = line.slice(line.indexOf("\x1b[0m") + 4, line.lastIndexOf("\x1b[38;2;"));
    assert.ok([...body.matchAll(/\x1b\[38;5;(\d+)m/g)].every(([, color]) => color === "15"));
    assert.notEqual(line, render(percent + 1));
  }
  assert.match(render(50), /\x1b\[38;5;15m\x1b\[48;2;50;108;99m◫ 2/);
});

test("context progress does not split a wide custom icon at the fill boundary", () => {
  const content = renderProgressPill("\x1b[31m界\x1b[0m 272k", 25, false, { width: 9, fill: "ansi:4", track: "ansi:0" });
  assert.equal(stripAnsi(content), "[界 272k]");
  assert.equal(visibleWidth(content), 9);
  assert.match(content, /\x1b\[48;5;0m界/);
  assert.doesNotMatch(content, /\x1b\[48;5;4m界/);
  assert.doesNotMatch(content, /\x1b\[31m/);
});

test("Nerd Font caps fill from left to right, with optional accents on the empty caps", () => {
  const style = { fill: "ansi:4", track: "ansi:0" };
  assert.equal(stripAnsi(renderProgressPill("272k", 27, true, style)), `${PILL_LEFT_CAP}272k${PILL_RIGHT_CAP}`);
  for (const [percent, left, right] of [[0, 0, 0], [1, 4, 0], [99, 4, 0], [100, 4, 4]] as const) {
    const content = renderProgressPill("272k", percent, true, style);
    assert.ok(content.startsWith(`\x1b[38;5;${left}m${PILL_LEFT_CAP}`));
    assert.ok(content.endsWith(`\x1b[38;5;${right}m${PILL_RIGHT_CAP}\x1b[0m`));
  }
  const accented = renderProgressPill("272k", 27, true, { ...style, border: "ansi:12" });
  assert.ok(accented.startsWith(`\x1b[38;5;4m${PILL_LEFT_CAP}`));
  assert.ok(accented.endsWith(`\x1b[38;5;12m${PILL_RIGHT_CAP}\x1b[0m`));
});

test("context_pct percent format renders a bare rounded percentage", () => {
  const ctx = createSegmentContext({ context: { format: "percent" } }, {
    contextTokens: 12300,
    contextWindow: 200000,
    contextPercent: 6.15,
  });

  const rendered = renderSegment("context_pct", ctx);
  assert.equal(stripAnsi(rendered.content), "6%");
});

test("context_pct renders unknown usage after compaction", () => {
  const full = createSegmentContext({}, {
    contextTokens: null,
    contextWindow: 200000,
    contextPercent: null,
  });
  const percent = createSegmentContext({ context: { format: "percent" } }, {
    contextTokens: null,
    contextWindow: 200000,
    contextPercent: null,
  });

  assert.equal(stripAnsi(renderSegment("context_pct", full).content), "◫ ?/200k");
  assert.equal(stripAnsi(renderSegment("context_pct", percent).content), "?");
});

test("context_pct marks context estimates as approximate", () => {
  const full = createSegmentContext({}, {
    contextTokens: 18000,
    contextWindow: 272000,
    contextPercent: 6.6176,
    contextApproximate: true,
  });
  const percent = createSegmentContext({ context: { format: "percent" } }, {
    contextTokens: 18000,
    contextWindow: 272000,
    contextPercent: 6.6176,
    contextApproximate: true,
  });

  assert.equal(stripAnsi(renderSegment("context_pct", full).content), "◫ ~18k/272k (6.6%)");
  assert.equal(stripAnsi(renderSegment("context_pct", percent).content), "~7%");
});

test("context_pct percent format keeps threshold colors and drops icons", () => {
  for (const [percent, expected] of [[69, "69%"], [85, "85%"], [95, "95%"]] as const) {
    const ctx = createSegmentContext({ context: { format: "percent" } }, {
      contextTokens: percent,
      contextWindow: 100,
      contextPercent: percent,
    });
    const rendered = renderSegment("context_pct", ctx);
    assert.equal(stripAnsi(rendered.content), expected);
    assert.ok(!rendered.content.includes("◫"), "no context icon in percent mode");
  }
});

// ── cache_read format ───────────────────────────────────────────────────────

test("cache_read defaults to raw token count", () => {
  const ctx = createSegmentContext({}, {
    usageStats: { input: 1000, output: 0, cacheRead: 12300, cacheWrite: 0, cost: 0, subagentCost: 0 },
  });

  const rendered = renderSegment("cache_read", ctx);
  assert.equal(stripAnsi(rendered.content), "cache in: 12k");
});

test("cache_read percent format renders the cache hit rate", () => {
  const ctx = createSegmentContext({ cache_read: { format: "percent" } }, {
    usageStats: { input: 2000, output: 0, cacheRead: 8000, cacheWrite: 0, cost: 0, subagentCost: 0 },
  });

  const rendered = renderSegment("cache_read", ctx);
  assert.equal(stripAnsi(rendered.content), "cache 80%");
});

test("cache_read both format renders raw token count and cache hit rate", () => {
  const ctx = createSegmentContext({ cache_read: { format: "both" } }, {
    usageStats: { input: 2000, output: 0, cacheRead: 8000, cacheWrite: 0, cost: 0, subagentCost: 0 },
  });

  const rendered = renderSegment("cache_read", ctx);
  assert.equal(stripAnsi(rendered.content), "cache in: 8.0k (80%)");
});

test("cache_read hit rate counts cache writes as prompt tokens", () => {
  // One request: 90 uncached, 5000 read, 27009 written. The written tokens are not hits.
  const usage = { input: 90, output: 0, cacheRead: 5000, cacheWrite: 27009, cost: 0, subagentCost: 0 };

  const percent = createSegmentContext({ cache_read: { format: "percent" } }, { usageStats: usage });
  assert.equal(stripAnsi(renderSegment("cache_read", percent).content), "cache 16%");

  const both = createSegmentContext({ cache_read: { format: "both" } }, { usageStats: usage });
  assert.equal(stripAnsi(renderSegment("cache_read", both).content), "cache in: 5.0k (16%)");
});

test("cache_read hit rate is zero when the prompt was only written to the cache", () => {
  const percent = createSegmentContext({ cache_read: { format: "percent" } }, {
    usageStats: { input: 0, output: 0, cacheRead: 0, cacheWrite: 27009, cost: 0, subagentCost: 0 },
  });
  // No cache reads to show, so the segment stays hidden as before.
  assert.deepEqual(renderSegment("cache_read", percent), { content: "", visible: false });
});

test("cache_read percent and both formats handle zero input without NaN", () => {
  const percentCtx = createSegmentContext({ cache_read: { format: "percent" } }, {
    usageStats: { input: 0, output: 0, cacheRead: 5, cacheWrite: 0, cost: 0, subagentCost: 0 },
  });
  assert.equal(stripAnsi(renderSegment("cache_read", percentCtx).content), "cache 100%");

  const bothCtx = createSegmentContext({ cache_read: { format: "both" } }, {
    usageStats: { input: 0, output: 0, cacheRead: 5, cacheWrite: 0, cost: 0, subagentCost: 0 },
  });
  assert.equal(stripAnsi(renderSegment("cache_read", bothCtx).content), "cache in: 5 (100%)");

  const hidden = createSegmentContext({ cache_read: { format: "both" } });
  assert.deepEqual(renderSegment("cache_read", hidden), { content: "", visible: false });
});

test("parseStatusBarConfig accepts the request cache_read format", () => {
  const request = parseStatusBarConfig({ cache_read: { format: "request" } }, PRESET_NAMES);
  const sessionRequest = parseStatusBarConfig({ cache_read: { format: "session-request" } }, PRESET_NAMES);

  assert.equal(request.segmentOptions.cache_read?.format, "request");
  assert.equal(sessionRequest.segmentOptions.cache_read?.format, "session-request");
});

// ── cache_read request format ───────────────────────────────────────────────

test("cache_read request format renders the latest request's hit rate, counting cache writes", () => {
  // One request: 90 uncached, 5000 read, 27009 written. Session totals are deliberately different.
  const ctx = createSegmentContext({ cache_read: { format: "request" } }, {
    usageStats: { input: 1000, output: 0, cacheRead: 9000, cacheWrite: 27009, cost: 0, subagentCost: 0 },
    lastRequestCache: { input: 90, cacheRead: 5000, cacheWrite: 27009 },
  });

  assert.equal(stripAnsi(renderSegment("cache_read", ctx).content), "cache 16%");
});

test("cache_read request format shows a placeholder until a request completes after a reset", () => {
  const ctx = createSegmentContext({ cache_read: { format: "request" } }, {
    usageStats: { input: 0, output: 0, cacheRead: 8000, cacheWrite: 0, cost: 0, subagentCost: 0 },
  });

  assert.equal(stripAnsi(renderSegment("cache_read", ctx).content), "cache --");
});

test("cache_read request format shows a request with no prompt tokens as a placeholder", () => {
  const ctx = createSegmentContext({ cache_read: { format: "request" } }, {
    usageStats: { input: 0, output: 0, cacheRead: 5, cacheWrite: 0, cost: 0, subagentCost: 0 },
    lastRequestCache: { input: 0, cacheRead: 0, cacheWrite: 0 },
  });

  assert.equal(stripAnsi(renderSegment("cache_read", ctx).content), "cache --");
});

test("cache_read request format stays visible for a request that only wrote to the cache", () => {
  const ctx = createSegmentContext({ cache_read: { format: "request" } }, {
    usageStats: { input: 0, output: 0, cacheRead: 0, cacheWrite: 27009, cost: 0, subagentCost: 0 },
    lastRequestCache: { input: 90, cacheRead: 0, cacheWrite: 27009 },
  });

  assert.equal(stripAnsi(renderSegment("cache_read", ctx).content), "cache 0%");
  assert.deepEqual(
    renderSegment("cache_read", createSegmentContext({ cache_read: { format: "request" } })),
    { content: "", visible: false },
  );
});

test("cache_read request format colors the hit rate by band", () => {
  // Tag each theme color so the test can read which band was applied.
  const taggedTheme = { fg: (color: string, text: string) => `<${color}>${text}</>`, bg: (_c: string, t: string) => t, bold: (t: string) => t };
  const bandFor = (rate: number): string => {
    const ctx = createSegmentContext({ cache_read: { format: "request" } }, {
      theme: taggedTheme,
      usageStats: { input: 0, output: 0, cacheRead: 1, cacheWrite: 0, cost: 0, subagentCost: 0 },
      lastRequestCache: { input: 100 - rate, cacheRead: rate, cacheWrite: 0 },
    });
    return renderSegment("cache_read", ctx).content;
  };

  assert.equal(bandFor(29), "<error>cache 29%</>");
  assert.equal(bandFor(30), "<warning>cache 30%</>");
  assert.equal(bandFor(69), "<warning>cache 69%</>");
  assert.equal(bandFor(70), "<success>cache 70%</>");
});

test("cache_read request format colors can be overridden through the colors config", () => {
  const taggedTheme = { fg: (color: string, text: string) => `<${color}>${text}</>`, bg: (_c: string, t: string) => t, bold: (t: string) => t };
  const ctx = createSegmentContext({ cache_read: { format: "request" } }, {
    theme: taggedTheme,
    colors: { cacheHitWarn: "accent" },
    usageStats: { input: 50, output: 0, cacheRead: 50, cacheWrite: 0, cost: 0, subagentCost: 0 },
    lastRequestCache: { input: 50, cacheRead: 50, cacheWrite: 0 },
  });

  assert.equal(renderSegment("cache_read", ctx).content, "<accent>cache 50%</>");
});

// ── cache_read session-request format ───────────────────────────────────────

test("cache_read session-request format shows the session rate and the latest request's rate", () => {
  // Session: 9000 read of 37009 prompt tokens (24%). Latest request: 5000 read of 32099 (16%).
  const ctx = createSegmentContext({ cache_read: { format: "session-request" } }, {
    usageStats: { input: 1000, output: 0, cacheRead: 9000, cacheWrite: 27009, cost: 0, subagentCost: 0 },
    lastRequestCache: { input: 90, cacheRead: 5000, cacheWrite: 27009 },
  });

  assert.equal(stripAnsi(renderSegment("cache_read", ctx).content), `cache 24%${SEP_DOT}last 16%`);
});

test("cache_read session-request format shows a placeholder for the latest request until one completes", () => {
  const ctx = createSegmentContext({ cache_read: { format: "session-request" } }, {
    usageStats: { input: 0, output: 0, cacheRead: 8000, cacheWrite: 0, cost: 0, subagentCost: 0 },
  });

  assert.equal(stripAnsi(renderSegment("cache_read", ctx).content), `cache 100%${SEP_DOT}last --`);
});

test("cache_read session-request format colors each rate by its own band", () => {
  const taggedTheme = { fg: (color: string, text: string) => `<${color}>${text}</>`, bg: (_c: string, t: string) => t, bold: (t: string) => t };
  const ctx = createSegmentContext({ cache_read: { format: "session-request" } }, {
    theme: taggedTheme,
    usageStats: { input: 50, output: 0, cacheRead: 50, cacheWrite: 0, cost: 0, subagentCost: 0 },
    lastRequestCache: { input: 90, cacheRead: 10, cacheWrite: 0 },
  });

  assert.equal(renderSegment("cache_read", ctx).content, `<warning>cache 50%</>${SEP_DOT}<error>last 10%</>`);
});

test("cache_read session-request format is hidden without cache activity", () => {
  const ctx = createSegmentContext({ cache_read: { format: "session-request" } });

  assert.deepEqual(renderSegment("cache_read", ctx), { content: "", visible: false });
});

// ── queue segment ──────────────────────────────────────────────────────────

test("queue segment hides when empty", () => {
  const ctx = createSegmentContext();
  assert.deepEqual(renderSegment("queue", ctx), { content: "", visible: false });
});

test("queue segment summarizes queued and blocked items", () => {
  const ctx = createSegmentContext({}, {
    queueSummary: { queueCount: 2, blockedCount: 1, compacting: false, leadingText: "fix README", leadingIntent: "post-compact", leadingStatus: "blocked" },
  });

  assert.equal(stripAnsi(renderSegment("queue", ctx).content), "q 2 · blocked 1");
});

test("queue segment highlights compaction-held prompts", () => {
  const ctx = createSegmentContext({}, {
    queueSummary: { queueCount: 1, blockedCount: 0, compacting: true, leadingText: "run after compact", leadingIntent: "post-compact", leadingStatus: "queued" },
  });

  assert.equal(stripAnsi(renderSegment("queue", ctx).content), "compact q 1");
});

// ── config parsing / merging ────────────────────────────────────────────────

test("parseStatusBarConfig accepts context and cache_read formats", () => {
  const config = parseStatusBarConfig({
    context: { format: "tokens" },
    cache_read: { format: "both" },
  }, PRESET_NAMES);

  assert.equal(config.segmentOptions.context?.format, "tokens");
  assert.equal(config.segmentOptions.cache_read?.format, "both");
});

test("parseStatusBarConfig validates context progress sizing and colors", () => {
  const valid = parseStatusBarConfig({
    context: { format: "progress", progress: { label: "remaining", width: 20, border: "ANSI:12", fill: "#2070af", track: "TERMINAL:BACKGROUND", text: "terminal:foreground" } },
  }, PRESET_NAMES);
  assert.deepEqual(valid.segmentOptions.context, {
    format: "progress", progress: { label: "remaining", width: 20, border: "ansi:12", fill: "#2070af", track: "terminal:background", text: "terminal:foreground" },
  });
  const invalid = parseStatusBarConfig({
    context: { format: "progress", progress: { width: 1e6, border: "terminal:background", fill: "#xyz", track: "red", text: "bogus" } },
  }, PRESET_NAMES);
  assert.deepEqual(invalid.segmentOptions.context, { format: "progress", progress: {} });
});

test("parseStatusBarConfig ignores invalid format values", () => {
  const config = parseStatusBarConfig({
    context: { format: "bogus" },
    cache_read: { format: 42 },
  }, PRESET_NAMES);

  assert.equal(config.segmentOptions.context?.format, undefined);
  assert.equal(config.segmentOptions.cache_read?.format, undefined);
});

test("parseStatusBarConfig defaults to upstream rendering when options are absent", () => {
  const config = parseStatusBarConfig({}, PRESET_NAMES);
  assert.equal(config.segmentOptions.context, undefined);
  assert.equal(config.segmentOptions.cache_read, undefined);
});

test("mergeSegmentOptions merges context and cache_read per key", () => {
  const merged = mergeSegmentOptions(
    { context: { format: "percent" }, cache_read: { format: "percent" } },
    { context: { format: "full" }, cache_read: { format: "both" } },
  );

  assert.equal(merged.context?.format, "full");
  assert.equal(merged.cache_read?.format, "both");
});
