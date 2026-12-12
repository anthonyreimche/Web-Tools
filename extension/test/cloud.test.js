// The Cloudflare path over a stand-in host: the settings a public gallery
// renders with, what a publish uploads when renders or previews are missing,
// and how the decision poller writes the gallery list back. Run with
// `npm test` in extension/ (node --test; no dependencies).

import { test } from "node:test";
import assert from "node:assert/strict";
import * as cloud from "../src/cloud.js";
import { loadWriteKey } from "../src/write-key.js";
import { fakeI18n } from "./fake-i18n.js";

const { checkCloudNow, listGalleries, publishToCloud } = cloud;
/** The panel's text in English, as Safelight gives it. */
const english = fakeI18n().i18n.t;

globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
globalThis.createImageBitmap = async () => ({ width: 4000, height: 3000, close() {} });
globalThis.OffscreenCanvas = class {
  getContext() { return { drawImage() {} }; }
  async convertToBlob() { return new Blob(["jpeg"], { type: "image/jpeg" }); }
};

const WORKER = "https://swt.example.workers.dev";

async function fakeHost({ renderPhotos, applyFlag = async () => {} } = {}) {
  const store = new Map([["cloudWorkerUrl", WORKER], ["cloudWriteKey", "key"], ["galleries", []]]);
  const api = {
    store,
    settings: {
      get: (k, f) => (store.get(k) !== undefined ? structuredClone(store.get(k)) : f),
      set: (k, v) => void store.set(k, structuredClone(v)),
    },
    export: renderPhotos ? { renderPhotos } : undefined,
    stores: { useCatalogStore: { getState: () => ({ applyFlag }) } },
  };
  await loadWriteKey(api);
  return api;
}

function stubFetch(decisions = {}, requests = []) {
  const manifests = [];
  globalThis.fetch = async (url, init = {}) => {
    const path = new URL(url).pathname;
    requests.push(`${init.method || "GET"} ${path}`);
    if (init.method === "PUT" && path.startsWith("/project/")) manifests.push(JSON.parse(init.body).project);
    if (path.startsWith("/decision/")) {
      const d = decisions[path.slice("/decision/".length)];
      return d ? new Response(JSON.stringify(d)) : new Response("", { status: 404 });
    }
    return new Response("{}");
  };
  return manifests;
}

const photo = (id, preview = true) => ({ id, filename: `${id}.RAF`, flag: "pick", preview });
const getBlob = async (p) => (p.preview ? new Blob(["preview"]) : null);
const publish = (api, source) =>
  publishToCloud(api, {
    kind: "public", title: "Coast", source, webEdge: 2048, quality: 0.85,
    exportSettings: { format: "image/jpeg" }, getBlob,
  });

test("a public gallery renders sRGB JPEG without EXIF or GPS, whatever the export Preferences say", () => {
  const prefs = {
    format: "image/tiff", quality: 0.9, longEdge: null, colorSpace: "prophoto-rgb",
    includeMetadata: true, includeLocation: true, tiffBitDepth: 16,
  };
  assert.deepEqual(cloud.publicRenderSettings(prefs, 2048), {
    ...prefs, format: "image/jpeg", longEdge: 2048, colorSpace: "srgb",
    includeMetadata: false, includeLocation: false,
  });
  assert.equal(cloud.publicRenderSettings({ ...prefs, longEdge: 3000 }, 2048).longEdge, 3000);
});

test("a failed render falls back to previews and says how many", async () => {
  const manifests = stubFetch();
  const api = await fakeHost({ renderPhotos: async () => { throw new Error("WebGL is unavailable"); } });
  const result = await publish(api, [photo("a"), photo("b")]);

  assert.equal(result.fallback, 2);
  assert.equal(result.skipped, 0);
  assert.equal(manifests[0].photos.length, 2);
  assert.equal(cloud.publishedStatus(result, english),
    'Published "Coast". 2 photos published at preview size; the full-resolution render failed.');
});

