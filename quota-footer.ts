import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { ansi } from "./colors.ts";
import { PILL_LEFT_CAP, PILL_RIGHT_CAP } from "./pills.ts";
import type { QuotaDisplay, QuotaTone } from "./quota-pace.ts";

const colors: Record<QuotaTone, { fg: ThemeColor; bg: Parameters<Theme["getBgAnsi"]>[0] }> = {
  neutral: { fg: "text", bg: "toolPendingBg" },
  warning: { fg: "warning", bg: "selectedBg" },
  danger: { fg: "error", bg: "toolErrorBg" },
};

export function fitQuotaFooter(quota: QuotaDisplay, width: number, theme: Pick<Theme, "getFgAnsi" | "getBgAnsi">, nerdFonts: boolean): string {
  const { fg, bg } = colors[quota.tone];
  const ink = theme.getFgAnsi(fg);
  const background = theme.getBgAnsi(bg);
  // The caps use foreground ink matching the pill's fill (RGB or indexed).
  const capInk = background.replace(/^\x1b\[48;/, "\x1b[38;");
  const filled = capInk !== background;
  // A terminal-default panel color has no matching foreground escape. Use
  // theme ink as the fill via reverse video, so system themes still get a pill.
  const fallbackInk = quota.tone === "neutral" ? theme.getFgAnsi("accent") : ink;
  const paint = filled ? `${ink}${background}` : `${fallbackInk}\x1b[49;7m`;
  const cap = filled ? capInk : fallbackInk;
  const pill = (text: string) => nerdFonts
    ? `${cap}${PILL_LEFT_CAP}${ansi.reset}${paint}${text}${ansi.reset}${cap}${PILL_RIGHT_CAP}${ansi.reset}`
    : `${paint}[${text}]${ansi.reset}`;
  const { remaining, windowPeriod } = quota;
  const percent = remaining > 0 && remaining < 0.1 ? "<0.1%" : `${Math.round(remaining * 10) / 10}%`;
  const label = `${percent} left`;
  const period = windowPeriod === "7d" ? "Weekly" : windowPeriod === "1d" ? "Daily" : windowPeriod;
  const fullPill = pill(period ? `${period} ${label}` : label);
  const compactPill = pill(label);
  const countdown = quota.countdown ? ` ${ink}↻ ${quota.countdown}${ansi.reset}` : "";
  const credits = quota.manualResets ? `${theme.getFgAnsi("accent")}${quota.manualResets} manual ${quota.manualResets === 1 ? "reset" : "resets"}${ansi.reset} ` : "";
  return [credits + fullPill + countdown, fullPill + countdown, fullPill, compactPill + countdown, compactPill]
    .find(candidate => visibleWidth(candidate) <= width) ?? "";
}

/** Caller reserves enough columns for the quota before fitting the other segments. */
export function alignQuotaFooter(left: string, quota: string, width: number, padding: number): string {
  if (!quota) return left;
  const gap = Math.max(0, width - padding - visibleWidth(left) - visibleWidth(quota));
  return `${left}${" ".repeat(gap)}${quota}${" ".repeat(padding)}`;
}
