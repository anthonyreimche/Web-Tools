// A stand-in for api.i18n: messages are looked up as Safelight looks them up
// (the language's file, then English: en.json, then the key itself), plural
// messages pick their form by `count`, and {placeholders} are filled. Every
// key asked for is recorded.

import { readFileSync } from "node:fs";

export const LOCALES = new URL("../../locales/", import.meta.url);

/** One locale file, `code`.json, as parsed JSON. */
export const locale = (code) => JSON.parse(readFileSync(new URL(`${code}.json`, LOCALES), "utf8"));

const fill = (text, values) =>
  text.replace(/\{(\w+)\}/g, (token, name) => (values && values[name] !== undefined ? String(values[name]) : token));

function form(message, values, language) {
  if (typeof message === "string") return message;
  const count = values && values.count;
  if (typeof count !== "number") return message.other;
  return message[`=${count}`] ?? message[new Intl.PluralRules(language).select(count)] ?? message.other;
}

export function fakeI18n({ language = "en", messages = {} } = {}) {
  const english = locale("en");
  const asked = new Set();
  const t = (key, values) => {
    asked.add(key);
    return fill(form(messages[key] ?? english[key] ?? key, values, language), values);
  };
  const i18n = { t, useT: () => t, language: () => language, useLanguage: () => language, onChange: () => () => {} };
  return { i18n, asked };
}
