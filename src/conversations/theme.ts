/* A conversation's look, shared by everyone in it. No theme at all is "Default".
   gryt-core's dm_theme.rs holds the same presets and rules; its fixtures come from this file. */

export type DmThemeFill =
  | { kind: "solid"; color: string }
  | { kind: "gradient"; from: string; to: string };

export type DmThemeBackground = { kind: "none" } | DmThemeFill;

export interface DmTheme {
  /** A preset id, or "custom". */
  id: string;
  /** Your own bubbles. */
  sent: DmThemeFill;
  /** Everyone else's bubbles. */
  received: string;
  background: DmThemeBackground;
}

export interface DmThemePreset extends DmTheme {
  name: string;
}

const solid = (color: string): DmThemeFill => ({ kind: "solid", color });
const gradient = (from: string, to: string): DmThemeFill => ({ kind: "gradient", from, to });

export const DM_THEME_PRESETS: readonly DmThemePreset[] = [
  { id: "ocean", name: "Ocean", sent: gradient("#1d4ed8", "#0369a1"), received: "#dbeafe", background: gradient("#0b1e3d", "#0c3b52") },
  { id: "sunset", name: "Sunset", sent: gradient("#c2410c", "#be185d"), received: "#ffedd5", background: gradient("#3b0d1f", "#4a1d0b") },
  { id: "forest", name: "Forest", sent: gradient("#15803d", "#0f766e"), received: "#dcfce7", background: solid("#0b2117") },
  { id: "lavender", name: "Lavender", sent: gradient("#6d28d9", "#7e22ce"), received: "#ede9fe", background: gradient("#1e1033", "#2a1240") },
  { id: "mono", name: "Mono", sent: solid("#262626"), received: "#e5e5e5", background: { kind: "none" } },
  { id: "midnight", name: "Midnight", sent: solid("#4338ca"), received: "#1e293b", background: solid("#020617") },
  { id: "candy", name: "Candy", sent: gradient("#be185d", "#9333ea"), received: "#fce7f3", background: gradient("#3d0a2a", "#2a0b3d") },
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
