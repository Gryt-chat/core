/* A conversation's look, shared by everyone in it. No theme at all is "Default".
   gryt-core's dm_theme.rs holds the same presets and rules; its fixtures come from this file. */

import { DM_THEME_PATTERN_IDS } from "./themePatterns.ts";
import { DM_THEME_PRESETS } from "./themePresets.ts";

export type DmThemeFill =
  | { kind: "solid"; color: string }
  | { kind: "gradient"; from: string; to: string };

export type DmThemeBackground = { kind: "none" } | DmThemeFill;

export type DmThemeMode = "light" | "dark";

export interface DmThemeLook {
  /** Your own bubbles. */
  sent: DmThemeFill;
  /** Everyone else's bubbles. */
  received: string;
  background: DmThemeBackground;
}

export const DM_THEME_PATTERN_FADES = ["none", "top", "bottom", "left", "right", "radial"] as const;
export type DmThemePatternFade = (typeof DM_THEME_PATTERN_FADES)[number];

/** A card pattern drawn behind the messages, with the card's field names minus the `p`. The same in both modes. */
export interface DmThemePattern {
  id: string;
  scale?: number;
  rotate?: number;
  opacity?: number;
  fade?: DmThemePatternFade;
  ink?: string;
  stroke?: number;
  seed?: number;
  icon?: string;
  emoji?: string;
}

/** The card's ranges (@gryt/ui TUNING). Opacity is percent; the card's 40 is the most a pattern gets. */
export const DM_THEME_PATTERN_RANGES = {
  scale: [50, 300],
  rotate: [0, 359],
  opacity: [3, 40],
  stroke: [40, 300],
  seed: [0, 65535],
} as const;

/** What the server stores, the same in both modes. A preset's colours are a fallback for a client without it. */
export interface DmTheme extends DmThemeLook {
  /** A preset id, or "custom". */
  id: string;
  pattern?: DmThemePattern;
}

export interface DmThemePreset {
  id: string;
  name: string;
  group: "colours" | "patterns" | "app";
  /** The @gryt/theme collection an app preset comes from. */
  collection?: string;
  pattern?: DmThemePattern;
  light: DmThemeLook;
  dark: DmThemeLook;
}

/** The only keys a stored theme has. The server refuses others and the parser keeps no others. */
export const DM_THEME_KEYS = ["id", "sent", "received", "background", "pattern"] as const;
export const DM_THEME_PATTERN_KEYS = ["id", "scale", "rotate", "opacity", "fade", "ink", "stroke", "seed", "icon", "emoji"] as const;
/** The whole stored theme, as JSON, at most. The servers refuse a bigger one. */
export const DM_THEME_MAX_BYTES = 1024;

/** The only app tokens (@gryt/theme colour keys) a theme may override. Main text, status colours, fonts and sizes stay the app's. */
export const DM_THEME_TOKENS = ["accent", "onAccent", "bg", "surface", "surfaceRaised", "muted"] as const;
export type DmThemeToken = (typeof DM_THEME_TOKENS)[number];

const solid = (color: string): DmThemeFill => ({ kind: "solid", color });
const gradient = (from: string, to: string): DmThemeFill => ({ kind: "gradient", from, to });
const none: DmThemeBackground = { kind: "none" };
export const DM_THEME_MIN_CONTRAST = 4.5;

const HEX = /^#[0-9a-fA-F]{6}$/;
const ID = /^[a-z0-9-]{1,32}$/;
const ICON = /^[a-z0-9-]{1,48}$/;

function luminance(hex: string): number {
  const channel = (i: number) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

/** WCAG contrast ratio between two #rrggbb colours. */
export function contrastRatio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

function stops(fill: DmThemeFill): string[] {
  return fill.kind === "solid" ? [fill.color] : [fill.from, fill.to];
}

function worst(fill: DmThemeFill, text: string): number {
  return Math.min(...stops(fill).map((c) => contrastRatio(c, text)));
}

/** Bubble text is derived, never picked: white or black, whichever reads better over every stop. */
export function dmThemeText(fill: DmThemeFill): "#ffffff" | "#000000" {
  return worst(fill, "#ffffff") >= worst(fill, "#000000") ? "#ffffff" : "#000000";
}

function readable(fill: DmThemeFill): boolean {
  return worst(fill, dmThemeText(fill)) >= DM_THEME_MIN_CONTRAST;
}

function colour(value: unknown): string | null {
  return typeof value === "string" && HEX.test(value) ? value.toLowerCase() : null;
}

function fill(value: unknown): DmThemeFill | null {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  if (v.kind === "solid") {
    const color = colour(v.color);
    return color ? { kind: "solid", color } : null;
  }
  if (v.kind === "gradient") {
    const from = colour(v.from);
    const to = colour(v.to);
    return from && to ? { kind: "gradient", from, to } : null;
  }
  return null;
}

function int(value: unknown, [min, max]: readonly [number, number]): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? value : undefined;
}

