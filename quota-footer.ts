import { visibleWidth } from "@earendil-works/pi-tui";
import type { QuotaDisplay, QuotaTone } from "./quota-pace.ts";

const palette: Record<QuotaTone, { fg: string; bg: string }> = {
  neutral: { fg: "195;219;241", bg: "37;54;71" },
  warning: { fg: "244;200;121", bg: "69;53;25" },
  danger: { fg: "255;162;170", bg: "73;39;44" },
};
const reset = "\x1b[0m";

export function fitQuotaFooter(quota: QuotaDisplay, width: number): string {
  const { fg, bg } = palette[quota.tone];
  const { remaining } = quota;
  const percent = remaining > 0 && remaining < 0.1 ? "<0.1%" : `${Math.round(remaining * 10) / 10}%`;
  const label = `${percent} left`;
  const chip = (text: string) => `\x1b[38;2;${fg};48;2;${bg}m ${text} ${reset}`;
  const fullChip = chip(`Quota ${label}`);
  const countdown = quota.countdown ? ` \x1b[38;2;${fg}m↻ ${quota.countdown}${reset}` : "";
  const compactChip = chip(label);
  const credits = quota.manualResets ? `\x1b[38;2;137;184;238m${quota.manualResets} manual ${quota.manualResets === 1 ? "reset" : "resets"}${reset} ` : "";
  return [credits + fullChip + countdown, fullChip + countdown, compactChip + countdown, fullChip, compactChip]
    .find(candidate => visibleWidth(candidate) <= width) ?? "";
}

/** Caller reserves enough columns for the quota before fitting the other segments. */
export function alignQuotaFooter(left: string, quota: string, width: number, padding: number): string {
  if (!quota) return left;
  const gap = Math.max(0, width - padding - visibleWidth(left) - visibleWidth(quota));
  return `${left}${" ".repeat(gap)}${quota}${" ".repeat(padding)}`;
}
