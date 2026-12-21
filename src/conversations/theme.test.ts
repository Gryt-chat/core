import assert from "node:assert/strict";
import { test } from "node:test";

import { DM_THEME_MIN_CONTRAST, DM_THEME_TOKENS, contrastRatio, dmThemeBackdrop, dmThemeLook, dmThemeOfPreset, dmThemePatternAlpha, dmThemePatternInk, dmThemePreset, dmThemeText, dmThemeTokens, parseDmTheme } from "./theme.ts";
import { DM_THEME_PATTERN_IDS } from "./themePatterns.ts";
import { DM_THEME_PRESETS } from "./themePresets.ts";

const MUTED = { dark: "#888888", light: "#5b5d65" } as const;

test("every preset is readable in both modes and survives a round trip", () => {
  const ids = new Set<string>();
  for (const preset of DM_THEME_PRESETS) {
    assert.ok(preset.name && !ids.has(preset.id) && preset.id !== "custom" && preset.id !== "default", preset.id);
    ids.add(preset.id);
    const stored = dmThemeOfPreset(preset);
    assert.deepEqual(parseDmTheme(JSON.parse(JSON.stringify(stored))), stored, preset.id);
    for (const mode of ["light", "dark"] as const) {
      const look = preset[mode];
      assert.deepEqual(dmThemeLook(stored, mode), look);
      assert.ok(parseDmTheme({ id: "custom", ...look }), `${preset.id} ${mode} sent`);
      const ink = mode === "dark" ? "#ffffff" : "#000000";
      const bg = Object.values(look.background).slice(1);
      for (const c of bg) assert.ok(contrastRatio(c, ink) >= DM_THEME_MIN_CONTRAST, `${preset.id} ${mode} background ${c}`);
    }
  }
  assert.equal(dmThemePreset("sunset")?.name, "Sunset");
  assert.equal(dmThemePreset("nope"), null);
});

test("a custom theme is fitted to the mode it is shown in", () => {
  const custom = { id: "custom", sent: { kind: "solid", color: "#1d4ed8" }, received: "#dbeafe", background: { kind: "solid", color: "#eff6ff" } } as const;
  assert.deepEqual(dmThemeLook(custom, "light"), { sent: custom.sent, received: "#dbeafe", background: custom.background });
  const dark = dmThemeLook(custom, "dark");
  assert.equal(dark.sent, custom.sent);
  assert.ok(dark.background.kind === "solid" && contrastRatio(dark.background.color, "#ffffff") >= DM_THEME_MIN_CONTRAST);
  assert.ok(contrastRatio(dark.received, "#ffffff") >= DM_THEME_MIN_CONTRAST);
  assert.deepEqual(dmThemeLook({ ...custom, background: { kind: "solid", color: "#808080" } }, "dark").background, { kind: "none" });
});

test("tokens stay inside the allowlist and the accent's text reads", () => {
  const ocean = dmThemeOfPreset(DM_THEME_PRESETS[0]);
  for (const mode of ["light", "dark"] as const) {
    const tokens = dmThemeTokens(ocean, mode);
    assert.ok(Object.keys(tokens).every((k) => (DM_THEME_TOKENS as readonly string[]).includes(k)));
    assert.ok(contrastRatio(tokens.accent!, tokens.onAccent!) >= DM_THEME_MIN_CONTRAST);
  }
  assert.deepEqual(dmThemeTokens(ocean, "light"), { accent: "#1d4ed8", onAccent: "#ffffff", bg: "#eff6ff", surface: "#e0f2fe", surfaceRaised: "#d7e8f4", muted: "#60686d" });
  assert.equal(dmThemeTokens(ocean, "dark").surfaceRaised, "#1b475c");
  assert.deepEqual(Object.keys(dmThemeTokens(dmThemeOfPreset(dmThemePreset("mono")!), "dark")), ["accent", "onAccent"]);
});

test("contrast follows WCAG", () => {
  assert.equal(contrastRatio("#ffffff", "#000000"), 21);
  assert.equal(contrastRatio("#777777", "#777777"), 1);
  assert.equal(dmThemeText({ kind: "solid", color: "#fef08a" }), "#000000");
  assert.equal(dmThemeText({ kind: "gradient", from: "#1d4ed8", to: "#0369a1" }), "#ffffff");
});

test("a theme nobody could read is refused", () => {
  const ok = { id: "custom", sent: { kind: "solid", color: "#1D4ED8" }, received: "#dbeafe", background: { kind: "none" } };
  assert.deepEqual(parseDmTheme(ok)?.sent, { kind: "solid", color: "#1d4ed8" });
  assert.equal(parseDmTheme({ ...ok, sent: { kind: "gradient", from: "#000000", to: "#ffffff" } }), null);
  assert.ok(Math.max(contrastRatio("#777777", "#ffffff"), contrastRatio("#777777", "#000000")) >= DM_THEME_MIN_CONTRAST);
  assert.equal(parseDmTheme({ ...ok, id: "Custom!" }), null);
  assert.equal(parseDmTheme({ ...ok, received: "blue" }), null);
  assert.equal(parseDmTheme(null), null);
});

