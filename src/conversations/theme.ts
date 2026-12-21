/* A conversation's look, shared by everyone in it. No theme at all is "Default".
   gryt-core's dm_theme.rs holds the same presets and rules; its fixtures come from this file. */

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

/** What the server stores, the same in both modes. A preset's colours are a fallback for a client without it. */
export interface DmTheme extends DmThemeLook {
  /** A preset id, or "custom". */
  id: string;
}

export interface DmThemePreset {
  id: string;
  name: string;
  light: DmThemeLook;
  dark: DmThemeLook;
}

/** The only keys a stored theme has. The server refuses others and the parser keeps no others. */
export const DM_THEME_KEYS = ["id", "sent", "received", "background"] as const;

/** The only app tokens (@gryt/theme colour keys) a theme may override. Text, status colours, fonts and sizes stay the app's. */
export const DM_THEME_TOKENS = ["accent", "onAccent", "bg", "surface", "surfaceRaised"] as const;
export type DmThemeToken = (typeof DM_THEME_TOKENS)[number];

const solid = (color: string): DmThemeFill => ({ kind: "solid", color });
const gradient = (from: string, to: string): DmThemeFill => ({ kind: "gradient", from, to });

const look = (sent: DmThemeFill, received: string, background: DmThemeBackground): DmThemeLook => ({ sent, received, background });
const none: DmThemeBackground = { kind: "none" };

export const DM_THEME_PRESETS: readonly DmThemePreset[] = [
  { id: "ocean", name: "Ocean", light: look(gradient("#1d4ed8", "#0369a1"), "#dbeafe", gradient("#eff6ff", "#e0f2fe")), dark: look(gradient("#1d4ed8", "#0369a1"), "#1e3a5f", gradient("#0b1e3d", "#0c3b52")) },
  { id: "sunset", name: "Sunset", light: look(gradient("#c2410c", "#be185d"), "#ffedd5", gradient("#fff7ed", "#fdf2f8")), dark: look(gradient("#c2410c", "#be185d"), "#4a2418", gradient("#3b0d1f", "#4a1d0b")) },
  { id: "forest", name: "Forest", light: look(gradient("#15803d", "#0f766e"), "#dcfce7", solid("#f0fdf4")), dark: look(gradient("#15803d", "#0f766e"), "#163a26", solid("#0b2117")) },
  { id: "lavender", name: "Lavender", light: look(gradient("#6d28d9", "#7e22ce"), "#ede9fe", gradient("#f5f3ff", "#faf5ff")), dark: look(gradient("#6d28d9", "#7e22ce"), "#2e1f4d", gradient("#1e1033", "#2a1240")) },
  { id: "mono", name: "Mono", light: look(solid("#262626"), "#e5e5e5", none), dark: look(solid("#525252"), "#262626", none) },
  { id: "midnight", name: "Midnight", light: look(solid("#4338ca"), "#e0e7ff", solid("#eef2ff")), dark: look(solid("#4338ca"), "#1e293b", solid("#020617")) },
  { id: "candy", name: "Candy", light: look(gradient("#be185d", "#9333ea"), "#fce7f3", gradient("#fdf2f8", "#faf5ff")), dark: look(gradient("#be185d", "#9333ea"), "#4a1a38", gradient("#3d0a2a", "#2a0b3d")) },
];

export const DM_THEME_MIN_CONTRAST = 4.5;

const HEX = /^#[0-9a-fA-F]{6}$/;
const ID = /^[a-z0-9-]{1,32}$/;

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

/** A theme from someone else's client, or null when it can't be drawn readably. A background kind this version doesn't know draws as none. */
export function parseDmTheme(value: unknown): DmTheme | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.id !== "string" || !ID.test(v.id)) return null;
  const sent = fill(v.sent);
  const received = colour(v.received);
  if (!sent || !received || !readable(sent)) return null;
  return { id: v.id, sent, received, background: fill(v.background) ?? { kind: "none" } };
}

export function dmThemePreset(id: string): DmThemePreset | null {
  return DM_THEME_PRESETS.find((p) => p.id === id) ?? null;
}

/** What to store for a preset: its id, with the dark look as the fallback. */
export function dmThemeOfPreset(preset: DmThemePreset): DmTheme {
  return { id: preset.id, ...preset.dark };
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
  return { ...tokens, bg, surface, surfaceRaised: surface };
}
