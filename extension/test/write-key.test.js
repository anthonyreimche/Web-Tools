// The Worker write key lives in the system keychain (api.secrets), never in the
// plain-text extension settings. A key an earlier version left in the settings
// moves into the keychain; without a keychain it is kept for the session only.

import { test } from "node:test";
import assert from "node:assert/strict";
import { loadWriteKey, saveWriteKey, currentWriteKey, watchWriteKey, LEGACY_SETTING } from "../src/write-key.js";
import { cloudConfig } from "../src/cloud.js";

function fakeSecrets(available = true) {
  const kept = new Map();
  return {
    kept,
    available: async () => available,
    get: async (k) => (kept.has(k) ? kept.get(k) : null),
    set: async (k, v) => { if (!available) throw new Error("NotSupportedError"); kept.set(k, v); },
    delete: async (k) => void kept.delete(k),
  };
}

function fakeApi(settings = {}, secrets = fakeSecrets()) {
  const values = new Map(Object.entries(settings));
  const listeners = new Set();
  return {
    values,
    secrets,
    settings: {
      get: (k, f) => (values.has(k) ? values.get(k) : f),
      set: (k, v) => { values.set(k, v); for (const fn of listeners) fn(k, v); },
      onChange: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    },
  };
}

test("a key kept in the settings by an earlier version moves into the keychain", async () => {
  const api = fakeApi({ [LEGACY_SETTING]: "rig-test-key", cloudWorkerUrl: "swt.example.workers.dev" });
  await loadWriteKey(api);
  assert.equal(api.secrets.kept.get("cloudWriteKey"), "rig-test-key");
  assert.equal(api.values.get(LEGACY_SETTING), "");
  assert.equal(currentWriteKey(), "rig-test-key");
  assert.equal(cloudConfig(api).writeKey, "rig-test-key");
});

test("a key typed in Preferences goes to the keychain and never to the settings", async () => {
  const api = fakeApi();
  await loadWriteKey(api);
  await saveWriteKey(api, "  new-key ");
  assert.equal(api.secrets.kept.get("cloudWriteKey"), "new-key");
  assert.ok(![...api.values.values()].includes("new-key"));
  assert.ok(![...api.values.values()].includes("  new-key "));
  assert.equal(currentWriteKey(), "new-key");
});

test("without a keychain an earlier key stays where it was, and a new one is kept for the session", async () => {
  const api = fakeApi({ [LEGACY_SETTING]: "old" }, fakeSecrets(false));
  await loadWriteKey(api);
  assert.equal(currentWriteKey(), "old");
  await saveWriteKey(api, "typed");
  assert.equal(currentWriteKey(), "typed");
  assert.equal(api.values.get(LEGACY_SETTING), "");
  assert.ok(![...api.values.values()].includes("typed"));
});

test("a key saved in another window is picked up here", async () => {
  const secrets = fakeSecrets();
  const here = fakeApi({}, secrets);
  await loadWriteKey(here);
  const stop = watchWriteKey(here);
  await secrets.set("cloudWriteKey", "from-elsewhere");
  here.settings.set("cloudWriteKeyChangedAt", 12345);
  await new Promise((r) => setImmediate(r));
  assert.equal(currentWriteKey(), "from-elsewhere");
  stop();
});