test("a background this version doesn't know draws as none", () => {
  const theme = { id: "custom", sent: { kind: "solid", color: "#1d4ed8" }, received: "#dbeafe", background: { kind: "picture", file: "f1" } };
  assert.deepEqual(parseDmTheme(theme)?.background, { kind: "none" });
});

test("a theme's own muted text reads on its tints, raised surface included", () => {
  assert.equal(DM_THEME_PRESETS.length, 58);
  for (const preset of DM_THEME_PRESETS) {
    for (const mode of ["light", "dark"] as const) {
      const { bg, surface, surfaceRaised, muted = MUTED[mode] } = dmThemeTokens(dmThemeOfPreset(preset), mode);
      for (const c of [bg, surface, surfaceRaised]) if (c) assert.ok(contrastRatio(c, muted) >= DM_THEME_MIN_CONTRAST, `${preset.id} ${mode} ${c}`);
      if (surface) assert.notEqual(surfaceRaised, surface, preset.id);
    }
  }
});

test("pattern presets get their full strength behind the pill, in both modes", () => {
  const patterned = DM_THEME_PRESETS.filter((p) => p.pattern);
  assert.equal(patterned.length, 5);
  for (const preset of patterned) {
    assert.ok(DM_THEME_PATTERN_IDS.includes(preset.pattern!.id), preset.id);
    assert.deepEqual(parseDmTheme(dmThemeOfPreset(preset))?.pattern, preset.pattern);
    for (const mode of ["light", "dark"] as const) {
      const { surface, muted } = dmThemeTokens(dmThemeOfPreset(preset), mode);
      const wanted = preset.pattern!.opacity! / 100;
      assert.equal(dmThemePatternAlpha(surface!, mode === "dark" ? "#ffffff" : "#000000", muted!, mode, wanted), wanted, `${preset.id} ${mode}`);
    }
  }
});

test("the pill and the pattern cap follow the strength rule", () => {
  assert.deepEqual(dmThemeBackdrop("#808080", "dark"), { color: "#4d4d4d", alpha: 0.85 });
  assert.deepEqual(dmThemeBackdrop("#808080", "light"), { color: "#b3b3b3", alpha: 0.85 });
  assert.equal(dmThemePatternAlpha("#111318", "#ffffff", "#888888", "dark", 0.9), 0.4);
  assert.equal(dmThemePatternAlpha("#111318", "#ffffff", "#888888", "dark", -1), 0);
  assert.equal(dmThemePatternAlpha("#888888", "#ffffff", "#888888", "dark", 0.4), 0);
  const capped = dmThemePatternAlpha("#282828", "#ffffff", "#888888", "dark", 0.4);
  assert.ok(capped > 0 && capped < 0.4, String(capped));
});

test("a pattern keeps the card's fields and ranges and drops the rest", () => {
  const base = { id: "custom", sent: { kind: "solid", color: "#1d4ed8" }, received: "#dbeafe", background: { kind: "none" } };
  const full = { id: "waves-1", scale: 300, rotate: 359, opacity: 40, fade: "radial", ink: "#ffffff", stroke: 40, seed: 65535, icon: "heart", emoji: "\u{1F989}" };
  assert.deepEqual(parseDmTheme({ ...base, pattern: full })?.pattern, full);
  assert.deepEqual(parseDmTheme({ ...base, pattern: { ...full, scale: 301, rotate: 1.5, opacity: 2, fade: "up", ink: "red", stroke: 39, seed: -1, icon: "Heart", emoji: "party", extra: 1 } })?.pattern, { id: "waves-1" });
  assert.equal(parseDmTheme({ ...base, pattern: { id: "my-owl" } })?.pattern, undefined);
  assert.equal(parseDmTheme({ ...base, pattern: "waves-1" })?.pattern, undefined);
  assert.ok(parseDmTheme({ ...base, pattern: { id: "emoji", emoji: "1\u{FE0F}\u{20E3}" } })?.pattern?.emoji);
});

test("a pattern's ink stands out from the mode's background", () => {
  assert.equal(dmThemePatternInk(undefined, "dark"), "#ffffff");
  assert.equal(dmThemePatternInk({ id: "waves-1" }, "light"), "#000000");
  assert.equal(dmThemePatternInk({ id: "waves-1", ink: "#fde68a" }, "dark"), "#fde68a");
  const light = dmThemePatternInk({ id: "waves-1", ink: "#fde68a" }, "light");
  assert.ok(light !== "#fde68a" && contrastRatio(light, "#ffffff") >= DM_THEME_MIN_CONTRAST, light);
  assert.equal(dmThemePatternInk({ id: "waves-1", ink: "#1d4ed8" }, "dark"), "#ffffff");
});