test("a photo with no render and no preview is left out of the gallery and counted", async () => {
  const manifests = stubFetch();
  const rendered = (ps) => ps.filter((p) => p.id === "a").map((p) => ({ photo: p, blob: new Blob(["full"]), width: 6000, height: 4000 }));
  const api = await fakeHost({ renderPhotos: async (ps) => rendered(ps) });
  const result = await publish(api, [photo("a"), photo("b"), photo("c", false)]);

  assert.deepEqual(manifests[0].photos.map((p) => [p.catalogId, p.width, p.height]), [["a", 6000, 4000], ["b", 2048, 1536]]);
  assert.equal(result.fallback, 1);
  assert.equal(result.skipped, 1);
  assert.equal(listGalleries(api)[0].count, 2);
  assert.equal(cloud.publishedStatus(result, english),
    'Published "Coast". 1 photo published at preview size; the full-resolution render failed. ' +
      "1 photo skipped; it had no image to publish.");
});

test("a publish with no image at all uploads nothing", async () => {
  const manifests = stubFetch();
  const api = await fakeHost({ renderPhotos: async () => [] });
  await assert.rejects(publish(api, [photo("a", false)]), /None of the photos had an image to publish/);
  assert.equal(manifests.length, 0);
  assert.deepEqual(listGalleries(api), []);
});

const decision = (projectId, submittedAt) => ({
  schema: "swt.decision/1", projectId, submittedAt, client: { name: "Sam" }, note: "",
  decisions: [{ photoId: "p-1", pick: "pick" }],
});

function proofing(api, projectId) {
  api.settings.set(`project:${projectId}`, { projectId, kind: "proofing", title: projectId, photos: [{ photoId: "p-1", catalogId: "a" }] });
  return { projectId, kind: "proofing", title: projectId, token: "t", folder: "", count: 1, createdAt: "", appliedAt: "", lastInfo: null };
}

test("the poller keeps a gallery published while it was applying a decision", async () => {
  stubFetch({ "prf-1": decision("prf-1", "2026-11-03T10:00:00Z") });
  let api;
  const published = { projectId: "prf-2", kind: "proofing", title: "New", token: "u", folder: "", count: 3, createdAt: "", appliedAt: "", lastInfo: null };
  api = await fakeHost({
    applyFlag: async () => { api.settings.set("galleries", [published, ...api.settings.get("galleries", [])]); },
  });
  api.settings.set("galleries", [proofing(api, "prf-1")]);

  await checkCloudNow(api, () => {});

  const galleries = listGalleries(api);
  assert.deepEqual(galleries.map((g) => g.projectId), ["prf-2", "prf-1"]);
  assert.equal(galleries[1].appliedAt, "2026-11-03T10:00:00Z");
  assert.equal(galleries[1].lastInfo.client, "Sam");
});

test("a decision that fails to apply is tried again on the next poll", async () => {
  stubFetch({ "prf-1": decision("prf-1", "2026-11-03T10:00:00Z") });
  let fail = true;
  const applied = [];
  const api = await fakeHost({
    applyFlag: async (ids, flag) => { if (fail) throw new Error("catalogue is busy"); applied.push([ids, flag]); },
  });
  api.settings.set("galleries", [proofing(api, "prf-1")]);

  await checkCloudNow(api, () => {});
  assert.equal(listGalleries(api)[0].appliedAt, "");

  fail = false;
  await checkCloudNow(api, () => {});
  assert.deepEqual(applied, [[["a"], "pick"]]);
  assert.equal(listGalleries(api)[0].appliedAt, "2026-11-03T10:00:00Z");
});

test("a proofing render takes the Image size and quality from Preferences ▸ Web Tools", () => {
  const prefs = { format: "image/tiff", quality: 0.9, longEdge: null, colorSpace: "prophoto-rgb", includeMetadata: true, includeLocation: true };
  assert.deepEqual(cloud.proofingRenderSettings(prefs, 2048, 0.8), {
    ...prefs, format: "image/jpeg", quality: 0.8, longEdge: 2048, colorSpace: "srgb",
    includeMetadata: false, includeLocation: false,
  });
});

