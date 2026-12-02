// The gallery defaults in Preferences ▸ Web Tools: a size or quality typed out
// of range or off its step is brought back to what is used, and what is read
// back for a publish is the same value the field shows.

import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeWebEdge, normalizeQuality, readPrefs } from "../src/prefs.js";

test("an image size is snapped to its 64 px step and kept within 768–4096", () => {
  assert.equal(normalizeWebEdge(9000), 4096);
  assert.equal(normalizeWebEdge(1000), 1024);
  assert.equal(normalizeWebEdge(100), 768);
  assert.equal(normalizeWebEdge(2048), 2048);
  assert.equal(normalizeWebEdge(Number.NaN), 2048);
  assert.equal(normalizeWebEdge("abc"), 2048);
});

test("a quality is rounded to 0.01 and kept within 0.5–0.97", () => {
  assert.equal(normalizeQuality(1.5), 0.97);
  assert.equal(normalizeQuality(0.2), 0.5);
  assert.equal(normalizeQuality(0.856), 0.86);
  assert.equal(normalizeQuality(undefined), 0.85);
});

test("values stored out of range by an earlier version are read back in range", () => {
  const values = new Map([["webEdge", 9000], ["quality", 1.5]]);
  const api = { settings: { get: (k, f) => (values.has(k) ? values.get(k) : f) } };
  const p = readPrefs(api);
  assert.equal(p.webEdge, 4096);
  assert.equal(p.quality, 0.97);
  assert.equal(p.source, "picks");
  assert.equal(p.proofingImages, "preview");
});
