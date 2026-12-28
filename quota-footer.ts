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
  const percent = `${quota.used}%`;
  const chip = (label: string) => `\x1b[38;2;${fg};48;2;${bg}m ${label} ${reset}`;
  const fullChip = chip(`${percent} used`);
  const countdown = quota.countdown ? ` \x1b[38;2;${fg}m↻ ${quota.countdown}${reset}` : "";
  const compactChip = chip(percent);
  const credits = quota.manualResets ? `\x1b[38;2;137;184;238m${quota.manualResets} manual ${quota.manualResets === 1 ? "reset" : "resets"}${reset} ` : "";
  return [credits + fullChip + countdown, fullChip + countdown, compactChip + countdown, fullChip, compactChip]
    .find(candidate => visibleWidth(candidate) <= width) ?? "";
}

/** Keep the self-styled context pill (including its icon) ahead of quota decorations. */
export function fitQuotaRail(quota: QuotaDisplay, width: number, context: string, separator: string): { content: string; includesContext: boolean } {
  const contextWidth = visibleWidth(context);
  if (!context || contextWidth > width) return { content: fitQuotaFooter(quota, width), includesContext: false };
  const chip = fitQuotaFooter(quota, width - contextWidth - visibleWidth(separator));
  return { content: chip ? `${context}${separator}${chip}` : context, includesContext: true };
}

/** Caller reserves enough columns for the quota before fitting the other segments. */
export function alignQuotaFooter(left: string, quota: string, width: number, padding: number): string {
  if (!quota) return left;
  const gap = Math.max(0, width - padding - visibleWidth(left) - visibleWidth(quota));
  return `${left}${" ".repeat(gap)}${quota}${" ".repeat(padding)}`;
}
