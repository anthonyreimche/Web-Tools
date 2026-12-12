// Every English key the extension's own UI shows, read from its source: the
// text passed to t / tr / api.i18n.t, the errors it shows (ShownError and its
// subclasses), the connection messages, the titles it registers and its name.
// A key reached only through a variable is one of these literals; the panel
// tests check that whatever the panel asks for at run time is among them.

import { readFileSync } from "node:fs";

const SOURCES = ["index.jsx", "SetupWizard.jsx", "cloud.js"];
const read = (name) => readFileSync(new URL(`../src/${name}`, import.meta.url), "utf8");
const manifest = JSON.parse(readFileSync(new URL("../../safelight.json", import.meta.url), "utf8"));

const QUOTED = String.raw`(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)')`;
const CALL = new RegExp(String.raw`\b(?:t|tr|api\.i18n\.t|ShownError|super)\(\s*${QUOTED}`, "g");
const MESSAGE = new RegExp(String.raw`\bmessage: ${QUOTED}`, "g");
const REGISTERED = new RegExp(String.raw`api\.register(?:Panel|Settings)\(\{[^}]*?\btitle: ${QUOTED}`, "g");

const unquote = (m) => (m[1] !== undefined ? JSON.parse(`"${m[1]}"`) : m[2].replace(/\\'/g, "'"));

export function sourceKeys() {
  const keys = new Set([manifest.name]);
  for (const name of SOURCES) {
    const text = read(name);
    for (const pattern of [CALL, MESSAGE, REGISTERED]) for (const m of text.matchAll(pattern)) keys.add(unquote(m));
  }
  return keys;
}
