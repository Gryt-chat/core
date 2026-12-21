import assert from "node:assert/strict";
import { test } from "node:test";

import { DM_THEME_MIN_CONTRAST, DM_THEME_PRESETS, DM_THEME_TOKENS, contrastRatio, dmThemeLook, dmThemeOfPreset, dmThemePreset, dmThemeText, dmThemeTokens, parseDmTheme } from "./theme.ts";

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
  assert.deepEqual(dmThemeTokens(ocean, "light"), { accent: "#1d4ed8", onAccent: "#ffffff", bg: "#eff6ff", surface: "#e0f2fe", surfaceRaised: "#e0f2fe" });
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
