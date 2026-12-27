import assert from "node:assert/strict";
import { test } from "node:test";
import { NERD_ICONS } from "../icons.ts";
import { mergeSegmentOptions, mergeSegmentsWithCustomItems, parseStatusBarConfig } from "../status-bar-config.ts";
import { PRESETS, getPreset } from "../presets.ts";
import type { StatusLinePreset } from "../types.ts";

const presetNames = Object.keys(PRESETS) as StatusLinePreset[];

test("a fresh install uses the fork's status bar layout and palette", () => {
  const config = parseStatusBarConfig(undefined, presetNames);
  assert.deepEqual(parseStatusBarConfig({}, presetNames), config);
  assert.deepEqual(parseStatusBarConfig("default", presetNames), config);
  assert.deepEqual(parseStatusBarConfig({ preset: "default" }, presetNames), config);

  const preset = getPreset(config.preset);
  assert.deepEqual(mergeSegmentsWithCustomItems(preset, config.customItems, { layout: config.layout }), {
    leftSegments: ["path", "git", "model", "thinking", "shell_mode"],
    rightSegments: ["token_in", "token_out", "context_pct", "cost", "queue"],
    secondarySegments: ["extension_statuses"],
  });
  const options = mergeSegmentOptions(preset.segmentOptions, config.segmentOptions);
  assert.equal(options.git?.polling, "branch");
  assert.equal(options.git?.statusTtlMs, 15_000);
  assert.equal(options.path?.mode, "basename");
  assert.equal(options.model?.showThinkingLevel, false);
  assert.equal(options.context?.format, "tokens");
  assert.equal(options.cost?.subscriptionDisplay, "reported-cost");

  assert.equal(config.placement, "below");
  assert.equal(config.secondaryOverflow, "drop");
  assert.equal(config.pills, true);
  assert.equal(config.bold, true);
  assert.equal(config.nerdFonts, true);
  assert.equal(config.alwaysShowTokens, true);
  assert.equal(config.pillBackground, "terminal:background");
  assert.equal(config.pillForeground, "terminal:foreground");
  assert.deepEqual(config.pillColors, {
    token_in: "terminal:bright-blue",
    token_out: "terminal:bright-blue",
    context_pct: "terminal:bright-blue",
    cost: "terminal:bright-yellow",
    model: "terminal:bright-magenta",
    thinking: "terminal:bright-cyan",
    path: "terminal:bright-blue",
    git: "terminal:bright-cyan",
    gitClean: "terminal:bright-green",
    gitDirty: "terminal:bright-red",
    shell_mode: "terminal:bright-green",
    queue: "terminal:bright-yellow",
  });
  assert.deepEqual(config.pillTextColors, Object.fromEntries(Object.keys(config.pillColors).map((id) => [id, "terminal:black"])));
  assert.deepEqual(config.pillGroups, [["token_in", "token_out", "context_pct"], ["model", "thinking"], ["path", "git"]]);
  assert.equal(NERD_ICONS.branch, "󰘬");
});

test("explicit settings and alternative presets can replace the default look", () => {
  const config = parseStatusBarConfig({
    placement: "above",
    pills: false,
    bold: false,
    nerdFonts: false,
    alwaysShowTokens: false,
    pillColors: {},
    pillTextColors: {},
    pillGroups: [],
    layout: { left: ["model"], right: [] },
    git: { polling: "full", statusTtlMs: 0 },
    context: { format: "percent" },
  }, presetNames);
  assert.equal(config.placement, "above");
  assert.equal(config.pills, false);
  assert.equal(config.bold, false);
  assert.equal(config.nerdFonts, false);
  assert.equal(config.alwaysShowTokens, false);
  assert.deepEqual(config.pillColors, {});
  assert.deepEqual(config.pillTextColors, {});
  assert.deepEqual(config.pillGroups, []);
  assert.deepEqual(config.layout, { left: ["model"], right: [] });
  const options = mergeSegmentOptions(getPreset(config.preset).segmentOptions, config.segmentOptions);
  assert.equal(options.git?.polling, "full");
  assert.equal(options.git?.statusTtlMs, 0);
  assert.equal(options.context?.format, "percent");

  const ascii = parseStatusBarConfig("ascii", presetNames);
  assert.equal(ascii.preset, "ascii");
  assert.equal(ascii.pills, false);
  assert.equal(ascii.nerdFonts, false);
  assert.equal(getPreset(ascii.preset).separator, "ascii");
});
