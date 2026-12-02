// The connection check and the decision poll against the Worker, without the
// "Failed to load resource" console noise a 404 leaves on every request: a
// current Worker answers the key check from /health and an awaited decision with
// 204, and one check is shared by every view asking at once.

import { test } from "node:test";
import assert from "node:assert/strict";
import { checkConnection, sharedConnectionCheck, checkCloudNow, pollConnection, stopConnectionMonitor, connectionEpoch } from "../src/cloud.js";
import { loadWriteKey } from "../src/write-key.js";

const WORKER = "https://swt.example.workers.dev";

async function host(settings = {}) {
  const values = new Map(Object.entries({ cloudWorkerUrl: WORKER, cloudWriteKey: "key", galleries: [], ...settings }));
  const api = {
    settings: { get: (k, f) => (values.has(k) ? values.get(k) : f), set: (k, v) => void values.set(k, v), onChange: () => () => {} },
    stores: { useCatalogStore: { getState: () => ({ applyFlag: async () => {} }) } },
  };
  await loadWriteKey(api);
  return api;
}

function recordFetch(respond) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ path: new URL(url).pathname, auth: init.headers && init.headers.Authorization });
    return respond(new URL(url).pathname, init);
  };
  return calls;
}

test("a current Worker confirms the key from /health, with no 404 probe", async () => {
  const calls = recordFetch(() => new Response(JSON.stringify({ ok: true, auth: true })));
  const s = await checkConnection(await host());
  assert.equal(s.state, "ok");
  assert.deepEqual(calls.map((c) => c.path), ["/health"]);
  assert.equal(calls[0].auth, "Bearer key");
});

test("a current Worker that rejects the key says so from /health", async () => {
  recordFetch(() => new Response(JSON.stringify({ ok: true, auth: false })));
  const s = await checkConnection(await host());
  assert.equal(s.state, "bad-key");
});

test("an older Worker without the key check still gets the probe", async () => {
  const calls = recordFetch((path) => (path === "/health" ? new Response('{"ok":true}') : new Response("", { status: 401 })));
  const s = await checkConnection(await host());
  assert.equal(s.state, "bad-key");
  assert.deepEqual(calls.map((c) => c.path), ["/health", "/decision/__conncheck__"]);
});

test("the panel and Preferences asking at once share one check", async () => {
  const calls = recordFetch(() => new Response(JSON.stringify({ ok: true, auth: true })));
  const api = await host();
  const [a, b] = await Promise.all([sharedConnectionCheck(api), sharedConnectionCheck(api)]);
  assert.equal(a.state, "ok");
  assert.equal(b.state, "ok");
  assert.equal(calls.length, 1);
});

/** A document that reports a CSP connect-src violation for `url`, as Chromium
 *  does in a task of its own after the blocked fetch has failed. */
function cspDocument() {
  const doc = new EventTarget();
  doc.block = (url) => setTimeout(() => {
    doc.dispatchEvent(Object.assign(new Event("securitypolicyviolation"), { blockedURI: url, effectiveDirective: "connect-src" }));
  }, 0);
  globalThis.document = doc;
  return doc;
}

test("a Worker on a custom domain that is down isn't blamed on the workers.dev limit", async () => {
  recordFetch(() => { throw new TypeError("Failed to fetch"); });
  const s = await checkConnection(await host({ cloudWorkerUrl: "https://galleries.example.com" }));
  assert.equal(s.state, "unreachable");
  assert.equal(s.blocked, false);
  assert.equal(s.message, "Can't reach the Worker URL");
});

test("a URL the app's policy blocks names the workers.dev limit", async () => {
  const doc = cspDocument();
  try {
    recordFetch((path) => { doc.block(`https://galleries.example.com${path}`); throw new TypeError("Failed to fetch"); });
    const s = await checkConnection(await host({ cloudWorkerUrl: "https://galleries.example.com" }));
    assert.equal(s.state, "unreachable");
    assert.equal(s.blocked, true);
    assert.match(s.message, /workers\.dev/);
  } finally { delete globalThis.document; }
});

