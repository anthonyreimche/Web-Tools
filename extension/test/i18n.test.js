// Web Tools in the interface's language (Safelight 3.2.11, #326). The panel
// and Preferences read their text through api.i18n, keyed by the English;
// what the extension registers (the panel's title, Preferences ▸ Web Tools)
// Safelight translates under the same keys. Every locale file translates
// every key the extension shows; en.json holds only English plural forms.
// Run with `npm test` in extension/.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { LOCALES, locale } from "./fake-i18n.js";
import { sourceKeys } from "./locale-keys.js";

const manifest = JSON.parse(readFileSync(new URL("../../safelight.json", import.meta.url), "utf8"));
const TRANSLATED = manifest.languages.available.filter((code) => code !== "en");

const forms = (message) => (typeof message === "string" ? [message] : Object.values(message));
const placeholders = (message) => [...new Set(forms(message).flatMap((text) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1])))].sort();

/** Whether `message` is text, or plural forms the language has, `other` among them. */
function wellFormed(message, code) {
  if (typeof message === "string") return true;
  const categories = new Intl.PluralRules(code).resolvedOptions().pluralCategories;
  return "other" in message && Object.keys(message).every((form) => categories.includes(form) || /^=\d+$/.test(form));
}

test("declares the languages it ships, and needs the Safelight that reads them", () => {
  const files = readdirSync(LOCALES).map((f) => f.replace(/\.json$/, "")).sort();
  assert.deepEqual([...manifest.languages.available].sort(), files);
  assert.ok(manifest.languages.available.includes("en"), "en.json carries the English plural forms");
  assert.equal(manifest.minAppVersion, "3.2.11");
});

test("translates every key it shows, in every language, with the same placeholders", () => {
  const keys = [...sourceKeys()].sort();
  for (const code of TRANSLATED) {
    const table = locale(code);
    assert.deepEqual(keys.filter((k) => !(k in table)), [], `${code} is missing`);
    assert.deepEqual(Object.keys(table).filter((k) => !keys.includes(k)), [], `${code} has unused`);
    for (const k of keys) {
      assert.ok(wellFormed(table[k], code), `${code} ${k} has plural forms ${code} doesn't`);
      assert.deepEqual(placeholders(table[k]), placeholders(k), `${code} ${k}`);
    }
  }
});

test("en.json gives only plural forms, for keys the extension shows, with the key as their other form", () => {
  const keys = sourceKeys();
  for (const [k, message] of Object.entries(locale("en"))) {
    assert.ok(keys.has(k), `en has unused ${k}`);
    assert.equal(typeof message, "object", `en ${k} is a plural message`);
    assert.ok(wellFormed(message, "en"));
    assert.equal(message.other, k);
    assert.deepEqual(placeholders(message), placeholders(k));
  }
});