test("a proofing gallery given render settings is rendered, not cut from the preview", async () => {
  const manifests = stubFetch();
  const asked = [];
  const api = await fakeHost({
    renderPhotos: async (ps, settings) => { asked.push(settings.longEdge); return ps.map((p) => ({ photo: p, blob: new Blob(["full"]), width: 2048, height: 1365 })); },
  });
  await publishToCloud(api, {
    kind: "proofing", title: "Proof", client: { name: "Jane" }, source: [photo("a")], webEdge: 2048, quality: 0.85,
    exportSettings: cloud.proofingRenderSettings({ format: "image/jpeg" }, 2048, 0.85), getBlob,
  });
  assert.deepEqual(asked, [2048]);
  assert.deepEqual(manifests[0].photos.map((p) => [p.width, p.height]), [[2048, 1365]]);
});

test("progress is reported from the start of the render, then through the upload", async () => {
  stubFetch();
  const seen = [];
  let renderStarted = null;
  const api = await fakeHost({
    renderPhotos: async (ps, _s, onProgress) => {
      renderStarted = seen.length;
      onProgress({ done: 1, total: 2, filename: "a" });
      onProgress({ done: 2, total: 2, filename: "b" });
      return ps.map((p) => ({ photo: p, blob: new Blob(["full"]), width: 10, height: 10 }));
    },
  });
  await publishToCloud(api, {
    kind: "public", title: "P", source: [photo("a"), photo("b")], webEdge: 2048, quality: 0.85,
    exportSettings: { format: "image/jpeg" }, getBlob, onProgress: (p) => seen.push({ ...p }),
  });
  assert.deepEqual(seen.slice(0, renderStarted), [{ phase: "render", done: 0, total: 2 }]);
  assert.deepEqual(seen.at(-1), { phase: "upload", done: 2, total: 2 });
  assert.ok(seen.some((p) => p.phase === "render" && p.done === 2));
});

// Core's render holds the main thread until every photo is done, so the
// panel's Cancel can only paint, and a click on it only land, if the publish
// gives the event loop a turn before handing the photos over.
test("the render starts a task after the publish, not in the click that started it", async () => {
  stubFetch();
  let started = false;
  const api = await fakeHost({
    renderPhotos: async (ps) => { started = true; return ps.map((p) => ({ photo: p, blob: new Blob(["full"]), width: 10, height: 10 })); },
  });
  const run = publish(api, [photo("a")]);
  for (let i = 0; i < 50; i++) await Promise.resolve();
  assert.equal(started, false);
  await run;
  assert.equal(started, true);
});

test("a hidden window, which runs no animation frames, still renders", async () => {
  stubFetch();
  let started = false;
  const api = await fakeHost({
    renderPhotos: async (ps) => { started = true; return ps.map((p) => ({ photo: p, blob: new Blob(["full"]), width: 10, height: 10 })); },
  });
  const raf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = () => 0;
  try { await publish(api, [photo("a")]); } finally { globalThis.requestAnimationFrame = raf; }
  assert.equal(started, true);
});

test("a Cancel that lands before the render starts renders and uploads nothing", async () => {
  const requests = [];
  stubFetch({}, requests);
  let started = false;
  const api = await fakeHost({ renderPhotos: async () => { started = true; return []; } });
  const controller = new AbortController();
  const run = publishToCloud(api, {
    kind: "public", title: "C", source: [photo("a"), photo("b")], webEdge: 2048, quality: 0.85,
    exportSettings: { format: "image/jpeg" }, getBlob, signal: controller.signal,
  });
  controller.abort();
  await assert.rejects(run, (e) => e.name === "AbortError");
  assert.equal(started, false);
  assert.deepEqual(requests, []);
  assert.deepEqual(listGalleries(api), []);
});

test("a missing setting names its menu path with ▸, as core writes it", async () => {
  const api = await fakeHost();
  api.store.delete("cloudWorkerUrl");
  await assert.rejects(publish(api, [photo("a")]), (e) => /Preferences ▸ Web Tools/.test(e.message) && !/→/.test(e.message));
  await assert.rejects(cloud.unpublishGallery(api, "prf-1"), (e) => /Preferences ▸ Web Tools/.test(e.message) && !/→/.test(e.message));
});

