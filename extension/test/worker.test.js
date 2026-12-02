// The Worker's answers the extension relies on to keep the app's console clean:
// /health reports whether a sent write key is accepted, and a decision not yet
// submitted is 204, not 404.

import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../../worker/src/index.js";

function kv() {
  const m = new Map();
  return {
    get: async (k) => (m.has(k) ? m.get(k) : null),
    put: async (k, v) => void m.set(k, v),
    delete: async (k) => void m.delete(k),
    list: async ({ prefix }) => ({ keys: [...m.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })) }),
  };
}

const env = () => ({ WRITE_KEY: "secret", DECISIONS: kv() });
const req = (path, key) => new Request(`https://w.example.workers.dev${path}`, key ? { headers: { Authorization: `Bearer ${key}` } } : {});

test("/health says whether the sent write key is accepted", async () => {
  const e = env();
  assert.deepEqual(await (await worker.fetch(req("/health"), e)).json(), { ok: true });
  assert.deepEqual(await (await worker.fetch(req("/health", "secret"), e)).json(), { ok: true, auth: true });
  const bad = await worker.fetch(req("/health", "nope"), e);
  assert.equal(bad.status, 200);
  assert.deepEqual(await bad.json(), { ok: true, auth: false });
});

test("a decision not yet submitted is 204", async () => {
  const res = await worker.fetch(req("/decision/prf-1", "secret"), env());
  assert.equal(res.status, 204);
  assert.equal(res.headers.get("Access-Control-Allow-Origin"), "*");
});