/* The card's emoji rule (1 to 96 printable code points), and at least one past ASCII, so a
   server's custom emoji id, which means nothing in a DM, is dropped. */
function emoji(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const codes = [...value].map((c) => c.codePointAt(0) ?? 0);
  const printable = codes.every((n) => n > 0x1f && (n < 0x7f || n > 0x9f));
  return codes.length >= 1 && codes.length <= 96 && printable && codes.some((n) => n > 0x7f) ? value : undefined;
}

/** A pattern id this version can't draw means no pattern. A field out of the card's range is dropped. */
function pattern(value: unknown): DmThemePattern | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const v = value as Record<string, unknown>;
  if (typeof v.id !== "string" || !DM_THEME_PATTERN_IDS.includes(v.id)) return undefined;
  const r = DM_THEME_PATTERN_RANGES;
  const out: DmThemePattern = { id: v.id };
  const set = <K extends keyof DmThemePattern>(key: K, x: DmThemePattern[K] | undefined) => {
    if (x !== undefined) out[key] = x;
  };
  set("scale", int(v.scale, r.scale));
  set("rotate", int(v.rotate, r.rotate));
  set("opacity", int(v.opacity, r.opacity));
  set("fade", DM_THEME_PATTERN_FADES.find((f) => f === v.fade));
  set("ink", colour(v.ink) ?? undefined);
  set("stroke", int(v.stroke, r.stroke));
  set("seed", int(v.seed, r.seed));
  set("icon", typeof v.icon === "string" && ICON.test(v.icon) ? v.icon : undefined);
  set("emoji", emoji(v.emoji));
  return out;
}

/** A theme from someone else's client, or null when it can't be drawn readably. A background kind this version doesn't know draws as none. */
export function parseDmTheme(value: unknown): DmTheme | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.id !== "string" || !ID.test(v.id)) return null;
  const sent = fill(v.sent);
  const received = colour(v.received);
  if (!sent || !received || !readable(sent)) return null;
  const p = pattern(v.pattern);
  return { id: v.id, sent, received, background: fill(v.background) ?? { kind: "none" }, ...(p && { pattern: p }) };
}

export function dmThemePreset(id: string): DmThemePreset | null {
  return DM_THEME_PRESETS.find((p) => p.id === id) ?? null;
}

/** What to store for a preset: its id, with the dark look as the fallback. */
export function dmThemeOfPreset(preset: DmThemePreset): DmTheme {
  return { id: preset.id, ...preset.dark, ...(preset.pattern && { pattern: preset.pattern }) };
}

const INK: Record<DmThemeMode, string> = { light: "#000000", dark: "#ffffff" };

function flipLightness(hex: string): string {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const shift = 1 - max - min;
  const out = [r, g, b].map((c) => Math.round(Math.min(1, Math.max(0, c + shift)) * 255));
  return `#${out.map((c) => c.toString(16).padStart(2, "0")).join("")}`;
}

/* A custom colour picked in the other mode: lightness mirrored until the mode's own text reads on it.
   Null when no version of it reads. */
function fit(color: string, mode: DmThemeMode): string | null {
  if (contrastRatio(color, INK[mode]) >= DM_THEME_MIN_CONTRAST) return color;
  const flipped = flipLightness(color);
  return contrastRatio(flipped, INK[mode]) >= DM_THEME_MIN_CONTRAST ? flipped : null;
}

const PAPER: Record<DmThemeMode, string> = { light: "#ffffff", dark: "#000000" };

/* The pattern's colour in a mode: white in dark and black in light when it has none. A picked ink
   has its lightness mirrored until it stands out from the mode's background, or falls back. */