test("a gallery still awaiting its decision is polled without an error", async () => {
  const calls = recordFetch(() => new Response(null, { status: 204 }));
  const g = { projectId: "prf-1", kind: "proofing", title: "A", token: "t", folder: "", count: 1, createdAt: "", appliedAt: "", lastInfo: null };
  const api = await host({ galleries: [g], "project:prf-1": { projectId: "prf-1", kind: "proofing", title: "A", photos: [{ photoId: "p-1", catalogId: "a" }] } });
  const applied = [];
  await checkCloudNow(api, (i) => applied.push(i));
  assert.deepEqual(calls.map((c) => c.path), ["/decision/prf-1"]);
  assert.deepEqual(applied, []);
});

test("the poll re-checks a Worker it couldn't reach, but not a URL the app blocks", async () => {
  let down = true;
  recordFetch(() => {
    if (down) throw new TypeError("Failed to fetch");
    return new Response(JSON.stringify({ ok: true, auth: true }));
  });
  const api = await host();
  assert.equal((await pollConnection(api)).state, "unreachable");
  down = false;
  assert.equal((await pollConnection(api, Date.now() + 60000)).state, "ok");
  stopConnectionMonitor();

  const doc = cspDocument();
  try {
    const blockedCalls = recordFetch((path) => { doc.block(`https://galleries.example.com${path}`); throw new TypeError("Failed to fetch"); });
    const blocked = await host({ cloudWorkerUrl: "https://galleries.example.com" });
    assert.equal((await pollConnection(blocked)).state, "unreachable");
    await pollConnection(blocked, Date.now() + 60000);
    assert.equal(blockedCalls.length, 1);
  } finally { delete globalThis.document; stopConnectionMonitor(); }
});

test("a Worker on an allowed custom domain that comes back clears by itself", async () => {
  let down = true;
  recordFetch(() => {
    if (down) throw new TypeError("Failed to fetch");
    return new Response(JSON.stringify({ ok: true, auth: true }));
  });
  const api = await host({ cloudWorkerUrl: "https://galleries.example.com" });
  try {
    const first = await pollConnection(api);
    assert.equal(first.state, "unreachable");
    const failedIn = connectionEpoch(api);
    down = false;
    const back = await pollConnection(api, Date.now() + 60000);
    assert.equal(back.state, "ok");
    assert.ok(back.epoch > failedIn, "a publish failure from before the outage is cleared");
  } finally { stopConnectionMonitor(); }
});

test("a poll whose decision request can't reach the Worker stops there and re-checks the connection", async () => {
  let down = false;
  const calls = recordFetch(() => {
    if (down) throw new TypeError("Failed to fetch");
    return new Response(JSON.stringify({ ok: true, auth: true }));
  });
  const galleries = ["prf-1", "prf-2"].map((projectId) => ({ projectId, kind: "proofing", title: projectId, token: "t", folder: "", count: 1, appliedAt: "", lastInfo: null }));
  const cache = (projectId) => ({ projectId, kind: "proofing", title: projectId, photos: [{ photoId: "p-1", catalogId: "a" }] });
  const api = await host({ galleries, "project:prf-1": cache("prf-1"), "project:prf-2": cache("prf-2") });
  try {
    assert.equal((await pollConnection(api)).state, "ok");
    down = true;
    calls.length = 0;
    const lost = await checkCloudNow(api, () => {});
    assert.equal(lost.state, "unreachable");
    assert.deepEqual(calls.map((c) => c.path), ["/decision/prf-1", "/health"]);
    assert.equal((await pollConnection(api)).state, "unreachable");
  } finally { stopConnectionMonitor(); }
});

test("a poll re-checks a connection that was fine once the last check is a poll old", async () => {
  let down = false;
  recordFetch(() => {
    if (down) throw new TypeError("Failed to fetch");
    return new Response(JSON.stringify({ ok: true, auth: true }));
  });
  const api = await host();
  try {
    assert.equal((await pollConnection(api)).state, "ok");
    down = true;
    assert.equal((await pollConnection(api)).state, "ok", "a check that has only just run isn't repeated");
    assert.equal((await pollConnection(api, Date.now() + 30000)).state, "unreachable");
  } finally { stopConnectionMonitor(); }
});
