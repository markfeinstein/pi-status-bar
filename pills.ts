// Pill rendering: wrap status segments in rounded half-circle caps with a
// solid background fill. Rounded caps require a Nerd Font. Colors may use
// truecolor hex values, ANSI palette indexes, or named terminal color slots.
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { ansi } from "./colors.ts";
import type { ContextProgressOptions } from "./types.ts";

/** Left rounded cap (nf-ple-left_half_circle_thick, U+E0B6). */
export const PILL_LEFT_CAP = "\uE0B6";
/** Right rounded cap (nf-ple-right_half_circle_thick, U+E0B4). */
export const PILL_RIGHT_CAP = "\uE0B4";

/** Default pill background when none is configured. */
export const DEFAULT_PILL_BACKGROUND = "#3b4252";
export const TERMINAL_BACKGROUND = "terminal:background";
export const TERMINAL_FOREGROUND = "terminal:foreground";

const TERMINAL_PALETTE_INDEX: Readonly<Record<string, number>> = {
  "terminal:black": 0,
  "terminal:red": 1,
  "terminal:green": 2,
  "terminal:yellow": 3,
  "terminal:blue": 4,
  "terminal:magenta": 5,
  "terminal:cyan": 6,
  "terminal:white": 7,
  "terminal:bright-black": 8,
  "terminal:bright-red": 9,
  "terminal:bright-green": 10,
  "terminal:bright-yellow": 11,
  "terminal:bright-blue": 12,
  "terminal:bright-magenta": 13,
  "terminal:bright-cyan": 14,
  "terminal:bright-white": 15,
};

export function isTerminalPaletteColor(color: string): boolean {
  return Object.hasOwn(TERMINAL_PALETTE_INDEX, color);
}

function ansiPaletteIndex(color: string): number | null {
  const match = /^ansi:([0-9]|1[0-5])$/.exec(color);
  return match ? Number.parseInt(match[1]!, 10) : (TERMINAL_PALETTE_INDEX[color] ?? null);
}

function hexToRgb(hex: string): [number, number, number] {
  const value = hex.slice(1);
  return [
    Number.parseInt(value.slice(0, 2), 16),
    Number.parseInt(value.slice(2, 4), 16),
    Number.parseInt(value.slice(4, 6), 16),
  ];
}

function bgAnsi(color: string): string {
  if (color === TERMINAL_BACKGROUND) return "\x1b[49m";
  const paletteIndex = ansiPaletteIndex(color);
  return paletteIndex === null
    ? ansi.getBgAnsi(...hexToRgb(color))
    : ansi.getBgAnsi256(paletteIndex);
}

function fgAnsi(color: string): string {
  if (color === "default" || color === TERMINAL_FOREGROUND) return "\x1b[39m";
  const paletteIndex = ansiPaletteIndex(color);
  return paletteIndex === null
    ? ansi.getFgAnsi(...hexToRgb(color))
    : ansi.getFgAnsi256(paletteIndex);
}

const progressLabelGraphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const partialFill = ["", "▏", "▎", "▍", "▌", "▋", "▊", "▉"];

/** Render a single-row progress track, keeping wide icons and graphemes intact. */
export function renderProgressPill(label: string, percent: number | null, nerdFonts: boolean, options: ContextProgressOptions = {}): string {
  const plainLabel = stripTerminalSequences(label).replace(/[\x00-\x1f\x7f-\x9f]/g, "");
  const labelWidth = visibleWidth(plainLabel);
  const width = Math.max(options.width ?? 10, labelWidth + 2);
  const fraction = percent !== null && Number.isFinite(percent) ? Math.max(0, Math.min(1, percent / 100)) : 0;
  const eighths = fraction > 0 ? Math.max(1, Math.floor(width * 8 * fraction)) : 0;
  const target = Math.floor(eighths / 8);
  const fillColor = options.fill ?? "#2e71cf";
  const trackColor = options.track ?? "#263249";
  const textColor = options.text ?? "terminal:bright-white";
  const leftPadding = Math.floor((width - labelWidth) / 2);
  const body = " ".repeat(leftPadding) + plainLabel + " ".repeat(width - labelWidth - leftPadding);
  let filled = 0;
  let fillEnd = 0;
  for (const { segment, index } of progressLabelGraphemes.segment(body)) {
    if (filled === target) break;
    const next = filled + visibleWidth(segment);
    if (next > target) break;
    filled = next;
    fillEnd = index + segment.length;
  }
  const reset = ansi.reset;
  const cap = (glyph: string, bodyColor: string) => {
    const color = options.border ?? (nerdFonts ? bodyColor : textColor);
    return color === TERMINAL_BACKGROUND ? " " : `${fgAnsi(color)}${glyph}${reset}`;
  };
  const filledBody = filled ? bgAnsi(fillColor) + body.slice(0, fillEnd) : "";
  // Use a fractional block in a blank cell only, never over the icon or label.
  // That makes the first few percent visible without changing the pill width.
  const inPadding = fillEnd < leftPadding || fillEnd >= leftPadding + plainLabel.length;
  const edge = filled === target && inPadding && body[fillEnd] === " " && fillColor !== TERMINAL_BACKGROUND
    ? partialFill[eighths % 8] : "";
  const unfilledBody = filled < width
    ? bgAnsi(trackColor) + (edge ? fgAnsi(fillColor) + edge + fgAnsi(textColor) : "") + body.slice(fillEnd + (edge ? 1 : 0))
    : "";
  return cap(nerdFonts ? PILL_LEFT_CAP : "[", filled || edge ? fillColor : trackColor)
    + fgAnsi(textColor) + filledBody + unfilledBody + reset
    + cap(nerdFonts ? PILL_RIGHT_CAP : "]", filled === width ? fillColor : trackColor);
}