export function dmThemePatternInk(pattern: DmThemePattern | undefined, mode: DmThemeMode): string {
  const ink = pattern?.ink;
  if (!ink) return INK[mode];
  if (contrastRatio(ink, PAPER[mode]) >= DM_THEME_MIN_CONTRAST) return ink;
  const flipped = flipLightness(ink);
  return contrastRatio(flipped, PAPER[mode]) >= DM_THEME_MIN_CONTRAST ? flipped : INK[mode];
}

function fitBackground(bg: DmThemeBackground, mode: DmThemeMode): DmThemeBackground {
  if (bg.kind === "none") return bg;
  const [from, to] = stops(bg).map((c) => fit(c, mode));
  if (!from) return none;
  if (bg.kind === "solid") return solid(from);
  return to ? gradient(from, to) : none;
}

/** The look for the app's current mode: a preset's own variant, or a custom theme fitted to the mode. */
export function dmThemeLook(theme: DmTheme, mode: DmThemeMode): DmThemeLook {
  const preset = dmThemePreset(theme.id);
  if (preset) return preset[mode];
  return { sent: theme.sent, received: fit(theme.received, mode) ?? theme.received, background: fitBackground(theme.background, mode) };
}

/** The app tokens to lay over the app theme while the conversation is open, and nothing outside DM_THEME_TOKENS. */
export function dmThemeTokens(theme: DmTheme, mode: DmThemeMode): Partial<Record<DmThemeToken, string>> {
  const { sent, background } = dmThemeLook(theme, mode);
  const accent = stops(sent)[0];
  const tokens: Partial<Record<DmThemeToken, string>> = { accent, onAccent: dmThemeText(solid(accent)) };
  if (background.kind === "none") return tokens;
  const [bg, surface = bg] = stops(background);
  const surfaceRaised = raised(surface, mode);
  return { ...tokens, bg, surface, surfaceRaised, muted: muted([bg, surface, surfaceRaised], mode) };
}

/* Grey text tinted by the theme: the surface moved towards the mode's ink just until it reads 4.5:1 on all three. */
function muted(under: string[], mode: DmThemeMode): string {
  for (let i = 0; i <= 100; i++) {
    const c = mix(under[1], INK[mode], i / 100);
    if (under.every((u) => contrastRatio(c, u) >= DM_THEME_MIN_CONTRAST)) return c;
  }
  return INK[mode];
}

/** `b` over `a` at `t`, in gamma-encoded sRGB like a browser composites, rounded to #rrggbb. */
function mix(a: string, b: string, t: number): string {
  const ch = (hex: string, i: number) => parseInt(hex.slice(i, i + 2), 16) / 255;
  const out = [1, 3, 5].map((i) => Math.round((ch(a, i) + (ch(b, i) - ch(a, i)) * t) * 255));
  return `#${out.map((c) => c.toString(16).padStart(2, "0")).join("")}`;
}

function raised(surface: string, mode: DmThemeMode): string {
  return mode === "dark" ? mix(surface, "#ffffff", 0.06) : mix(surface, "#000000", 0.04);
}

export interface DmThemeBackdrop {
  color: string;
  alpha: number;
}

/** The pill behind bare text on the chat background (names, times, dividers, system lines) while a pattern is on. */
export function dmThemeBackdrop(surface: string, mode: DmThemeMode): DmThemeBackdrop {
  return { color: mix(surface, mode === "dark" ? "#000000" : "#ffffff", 0.4), alpha: 0.85 };
}

/* The strongest a pattern may be, up to `wanted` and the card's 40%: where a full stroke sits
   under the pill, `muted` text still reads 4.5:1. Alphas are 0 to 1. */
export function dmThemePatternAlpha(surface: string, ink: string, muted: string, mode: DmThemeMode, wanted: number): number {
  const pill = dmThemeBackdrop(surface, mode);
  const fits = (a: number) => contrastRatio(mix(mix(surface, ink, a), pill.color, pill.alpha), muted) >= DM_THEME_MIN_CONTRAST;
  let a = Math.max(0, Math.min(wanted, DM_THEME_PATTERN_RANGES.opacity[1] / 100));
  while (a > 0 && !fits(a)) a = Math.max(0, a - 0.005);
  return a;
}
