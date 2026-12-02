// The READMEs describe where the panel shows up after install. The panel
// registers a defaultDock in the Library's right column, so a profile with no
// saved Library layout gets it docked there, already on in the View menu.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const read = (rel) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8").replace(/\s+/g, " ");
const source = read("../src/index.jsx");
const readmes = { root: read("../../README.md"), extension: read("../README.md") };

test("the panel docks in the Library's right column by default", () => {
  assert.match(source, /defaultDock: \{ module: "library", direction: "right"/);
});

for (const [name, text] of Object.entries(readmes)) {
  test(`${name} README says the panel appears in the Library's right column`, () => {
    assert.doesNotMatch(text, /starts hidden/i);
    assert.doesNotMatch(text, /opens floating/i);
    assert.match(text, /Library's right column/);
  });

  test(`${name} README keeps View ▸ Web Tools for layouts saved before installing`, () => {
    assert.match(text, /saved a Library layout before installing/i);
    assert.match(text, /View ▸ Web Tools/);
  });
}