function stripSgr(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, "");
}

function coloredPillBody(content: string, textHex: string, iconHex?: string): string {
  const plain = stripSgr(content);
  if (!iconHex) {
    return `${fgAnsi(textHex)}${plain}`;
  }

  const iconBoundary = plain.indexOf(" ");
  if (iconBoundary <= 0) {
    return `${fgAnsi(textHex)}${plain}`;
  }

  return `${fgAnsi(iconHex)}${plain.slice(0, iconBoundary)}${fgAnsi(textHex)}${plain.slice(iconBoundary)}`;
}

export interface PillSegment {
  id?: string;
  content: string;
  bg: string;
  /** Optional text color. When set, the segment's own colors are replaced. */
  fg?: string;
  /** Optional color for the leading icon token before the first space. */
  iconFg?: string;
  leadingSpace?: boolean;
  trailingSpace?: boolean;
}

const NO_TRAILING_SPACE = new Set([
  "token_in",
  "token_out",
  "cache_read",
  "cache_write",
  "thinking",
  "git",
  "cost",
]);

/** Wrap one pre-rendered segment in a filled pill. */
export function wrapInPill(content: string, bgHex: string): string {
  return wrapInPillGroup([{ content, bg: bgHex }]);
}

/**
 * Render one pill that may contain multiple adjacent segments. Each segment can
 * use a distinct background; only the outer edges receive rounded caps.
 */
export function wrapInPillGroup(items: readonly PillSegment[], bold = false): string {
  if (items.length === 0) return "";

  const reset = ansi.reset;
  const boldAnsi = bold ? "\x1b[1m" : "";
  const leftBackground = items[0]!.bg;
  let output = leftBackground === TERMINAL_BACKGROUND
    ? ""
    : `${fgAnsi(leftBackground)}${PILL_LEFT_CAP}${reset}`;

  for (const item of items) {
    const leadingSpace = item.leadingSpace ? " " : "";
    const trailingSpace = item.trailingSpace === false ? "" : " ";
    if (item.fg === TERMINAL_BACKGROUND) {
      if (item.bg === TERMINAL_BACKGROUND) {
        output += `${reset}\x1b[49;39m${boldAnsi}${leadingSpace}${stripSgr(item.content)}${trailingSpace}${reset}`;
      } else {
        output += `${reset}${fgAnsi(item.bg)}${boldAnsi}\x1b[7m${leadingSpace}${stripSgr(item.content)}${trailingSpace}\x1b[27m${reset}`;
      }
      continue;
    }

    const background = bgAnsi(item.bg);
    const body = item.fg
      ? `${boldAnsi}${coloredPillBody(item.content, item.fg, item.iconFg)}`
      : item.content.split(reset).join(`${reset}${background}${boldAnsi}`);
    output += `${background}${leadingSpace}${boldAnsi}${body}${trailingSpace}`;
  }

  const rightBackground = items[items.length - 1]!.bg;
  output += rightBackground === TERMINAL_BACKGROUND
    ? reset
    : `${reset}${fgAnsi(rightBackground)}${PILL_RIGHT_CAP}${reset}`;
  return output;
}

/**
 * Partition ordered visible segments into pill units. Adjacent segments in the
 * same configured group share one capsule; all other segments get their own.
 */
export function buildPillUnits(
  parts: readonly { id: string; content: string; pillColorKey?: string }[],
  groups: readonly (readonly string[])[],
  colors: Readonly<Record<string, string>>,
  defaultBg: string,
  fgColors: Readonly<Record<string, string>> = {},
  defaultFg = "",
  iconColors: Readonly<Record<string, string>> = {},
  defaultIconFg = "",
): PillSegment[][] {
  const groupIndexOf = (id: string): number => groups.findIndex((group) => group.includes(id));
  const units: PillSegment[][] = [];
  let currentGroup: number | null = null;

  for (const part of parts) {
    const groupIndex = groupIndexOf(part.id);
    const continuesGroup = groupIndex !== -1 && groupIndex === currentGroup && units.length > 0;
    const stateForeground = part.pillColorKey ? fgColors[part.pillColorKey] : undefined;
    const foreground = stateForeground ?? fgColors[part.id] ?? defaultFg;
    const stateIconForeground = part.pillColorKey ? iconColors[part.pillColorKey] : undefined;
    const iconForeground = foreground ? (stateIconForeground ?? iconColors[part.id] ?? defaultIconFg) : "";
    const segment: PillSegment = {
      id: part.id,
      content: part.content,
      bg: (part.pillColorKey ? colors[part.pillColorKey] : undefined) ?? colors[part.id] ?? defaultBg,
      leadingSpace: continuesGroup,
      trailingSpace: !NO_TRAILING_SPACE.has(part.id),
      ...(foreground ? { fg: foreground } : {}),
      ...(iconForeground ? { iconFg: iconForeground } : {}),
    };

    if (continuesGroup) {
      units[units.length - 1]!.push(segment);
    } else {
      units.push([segment]);
      currentGroup = groupIndex === -1 ? null : groupIndex;
    }
  }

  return units;
}
