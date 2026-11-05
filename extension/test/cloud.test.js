// The Cloudflare path over a stand-in host: the settings a public gallery
// renders with, what a publish uploads when renders or previews are missing,
// and how the decision poller writes the gallery list back. Run with
// `npm test` in extension/ (node --test; no dependencies).

import { test } from "node:test";
import assert from "node:assert/strict";
import * as cloud from "../src/cloud.js";

const { checkCloudNow, listGalleries, publishToCloud } = cloud;

globalThis.createImageBitmap = async () => ({ width: 4000, height: 3000, close() {} });
globalThis.OffscreenCanvas = class {
  getContext() { return { drawImage() {} }; }
  async convertToBlob() { return new Blob(["jpeg"], { type: "image/jpeg" }); }
};

const WORKER = "https://swt.example.workers.dev";

function fakeHost({ renderPhotos, applyFlag = async () => {} } = {}) {
  const store = new Map([["cloudWorkerUrl", WORKER], ["cloudWriteKey", "key"], ["galleries", []]]);
  return {
    store,
    settings: {
      get: (k, f) => (store.has(k) ? structuredClone(store.get(k)) : f),
      set: (k, v) => void store.set(k, structuredClone(v)),
    },
    export: renderPhotos ? { renderPhotos } : undefined,
    stores: { useCatalogStore: { getState: () => ({ applyFlag }) } },
  };
}

function stubFetch(decisions = {}) {
  const manifests = [];
  globalThis.fetch = async (url, init = {}) => {
    const path = new URL(url).pathname;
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
  const api = fakeHost({ renderPhotos: async () => { throw new Error("WebGL is unavailable"); } });
  const result = await publish(api, [photo("a"), photo("b")]);

  assert.equal(result.fallback, 2);
  assert.equal(result.skipped, 0);
  assert.equal(manifests[0].photos.length, 2);
  assert.equal(cloud.publishedStatus(result),
    'Published "Coast". 2 photos published at preview size; the full-resolution render failed.');
});

test("a photo with no render and no preview is left out of the gallery and counted", async () => {
  const manifests = stubFetch();
  const rendered = (ps) => ps.filter((p) => p.id === "a").map((p) => ({ photo: p, blob: new Blob(["full"]), width: 6000, height: 4000 }));
  const api = fakeHost({ renderPhotos: async (ps) => rendered(ps) });
  const result = await publish(api, [photo("a"), photo("b"), photo("c", false)]);

  assert.deepEqual(manifests[0].photos.map((p) => [p.catalogId, p.width, p.height]), [["a", 6000, 4000], ["b", 2048, 1536]]);
  assert.equal(result.fallback, 1);
  assert.equal(result.skipped, 1);
  assert.equal(listGalleries(api)[0].count, 2);
  assert.equal(cloud.publishedStatus(result),
    'Published "Coast". 1 photo published at preview size; the full-resolution render failed. ' +
      "1 photo skipped; it had no image to publish.");
});

test("a publish with no image at all uploads nothing", async () => {
  const manifests = stubFetch();
  const api = fakeHost({ renderPhotos: async () => [] });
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
  api = fakeHost({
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
  const api = fakeHost({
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
