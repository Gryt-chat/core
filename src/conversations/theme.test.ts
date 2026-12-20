import assert from "node:assert/strict";
import { test } from "node:test";

import { DM_THEME_MIN_CONTRAST, DM_THEME_PRESETS, contrastRatio, dmThemePreset, dmThemeText, parseDmTheme } from "./theme.ts";

test("every preset is readable and survives a round trip", () => {
  const ids = new Set<string>();
  for (const { name, ...theme } of DM_THEME_PRESETS) {
    assert.ok(name && !ids.has(theme.id) && theme.id !== "custom" && theme.id !== "default", theme.id);
    ids.add(theme.id);
    assert.deepEqual(parseDmTheme(JSON.parse(JSON.stringify(theme))), theme, theme.id);
  }
  assert.equal(dmThemePreset("sunset")?.name, "Sunset");
  assert.equal(dmThemePreset("nope"), null);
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