test("a cancelled publish stops, takes down what it uploaded and keeps no gallery", async () => {
  const requests = [];
  stubFetch({}, requests);
  const api = await fakeHost();
  const controller = new AbortController();
  const run = publishToCloud(api, {
    kind: "proofing", title: "C", client: {}, source: [photo("a"), photo("b")], webEdge: 2048, quality: 0.85,
    exportSettings: null, getBlob, signal: controller.signal,
    onProgress: (p) => { if (p.phase === "upload" && p.done === 1) controller.abort(); },
  });
  await assert.rejects(run, (e) => e.name === "AbortError");
  assert.ok(requests.some((r) => /^DELETE \/g\/prf-/.test(r)), requests.join(" | "));
  assert.ok(!requests.some((r) => r.startsWith("PUT /project/")));
  assert.deepEqual(listGalleries(api), []);
});

test("decision counts are pluralised and always name the unset ones", () => {
  assert.equal(cloud.decisionSummary({ pick: 1, reject: 0, none: 1 }, english), "1 pick, 0 rejects, 1 unset");
  assert.equal(cloud.decisionSummary({ pick: 2, reject: 1, none: 0 }, english), "2 picks, 1 reject, 0 unset");
});

test("a gallery from before folder scoping is listed under All Photos, and the old keys go", async () => {
  const api = await fakeHost();
  api.store.delete("galleries");
  api.settings.set("lastPublished", { projectId: "prf-old", token: "tok", title: "Legacy Shoot", kind: "proofing" });
  api.settings.set("cloudProjects", { "prf-old": { appliedAt: "" } });

  const [g] = listGalleries(api);
  assert.equal(g.title, "Legacy Shoot");
  assert.equal(g.folder, "All Photos");
  assert.equal(api.settings.get("lastPublished", "gone"), "gone");
  assert.equal(api.settings.get("cloudProjects", "gone"), "gone");
});

test("a migrated gallery with no apply-back cache has no known count and isn't polled for decisions", async () => {
  const requests = [];
  stubFetch({}, requests);
  const api = await fakeHost();
  api.store.delete("galleries");
  api.settings.set("lastPublished", { projectId: "prf-legacy-0001", token: "tok", title: "Legacy Shoot", kind: "proofing" });
  api.settings.set("cloudProjects", { "prf-legacy-0001": { appliedAt: "" } });

  const [g] = listGalleries(api);
  assert.equal(g.count, null);
  assert.equal(cloud.canApplyDecisions(api, g), false);
  await checkCloudNow(api, () => {});
  assert.deepEqual(requests.filter((r) => r.includes("/decision/")), []);
});

test("a migrated gallery with its apply-back cache keeps its count and its decision loop", async () => {
  const requests = [];
  stubFetch({}, requests);
  const api = await fakeHost();
  api.store.delete("galleries");
  api.settings.set("lastPublished", { projectId: "prf-old", token: "tok", title: "Legacy Shoot", kind: "proofing" });
  api.settings.set("project:prf-old", { projectId: "prf-old", kind: "proofing", title: "Legacy Shoot", photos: [{ photoId: "p-1", catalogId: "a" }, { photoId: "p-2", catalogId: "b" }] });

  const [g] = listGalleries(api);
  assert.equal(g.count, 2);
  assert.equal(cloud.canApplyDecisions(api, g), true);
  await checkCloudNow(api, () => {});
  assert.deepEqual(requests.filter((r) => r.includes("/decision/")), ["GET /decision/prf-old"]);
});

test("removing a gallery drops its apply-back cache key instead of leaving null", async () => {
  stubFetch();
  const api = await fakeHost();
  api.settings.set("galleries", [proofing(api, "prf-1")]);
  cloud.removeGallery(api, "prf-1");
  assert.equal(api.store.get("project:prf-1"), undefined);
  assert.deepEqual(listGalleries(api), []);
});
