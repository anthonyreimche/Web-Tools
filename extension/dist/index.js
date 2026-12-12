// ../shared/protocol.js
var PROJECT_SCHEMA = "swt.project/1";
var DECISION_SCHEMA = "swt.decision/1";
var FLAGS = (
  /** @type {const} */
  ["pick", "reject", "none"]
);
function rand(n) {
  const uuid = globalThis.crypto && globalThis.crypto.randomUUID ? globalThis.crypto.randomUUID().replace(/-/g, "") : Math.random().toString(16).slice(2).padEnd(32, "0");
  return uuid.slice(0, n);
}
function newProjectId(kind = "proofing") {
  const prefix = kind === "public" ? "pub" : "prf";
  const stamp = Date.now().toString(36);
  return `${prefix}-${stamp}-${rand(4)}`;
}
function newPhotoId() {
  return `p-${rand(10)}`;
}
function newProjectToken() {
  return `${rand(16)}${rand(16)}`;
}
var isStr = (v) => typeof v === "string" && v.length > 0;
var isFlag = (v) => FLAGS.includes(v);
function validateDecision(doc) {
  const errs = [];
  if (!doc || typeof doc !== "object") return ["decision is not an object"];
  if (doc.schema !== DECISION_SCHEMA) errs.push(`schema must be "${DECISION_SCHEMA}" (got "${doc.schema}")`);
  if (!isStr(doc.projectId)) errs.push("projectId missing");
  if (!Array.isArray(doc.decisions)) errs.push("decisions[] missing");
  else {
    doc.decisions.forEach((d, i) => {
      if (!isStr(d.photoId)) errs.push(`decisions[${i}].photoId missing`);
      if (!isFlag(d.pick)) errs.push(`decisions[${i}].pick invalid`);
    });
  }
  return errs;
}
function bucketDecision(project, decision) {
  const byPhotoId = new Map(project.photos.map((p) => [p.photoId, p.catalogId]));
  const out = { pick: [], reject: [], none: [], unknown: [] };
  for (const d of decision.decisions) {
    const catalogId = byPhotoId.get(d.photoId);
    if (!catalogId) {
      out.unknown.push(d.photoId);
      continue;
    }
    out[d.pick].push(catalogId);
  }
  return out;
}
function makeProject(o) {
  return {
    schema: PROJECT_SCHEMA,
    projectId: o.projectId || newProjectId(o.kind),
    kind: o.kind,
    title: o.title || "Untitled gallery",
    photographer: o.photographer || "",
    createdAt: o.createdAt || (/* @__PURE__ */ new Date()).toISOString(),
    client: o.kind === "proofing" ? o.client || {} : void 0,
    submitUrl: o.submitUrl || void 0,
    token: o.token || void 0,
    targets: o.targets || [],
    photos: o.photos.map((p) => ({
      photoId: p.photoId,
      catalogId: p.catalogId,
      filename: p.filename,
      web: p.web,
      thumb: p.thumb,
      width: p.width,
      height: p.height,
      prePick: p.prePick || "none"
    }))
  };
}

// src/images.js
async function encodeJpeg(srcBlob, longEdge, quality) {
  const bmp = await createImageBitmap(srcBlob);
  const scale = Math.min(1, longEdge / Math.max(bmp.width, bmp.height));
  const w = Math.max(1, Math.round(bmp.width * scale));
  const h3 = Math.max(1, Math.round(bmp.height * scale));
  const canvas = new OffscreenCanvas(w, h3);
  canvas.getContext("2d").drawImage(bmp, 0, 0, w, h3);
  bmp.close && bmp.close();
  const blob = await canvas.convertToBlob({ type: "image/jpeg", quality });
  return { blob, w, h: h3 };
}

// src/write-key.js
var SECRET = "cloudWriteKey";
var LEGACY_SETTING = "cloudWriteKey";
var STAMP = "cloudWriteKeyChangedAt";
var key = "";
var ownStamp = null;
var saving = Promise.resolve();
var listeners = /* @__PURE__ */ new Set();
function currentWriteKey() {
  return key;
}
function onWriteKeyChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
function setKey(value) {
  if (value === key) return;
  key = value;
  for (const fn of [...listeners]) fn(key);
}
async function hasKeychain(api3) {
  try {
    return !!api3.secrets && await api3.secrets.available();
  } catch {
    return false;
  }
}
var legacyKey = (api3) => String(api3.settings.get(LEGACY_SETTING, "") || "");
async function loadWriteKey(api3) {
  const legacy = legacyKey(api3);
  if (!await hasKeychain(api3)) {
    setKey(legacy);
    return;
  }
  if (legacy) {
    try {
      await api3.secrets.set(SECRET, legacy);
      api3.settings.set(LEGACY_SETTING, "");
    } catch {
      setKey(legacy);
      return;
    }
  }
  setKey(await api3.secrets.get(SECRET).catch(() => null) || "");
}
function saveWriteKey(api3, value) {
  const v = String(value || "").trim();
  setKey(v);
  saving = saving.then(async () => {
    if (await hasKeychain(api3)) {
      try {
        if (v) await api3.secrets.set(SECRET, v);
        else await api3.secrets.delete(SECRET);
        ownStamp = Date.now();
        api3.settings.set(STAMP, ownStamp);
      } catch {
      }
    }
    if (legacyKey(api3)) api3.settings.set(LEGACY_SETTING, "");
  });
  return saving;
}
function watchWriteKey(api3) {
  const off = api3.settings.onChange((k, v) => {
    if (k === STAMP && v !== ownStamp) loadWriteKey(api3).catch(() => {
    });
  });
  return typeof off === "function" ? off : () => {
  };
}
function forgetWriteKey() {
  key = "";
  ownStamp = null;
  listeners.clear();
}

// src/cloud.js
var ShownError = class extends Error {
  constructor(text, values) {
    super(values ? text.replace(/\{(\w+)\}/g, (token, name) => name in values ? String(values[name]) : token) : text);
    this.text = text;
    this.values = values;
  }
};
function cloudConfig(api3) {
  let workerUrl = (api3.settings.get("cloudWorkerUrl", "") || "").trim().replace(/\/+$/, "");
  if (workerUrl && !/^https?:\/\//i.test(workerUrl)) workerUrl = "https://" + workerUrl;
  return {
    workerUrl,
    writeKey: currentWriteKey()
  };
}
function cloudReady(api3) {
  const c = cloudConfig(api3);
  return !!(c.workerUrl && c.writeKey);
}
var VIOLATION_WAIT_MS = 50;
function originOf(url) {
  try {
    return new URL(url).origin;
  } catch {
    return "";
  }
}
async function probe(url, init) {
  const doc = globalThis.document;
  const origin = originOf(url);
  let blocked = false;
  const onViolation = (e) => {
    const directive = e.effectiveDirective || e.violatedDirective || "";
    if (directive.startsWith("connect-src") && originOf(e.blockedURI) === origin) blocked = true;
  };
  if (doc) doc.addEventListener("securitypolicyviolation", onViolation);
  try {
    return { response: await fetch(url, init), blocked: false };
  } catch {
    if (doc) await new Promise((r) => setTimeout(r, VIOLATION_WAIT_MS));
    return { response: null, blocked };
  } finally {
    if (doc) doc.removeEventListener("securitypolicyviolation", onViolation);
  }
}
function unreachable(blocked) {
  if (blocked) return { state: "unreachable", ok: false, blocked, message: "Can't reach it; only workers.dev URLs are allowed by default" };
  return { state: "unreachable", ok: false, blocked, message: "Can't reach the Worker URL" };
}
function unconfigured(c) {
  if (!c.workerUrl && !c.writeKey) return { state: "unconfigured", ok: false, message: "Needs your Worker URL + key" };
  if (!c.workerUrl) return { state: "unconfigured", ok: false, message: "Needs your Worker URL" };
  return { state: "unconfigured", ok: false, message: "Needs your write key" };
}
function notConfigured(c) {
  if (!c.workerUrl && !c.writeKey) return new ShownError("add your Worker URL + key in Preferences \u25B8 Web Tools");
  if (!c.workerUrl) return new ShownError("add your Worker URL in Preferences \u25B8 Web Tools");
  return new ShownError("add your write key in Preferences \u25B8 Web Tools");
}
async function checkConnection(api3, { signal } = {}) {
  const c = cloudConfig(api3);
  if (!c.workerUrl || !c.writeKey) return unconfigured(c);
  const headers = { Authorization: `Bearer ${c.writeKey}` };
  const h3 = await probe(`${c.workerUrl}/health`, { headers, signal });
  if (!h3.response) return unreachable(h3.blocked);
  if (!h3.response.ok) return { state: "unreachable", ok: false, message: "Worker returned {status}", values: { status: h3.response.status } };
  const health = await h3.response.json().catch(() => null);
  if (!health || health.ok !== true) {
    return { state: "bad-worker", ok: false, message: "That URL isn't a Web Tools Worker" };
  }
  if (health.auth === false) return { state: "bad-key", ok: false, message: "Write key rejected" };
  if (health.auth !== true) {
    const d = await probe(`${c.workerUrl}/decision/__conncheck__`, { headers, signal });
    if (!d.response) return unreachable(d.blocked);
    if (d.response.status === 401) return { state: "bad-key", ok: false, message: "Write key rejected" };
  }
  return { state: "ok", ok: true, message: "Connected to your Worker" };
}
function configId(api3) {
  const c = cloudConfig(api3);
  return `${c.workerUrl}
${c.writeKey}`;
}
var sharedCheck = null;
function sharedConnectionCheck(api3) {
  const id = configId(api3);
  if (sharedCheck && sharedCheck.id === id) return sharedCheck.promise;
  const promise = checkConnection(api3).finally(() => {
    if (sharedCheck && sharedCheck.promise === promise) sharedCheck = null;
  });
  sharedCheck = { id, promise };
  return promise;
}
var dangerColour = (tokens) => tokens.danger || tokens.labelRed;
var warningColour = (tokens) => tokens.warning || tokens.labelYellow;
function connColor(state, tokens) {
  switch (state) {
    case "ok":
      return tokens.labelGreen;
    case "checking":
      return warningColour(tokens);
    case "unconfigured":
      return tokens.textSecondary;
    default:
      return dangerColour(tokens);
  }
}
var CHECKING = { state: "checking", ok: false, message: "Checking\u2026" };
var CONFIG_DEBOUNCE_MS = 400;
var RETRY_UNREACHABLE_MS = 5e3;
var RECHECK_OK_MS = 25e3;
function createMonitor(api3) {
  let epoch = 0;
  let id = configId(api3);
  let status = { ...CHECKING, epoch };
  let settled = null;
  let pending = null;
  let runId = 0;
  let timer = null;
  const subscribers = /* @__PURE__ */ new Set();
  const emit = (s) => {
    status = s;
    for (const fn of [...subscribers]) fn(s);
  };
  const run = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    const myRun = ++runId;
    const runConfig = configId(api3);
    const promise = sharedConnectionCheck(api3).then((s) => {
      if (myRun !== runId) return { ...s, epoch, id: runConfig, at: Date.now() };
      if (s.ok && settled && !settled.ok && settled.id === runConfig) epoch++;
      settled = { ...s, epoch, id: runConfig, at: Date.now() };
      pending = null;
      emit(settled);
      return settled;
    });
    pending = promise;
    return promise;
  };
  const configChanged = () => {
    const next = configId(api3);
    if (next === id) return;
    id = next;
    epoch++;
    ++runId;
    pending = null;
    emit({ ...CHECKING, epoch });
    if (timer) clearTimeout(timer);
    timer = setTimeout(run, CONFIG_DEBOUNCE_MS);
  };
  const offSettings = api3.settings.onChange ? api3.settings.onChange(configChanged) : null;
  const offKey = onWriteKeyChange(configChanged);
  const current = () => {
    if (pending) return pending;
    if (settled && settled.id === configId(api3) && !timer) return Promise.resolve(settled);
    return run();
  };
  return {
    api: api3,
    get status() {
      return status;
    },
    get epoch() {
      return epoch;
    },
    current,
    recheck(asked) {
      if (asked) epoch++;
      return run();
    },
    subscribe(fn) {
      subscribers.add(fn);
      current().catch(() => {
      });
      return () => subscribers.delete(fn);
    },
    stop() {
      ++runId;
      if (timer) clearTimeout(timer);
      if (typeof offSettings === "function") offSettings();
      offKey();
      subscribers.clear();
    }
  };
}
var monitor = null;
function connectionMonitor(api3) {
  if (monitor && monitor.api === api3) return monitor;
  if (monitor) monitor.stop();
  monitor = createMonitor(api3);
  return monitor;
}
function stopConnectionMonitor() {
  if (monitor) {
    monitor.stop();
    monitor = null;
  }
}
function recheckConnection(api3, { asked = false } = {}) {
  return connectionMonitor(api3).recheck(asked);
}
function connectionEpoch(api3) {
  return connectionMonitor(api3).epoch;
}
async function pollConnection(api3, now = Date.now()) {
  const m = connectionMonitor(api3);
  const s = await m.current();
  if (s.state === "ok" && now - s.at >= RECHECK_OK_MS) return m.recheck(false);
  if (s.state === "unreachable" && !s.blocked && now - s.at >= RETRY_UNREACHABLE_MS) return m.recheck(false);
  return s;
}
function useConnection(React3, api3) {
  const { useState, useEffect } = React3;
  const m = connectionMonitor(api3);
  const [status, setStatus] = useState(() => m.status);
  useEffect(() => m.subscribe(setStatus), []);
  return status;
}
function cloudShareLink(cfg, projectId, token) {
  if (!cfg.workerUrl) return "";
  return `${cfg.workerUrl}/g/${projectId}${token ? `?t=${token}` : ""}`;
}
function displayLink(url) {
  return url.replace(/^https?:\/\//i, "").replace(/\?.*$/, "");
}
var WorkerUnreachableError = class extends ShownError {
  constructor() {
    super("couldn't reach the Worker");
    this.name = "WorkerUnreachableError";
  }
};
async function send(url, init) {
  try {
    return await fetch(url, init);
  } catch (e) {
    if (e && e.name === "AbortError") throw e;
    throw new WorkerUnreachableError();
  }
}
async function putImage(cfg, projectId, photoId, blob, thumb) {
  const url = `${cfg.workerUrl}/img/${projectId}/${photoId}${thumb ? "?v=thumb" : ""}`;
  const res = await send(url, { method: "PUT", headers: { Authorization: `Bearer ${cfg.writeKey}`, "Content-Type": "image/jpeg" }, body: blob });
  if (!res.ok) throw new ShownError("image upload failed ({status})", { status: res.status });
}
var GKEY = "galleries";
var LEGACY_FOLDER = "All Photos";
function listGalleries(api3) {
  const v = api3.settings.get(GKEY, null);
  if (Array.isArray(v)) return v;
  const migrated = migrateLegacy(api3);
  api3.settings.set(GKEY, migrated);
  api3.settings.set("lastPublished", void 0);
  api3.settings.set("cloudProjects", void 0);
  return migrated;
}
function saveGalleries(api3, galleries) {
  api3.settings.set(GKEY, galleries);
}
function addGallery(api3, rec) {
  const galleries = listGalleries(api3).filter((g) => g.projectId !== rec.projectId);
  galleries.unshift(rec);
  saveGalleries(api3, galleries);
}
function removeGallery(api3, projectId) {
  saveGalleries(api3, listGalleries(api3).filter((g) => g.projectId !== projectId));
  api3.settings.set(`project:${projectId}`, void 0);
}
function canApplyDecisions(api3, g) {
  return !!api3.settings.get(`project:${g.projectId}`, null);
}
async function takeDown(cfg, projectId) {
  const res = await send(`${cfg.workerUrl}/g/${projectId}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${cfg.writeKey}` }
  });
  if (res.status === 401) throw new ShownError("the Worker rejected the write key");
  if (!res.ok) throw new ShownError("the Worker returned {status}", { status: res.status });
}
async function unpublishGallery(api3, projectId) {
  const cfg = cloudConfig(api3);
  if (!cfg.workerUrl || !cfg.writeKey) throw notConfigured(cfg);
  await takeDown(cfg, projectId);
  removeGallery(api3, projectId);
}
function migrateLegacy(api3) {
  const out = [];
  const seen = /* @__PURE__ */ new Set();
  const push = (rec) => {
    if (rec && rec.projectId && !seen.has(rec.projectId)) {
      seen.add(rec.projectId);
      out.push(rec);
    }
  };
  const last = api3.settings.get("lastPublished", null);
  const projects = api3.settings.get("cloudProjects", {}) || {};
  for (const id of Object.keys(projects)) {
    const cache = api3.settings.get(`project:${id}`, null);
    const isLast = !!last && last.projectId === id;
    push({
      projectId: id,
      kind: cache && cache.kind || isLast && last.kind || (id.startsWith("pub") ? "public" : "proofing"),
      title: cache && cache.title || isLast && last.title || "Gallery",
      token: isLast ? last.token || "" : "",
      folder: LEGACY_FOLDER,
      count: cachedCount(cache),
      createdAt: "",
      appliedAt: projects[id] && projects[id].appliedAt || "",
      lastInfo: null
    });
  }
  if (last) {
    push({
      projectId: last.projectId,
      kind: last.kind || "proofing",
      title: last.title || "Gallery",
      token: last.token || "",
      folder: LEGACY_FOLDER,
      count: cachedCount(api3.settings.get(`project:${last.projectId}`, null)),
      createdAt: "",
      appliedAt: "",
      lastInfo: null
    });
  }
  return out;
}
function cachedCount(cache) {
  return cache && Array.isArray(cache.photos) ? cache.photos.length : null;
}
function publicRenderSettings(defaults, webEdge) {
  return {
    ...defaults,
    format: "image/jpeg",
    longEdge: defaults.longEdge != null ? defaults.longEdge : webEdge,
    colorSpace: "srgb",
    includeMetadata: false,
    includeLocation: false
  };
}
function proofingRenderSettings(defaults, webEdge, quality) {
  return {
    ...defaults,
    format: "image/jpeg",
    quality,
    longEdge: webEdge,
    colorSpace: "srgb",
    includeMetadata: false,
    includeLocation: false
  };
}
function abortError() {
  return Object.assign(new Error("Publish cancelled."), { name: "AbortError" });
}
var PAINT_WAIT_MS = 100;
function afterPaint() {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, PAINT_WAIT_MS);
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => setTimeout(done, 0));
  });
}
async function prepareImages(api3, { source, webEdge, quality, exportSettings, getBlob, onProgress, signal }) {
  const items = source.map((p) => ({ photo: p, photoId: newPhotoId(), web: null, thumb: null, width: 0, height: 0, fellBack: false }));
  const total = source.length;
  const wantsRender = !!api3.export && !!exportSettings;
  let renderedById = null;
  if (wantsRender) {
    if (onProgress) onProgress({ phase: "render", done: 0, total });
    await afterPaint();
    if (signal && signal.aborted) throw abortError();
    try {
      const rendered = await api3.export.renderPhotos(source, exportSettings, (p) => {
        if (onProgress) onProgress({ phase: "render", done: p.done, total });
      }, { signal });
      renderedById = new Map((rendered || []).map((r) => [r.photo.id, r]));
    } catch (e) {
      if (signal && signal.aborted) throw abortError();
      console.warn("[web-tools] full-resolution render failed; publishing previews:", e);
      renderedById = null;
    }
    if (signal && signal.aborted) throw abortError();
  }
  for (const it of items) {
    const p = it.photo;
    let webBlob = null, width = 0, height = 0;
    const r = renderedById && renderedById.get(p.id);
    if (r && r.blob) {
      webBlob = r.blob;
      width = r.width;
      height = r.height;
    } else {
      const src = await getBlob(p);
      if (src) {
        const web = await encodeJpeg(src, webEdge, quality);
        webBlob = web.blob;
        width = web.w;
        height = web.h;
      }
      it.fellBack = wantsRender && !!webBlob;
    }
    if (webBlob) {
      it.web = webBlob;
      it.width = width;
      it.height = height;
      const t = await encodeJpeg(webBlob, 512, quality);
      it.thumb = t.blob;
    }
    if (signal && signal.aborted) throw abortError();
  }
  return items;
}
async function publishToCloud(api3, {
  kind,
  title,
  client,
  photographer,
  source,
  webEdge,
  quality,
  exportSettings,
  folder,
  getBlob,
  onProgress,
  signal
}) {
  const cfg = cloudConfig(api3);
  if (!cfg.workerUrl || !cfg.writeKey) throw new ShownError("Set your Worker URL and key in Preferences \u25B8 Web Tools.");
  const projectId = newProjectId(kind);
  const token = kind === "proofing" ? newProjectToken() : "";
  const prepared = await prepareImages(api3, { source, webEdge, quality, exportSettings, getBlob, onProgress, signal });
  const items = prepared.filter((it) => it.web);
  if (!items.length) throw new ShownError("None of the photos had an image to publish.");
  const manifestPhotos = [];
  let done = 0;
  if (onProgress) onProgress({ phase: "upload", done, total: items.length });
  try {
    for (const it of items) {
      if (signal && signal.aborted) throw abortError();
      await putImage(cfg, projectId, it.photoId, it.web, false);
      if (it.thumb) await putImage(cfg, projectId, it.photoId, it.thumb, true);
      manifestPhotos.push({
        photoId: it.photoId,
        catalogId: it.photo.id,
        filename: it.photo.filename,
        width: it.width,
        height: it.height,
        prePick: it.photo.flag === "pick" || it.photo.flag === "reject" ? it.photo.flag : "none"
      });
      done++;
      if (onProgress) onProgress({ phase: "upload", done, total: items.length });
    }
    if (signal && signal.aborted) throw abortError();
  } catch (e) {
    if (e && e.name === "AbortError" && done > 0) {
      await takeDown(cfg, projectId).catch((err) => console.warn(`[web-tools] couldn't take down the cancelled gallery ${projectId}:`, err));
    }
    throw e;
  }
  const project = makeProject({
    projectId,
    kind,
    title,
    photographer,
    client: kind === "proofing" ? client : void 0,
    token,
    photos: manifestPhotos
  });
  const res = await send(`${cfg.workerUrl}/project/${projectId}`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${cfg.writeKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ project })
  });
  if (!res.ok) throw new ShownError("manifest upload failed ({status})", { status: res.status });
  api3.settings.set(`project:${projectId}`, { projectId, kind, title, photos: project.photos.map((p) => ({ photoId: p.photoId, catalogId: p.catalogId })) });
  addGallery(api3, {
    projectId,
    kind,
    title,
    token,
    folder: folder || "",
    count: manifestPhotos.length,
    createdAt: project.createdAt,
    appliedAt: "",
    lastInfo: null
  });
  return {
    project,
    fallback: items.filter((it) => it.fellBack).length,
    skipped: prepared.length - items.length
  };
}
function decisionSummary(c, t) {
  return t("{picks}, {rejects}, {unset}", {
    picks: t("{count} picks", { count: c.pick || 0 }),
    rejects: t("{count} rejects", { count: c.reject || 0 }),
    unset: t("{count} unset", { count: c.none || 0 })
  });
}
function publishedStatus({ project, fallback, skipped }, t) {
  const lines = [t('Published "{title}".', { title: project.title })];
  if (fallback) lines.push(t("{count} photos published at preview size; the full-resolution render failed.", { count: fallback }));
  if (skipped) lines.push(t("{count} photos skipped; they had no image to publish.", { count: skipped }));
  return lines.join(" ");
}
async function fetchDecision(cfg, projectId) {
  const res = await send(`${cfg.workerUrl}/decision/${projectId}`, { headers: { Authorization: `Bearer ${cfg.writeKey}` } });
  if (res.status === 204 || res.status === 404) return null;
  if (!res.ok) throw new Error(`decision ${projectId}: ${res.status}`);
  return res.json();
}
async function applyDecision(api3, projectId, decision) {
  const cached = api3.settings.get(`project:${projectId}`, null);
  if (!cached) return null;
  const buckets = bucketDecision(cached, decision);
  const catalog = api3.stores.useCatalogStore.getState();
  if (buckets.pick.length) await catalog.applyFlag(buckets.pick, "pick");
  if (buckets.reject.length) await catalog.applyFlag(buckets.reject, "reject");
  if (buckets.none.length) await catalog.applyFlag(buckets.none, "none");
  return { projectId, title: cached.title, client: decision.client && decision.client.name, note: decision.note, counts: { pick: buckets.pick.length, reject: buckets.reject.length, none: buckets.none.length }, unknown: buckets.unknown.length };
}
async function sweep(api3, onApplied) {
  if (!cloudReady(api3)) return null;
  const cfg = cloudConfig(api3);
  const applied = /* @__PURE__ */ new Map();
  let lost = null;
  for (const g of listGalleries(api3)) {
    if (g.kind !== "proofing" || !canApplyDecisions(api3, g)) continue;
    let decision;
    try {
      decision = await fetchDecision(cfg, g.projectId);
    } catch (e) {
      if (e instanceof WorkerUnreachableError) {
        lost = await connectionMonitor(api3).recheck(false);
        break;
      }
      continue;
    }
    if (!decision || validateDecision(decision).length) continue;
    if (g.appliedAt && g.appliedAt >= decision.submittedAt) continue;
    let info;
    try {
      info = await applyDecision(api3, g.projectId, decision);
    } catch (e) {
      console.warn(`[web-tools] couldn't apply the decision for ${g.projectId}; retrying on the next poll:`, e);
      continue;
    }
    if (!info) continue;
    applied.set(g.projectId, {
      appliedAt: decision.submittedAt,
      lastInfo: { client: info.client || "", counts: info.counts, note: info.note || "", at: decision.submittedAt }
    });
    if (onApplied) onApplied(info);
  }
  if (applied.size) saveGalleries(api3, listGalleries(api3).map((g) => applied.has(g.projectId) ? { ...g, ...applied.get(g.projectId) } : g));
  return lost;
}
function startCloudPoller(api3, onApplied) {
  const tick = () => pollConnection(api3).then((s) => s.ok ? sweep(api3, onApplied) : null).catch(() => {
  });
  const t = setInterval(tick, 3e4);
  tick();
  return () => clearInterval(t);
}
function checkCloudNow(api3, onApplied) {
  return sweep(api3, onApplied);
}

// src/prefs.js
var WEB_EDGE = { min: 768, max: 4096, step: 64, fallback: 2048 };
var QUALITY = { min: 0.5, max: 0.97, step: 0.01, fallback: 0.85 };
var clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
function normalizeWebEdge(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return WEB_EDGE.fallback;
  const stepped = WEB_EDGE.min + Math.round((n - WEB_EDGE.min) / WEB_EDGE.step) * WEB_EDGE.step;
  return clamp(stepped, WEB_EDGE.min, WEB_EDGE.max);
}
function normalizeQuality(value) {
  const n = Number(value);
  if (value == null || value === "" || !Number.isFinite(n)) return QUALITY.fallback;
  return clamp(Math.round(n * 100) / 100, QUALITY.min, QUALITY.max);
}
var PROOFING_IMAGES = ["preview", "render"];
function readPrefs(api3) {
  const g = (k, f) => api3.settings.get(k, f);
  const proofingImages = g("proofingImages", "preview");
  return {
    photographer: g("photographer", ""),
    webEdge: normalizeWebEdge(g("webEdge", WEB_EDGE.fallback)),
    quality: normalizeQuality(g("quality", QUALITY.fallback)),
    source: g("source", "picks"),
    proofingImages: PROOFING_IMAGES.includes(proofingImages) ? proofingImages : "preview"
  };
}

// src/SetupWizard.jsx
var React;
var api;
function h(...a) {
  return React.createElement(...a);
}
var TEXT_SM = "text-[11px]";
var blurOnEnter = (e) => {
  if (e.key === "Enter") e.currentTarget.blur();
};
function makeSetupWizard(ctx) {
  React = ctx.React;
  api = ctx.api;
  return function SetupWizard() {
    const { Field, TextInput, Select, NumberInput, Stack, Row, ColourMark, tokens } = api.ui;
    const { useState, useEffect } = React;
    const t = api.i18n.useT();
    const [, force] = useState(0);
    useEffect(() => api.settings.onChange(() => force((n) => n + 1)), []);
    const conn = useConnection(React, api);
    const prefs = readPrefs(api);
    const [workerUrl, setWorkerUrl] = useState(api.settings.get("cloudWorkerUrl", ""));
    const [writeKey, setWriteKey] = useState(currentWriteKey());
    const [webEdge, setWebEdge] = useState(prefs.webEdge);
    const [quality, setQuality] = useState(prefs.quality);
    const commitWorkerUrl = (raw) => {
      setWorkerUrl(raw);
      api.settings.set("cloudWorkerUrl", raw);
    };
    const commitWebEdge = () => {
      const v = normalizeWebEdge(webEdge);
      setWebEdge(v);
      api.settings.set("webEdge", v);
    };
    const commitQuality = () => {
      const v = normalizeQuality(quality);
      setQuality(v);
      api.settings.set("quality", v);
    };
    return h(
      "div",
      { className: TEXT_SM, style: { color: tokens.textPrimary } },
      h(
        Stack,
        { gap: 16 },
        h(
          Field,
          null,
          h(
            Row,
            { gap: 8 },
            h(ColourMark, { colour: connColor(conn.state, tokens), filled: conn.state === "ok" }),
            h("span", null, t(conn.message, conn.values))
          )
        ),
        h(
          Field,
          { label: t("Worker URL") },
          h(TextInput, {
            placeholder: "https://swt-worker.you.workers.dev",
            value: workerUrl,
            onChange: commitWorkerUrl,
            title: t("The URL printed when you deployed the gallery Worker (see the Web Tools README). Safelight reaches workers.dev URLs; a custom domain also needs the SAFELIGHT_GALLERY_ORIGINS environment variable.")
          })
        ),
        h(
          Field,
          { label: t("Write key") },
          h(TextInput, {
            type: "password",
            placeholder: t("your WRITE_KEY"),
            value: writeKey,
            title: t("The write key printed when you deployed the Worker. It is kept in your system keychain."),
            onChange: (v) => {
              setWriteKey(v);
              saveWriteKey(api, v);
            }
          })
        ),
        h(
          Field,
          { label: t("Which photos to publish") },
          h(Select, {
            value: prefs.source,
            onChange: (v) => api.settings.set("source", v),
            options: [
              { value: "picks", label: t("My picks (flagged)") },
              { value: "selected", label: t("Selected photos") },
              { value: "all", label: t("All (except rejects)") }
            ]
          })
        ),
        h(
          Field,
          { label: t("Your name / studio") },
          h(TextInput, { value: prefs.photographer, placeholder: t("Shown on public galleries"), onChange: (v) => api.settings.set("photographer", v) })
        ),
        h(
          Field,
          { label: t("Proofing images") },
          h(Select, {
            value: prefs.proofingImages,
            onChange: (v) => api.settings.set("proofingImages", v),
            title: t("The catalogue preview publishes at once. A render takes each photo through the develop pipeline at the Image size below, which takes longer."),
            options: [
              { value: "preview", label: t("Catalogue preview (fast)") },
              { value: "render", label: t("Rendered at Image size") }
            ]
          })
        ),
        h(
          Field,
          { label: t("Image size (px)") },
          h(NumberInput, {
            min: WEB_EDGE.min,
            max: WEB_EDGE.max,
            step: WEB_EDGE.step,
            value: webEdge,
            width: "90px",
            "aria-label": t("Image size in pixels"),
            title: t("Long edge of rendered proofing images, and of public images while Export is set to Original"),
            onChange: setWebEdge,
            onBlur: commitWebEdge,
            onKeyDown: blurOnEnter
          })
        ),
        h(
          Field,
          { label: t("Quality") },
          h(NumberInput, {
            min: QUALITY.min,
            max: QUALITY.max,
            step: QUALITY.step,
            value: quality,
            width: "80px",
            "aria-label": t("JPEG quality"),
            title: t("JPEG quality of proofing images, from 0.5 to 0.97"),
            onChange: setQuality,
            onBlur: commitQuality,
            onKeyDown: blurOnEnter
          })
        )
      )
    );
  };
}

// src/index.jsx
var api2 = null;
var React2 = null;
var store = null;
var stopCloud = null;
var stopKeyWatch = null;
function h2(...args) {
  return React2.createElement(...args);
}
var cat = () => api2.stores.useCatalogStore;
var uiStore = () => api2.stores.useUIStore;
async function previewBlob(photo) {
  if (photo.thumbnailBlob) return photo.thumbnailBlob;
  if (photo.thumbnailUrl) {
    try {
      return await (await fetch(photo.thumbnailUrl)).blob();
    } catch {
      return null;
    }
  }
  return null;
}
function activeFolder() {
  try {
    return uiStore().getState().activeFolder;
  } catch {
    return null;
  }
}
function projectName() {
  const s = api2.stores.useProjectStore.getState();
  return s.name || s.tree && s.tree.name || "Project";
}
var ALL_PHOTOS = "All Photos";
function folderLabel(f) {
  return f == null ? ALL_PHOTOS : f === "" ? projectName() : f;
}
function shownFolder(folder, t) {
  return !folder || folder === ALL_PHOTOS ? t("All Photos") : folder;
}
function showSubfolders() {
  try {
    return !!api2.stores.useSettings.getState().showSubfolderPhotos;
  } catch {
    return false;
  }
}
function inActiveFolder(p, f) {
  if (f == null) return true;
  if (p.folder === f) return true;
  if (!showSubfolders()) return false;
  return f === "" || p.folder && p.folder.startsWith(f + "/");
}
function sourcePhotos() {
  const c = cat().getState();
  const all = c.photos;
  const s = readPrefs(api2);
  if (s.source === "selected") return all.filter((p) => c.selectedIds.has(p.id));
  const f = activeFolder();
  const base = s.source === "all" ? all.filter((p) => p.flag !== "reject") : all.filter((p) => p.flag === "pick");
  return base.filter((p) => inActiveFolder(p, f));
}
function buildExportSettings(kind, s) {
  if (kind === "proofing" && s.proofingImages !== "render") return null;
  if (!api2.export || typeof api2.export.getDefaultSettings !== "function") return null;
  let def = null;
  try {
    def = api2.export.getDefaultSettings();
  } catch {
    return null;
  }
  if (!def) return null;
  return kind === "public" ? publicRenderSettings(def, s.webEdge) : proofingRenderSettings(def, s.webEdge, s.quality);
}
function ensureCloudPoller() {
  if (stopCloud) return;
  stopCloud = startCloudPoller(api2, (info) => store.getState()._onApplied(info));
}
var errorMessage = (e) => e instanceof ShownError ? api2.i18n.t(e.text, e.values) : e && e.message ? e.message : String(e);
function appliedStatus(info) {
  const values = {
    client: info.client || api2.i18n.t("client"),
    title: info.title,
    summary: decisionSummary(info.counts, api2.i18n.t),
    count: info.unknown
  };
  return info.unknown ? api2.i18n.t(`Applied {client}'s decision to "{title}": {summary}, {count} unmatched.`, values) : api2.i18n.t(`Applied {client}'s decision to "{title}": {summary}.`, values);
}
var EMPTY_FORM = { title: "", clientName: "", clientEmail: "" };
function makeStore() {
  return api2.stores.create((set, get) => ({
    busy: false,
    cancelling: false,
    // Cancel was clicked; the photo being rendered still finishes
    progress: null,
    // {phase: "render" | "upload", done, total} while publishing
    controller: null,
    status: "",
    statusTone: "info",
    // "error" for a failure the connection may explain
    errorEpoch: 0,
    // the connection epoch a failed publish ran in
    lastApplied: null,
    // info from the poller (most recent applied decision)
    draft: { mode: "proofing", ...EMPTY_FORM },
    // Bumped when a publish clears the form, so its fields mount as new inputs.
    // A cleared input keeps the browser's own undo history, and Ctrl+Z with no
    // field focused would put the old entry back, doubled, into the form.
    formKey: 0,
    setDraft(patch) {
      set({ draft: { ...get().draft, ...patch } });
    },
    setStatusMsg(status) {
      set({ status, statusTone: "info" });
    },
    /** A failure the connection may explain, kept until a passing check from a
     *  later epoch than `epoch`. */
    failed(status, epoch) {
      set({ status, statusTone: "error", errorEpoch: epoch });
    },
    /** A publish failure is cleared by a passing check from a later epoch:
     *  after the URL or key changed, a check the person asked for, or the
     *  Worker coming back. */
    connectionIs(ok, epoch) {
      const s = get();
      if (ok && s.statusTone === "error" && epoch > s.errorEpoch) set({ status: "", statusTone: "info" });
    },
    async publish() {
      if (get().busy) return;
      const { mode, title, clientName, clientEmail } = get().draft;
      const kind = mode === "public" ? "public" : "proofing";
      const photos = sourcePhotos();
      if (!photos.length) {
        set({ status: api2.i18n.t("No photos match the selected source."), statusTone: "info" });
        return;
      }
      if (!cloudReady(api2)) {
        set({ status: api2.i18n.t("Add your Worker URL and key in Preferences \u25B8 Web Tools."), statusTone: "info" });
        return;
      }
      const controller = new AbortController();
      set({ busy: true, cancelling: false, status: "", statusTone: "info", progress: null, controller });
      try {
        const s = readPrefs(api2);
        const published = await publishToCloud(api2, {
          kind,
          title: title || api2.i18n.t("Untitled gallery"),
          client: { name: clientName, email: clientEmail },
          photographer: s.photographer,
          source: photos,
          webEdge: s.webEdge,
          quality: s.quality,
          exportSettings: buildExportSettings(kind, s),
          folder: folderLabel(activeFolder()),
          getBlob: previewBlob,
          signal: controller.signal,
          onProgress: (progress) => set({ progress })
        });
        ensureCloudPoller();
        set({ status: publishedStatus(published, api2.i18n.t), statusTone: "info", draft: { ...get().draft, ...EMPTY_FORM }, formKey: get().formKey + 1 });
      } catch (e) {
        if (e && e.name === "AbortError") set({ status: api2.i18n.t("Publish cancelled."), statusTone: "info" });
        else {
          get().failed(api2.i18n.t("Publish failed: {error}", { error: errorMessage(e) }), connectionEpoch(api2));
          if (e instanceof WorkerUnreachableError) recheckConnection(api2).catch(() => {
          });
        }
      } finally {
        set({ busy: false, cancelling: false, progress: null, controller: null });
      }
    },
    cancel() {
      const c = get().controller;
      if (!c || c.signal.aborted) return;
      c.abort();
      set({ cancelling: true });
    },
    async unpublish(g) {
      const ok = await api2.ui.confirmDialog({
        title: api2.i18n.t("Take this gallery off the web?"),
        message: g.kind === "proofing" && canApplyDecisions(api2, g) ? api2.i18n.t(`"{title}" will be deleted from your Worker. Its link stops working, and a client decision not yet applied is lost. This can't be undone.`, { title: g.title }) : api2.i18n.t(`"{title}" will be deleted from your Worker. Its link stops working. This can't be undone.`, { title: g.title }),
        confirmLabel: api2.i18n.t("Remove"),
        variant: "danger"
      });
      if (!ok) return;
      try {
        await unpublishGallery(api2, g.projectId);
        set({ status: api2.i18n.t("Gallery removed."), statusTone: "info" });
      } catch (e) {
        get().failed(api2.i18n.t(`Couldn't remove "{title}": {error}.`, { title: g.title, error: errorMessage(e) }), connectionEpoch(api2));
        if (e instanceof WorkerUnreachableError) recheckConnection(api2).catch(() => {
        });
      }
    },
    async checkNow() {
      const checkFailed = (conn2) => get().failed(api2.i18n.t("Couldn't check for client decisions. {reason}.", { reason: api2.i18n.t(conn2.message, conn2.values) }), conn2.epoch);
      const conn = await recheckConnection(api2, { asked: true });
      if (!conn.ok) {
        checkFailed(conn);
        return;
      }
      let applied = 0;
      const lost = await checkCloudNow(api2, (info) => {
        applied++;
        get()._onApplied(info);
      });
      if (lost && !lost.ok) checkFailed(lost);
      else if (!applied) set({ status: api2.i18n.t("No new client decisions yet."), statusTone: "info" });
    },
    _onApplied(info) {
      set({
        lastApplied: info,
        status: appliedStatus(info),
        statusTone: "info"
      });
    }
  }));
}
var TEXT_SM2 = "text-[11px]";
function busyLabel(progress, cancelling, tr) {
  if (cancelling) return tr("Cancelling\u2026");
  if (!progress) return tr("Preparing\u2026");
  const values = { n: Math.min(progress.done + 1, progress.total), total: progress.total };
  return progress.phase === "render" ? tr("Rendering {n} of {total}\u2026", values) : tr("Uploading {n} of {total}\u2026", values);
}
function setupTitle(state, tr) {
  if (state === "unconfigured") return tr("Deploy the gallery Worker once (see the Web Tools README), then paste its URL and key here.");
  if (state === "ok" || state === "checking") return tr("The Worker URL, write key and gallery defaults, in Preferences \u25B8 Web Tools");
  return tr("Check the Worker URL and write key in Preferences \u25B8 Web Tools");
}
function withParts(text, parts) {
  return text.split(/\{(\w+)\}/).map((piece, i) => i % 2 ? h2(React2.Fragment, { key: i }, parts[piece]) : piece);
}
function WebToolsPanel() {
  const { Button, TextInput, SegmentedControl, ProgressBar, Badge, Card, Stack, Row, ColourMark, tokens: t } = api2.ui;
  const { Panel } = api2.components;
  const { useState, useEffect } = React2;
  const tr = api2.i18n.useT();
  cat()((s2) => s2.selectedIds);
  cat()((s2) => s2.photos);
  const curFolder = uiStore()((s2) => s2.activeFolder);
  api2.stores.useProjectStore((s2) => s2.name);
  const busy = store((s2) => s2.busy);
  const cancelling = store((s2) => s2.cancelling);
  const progress = store((s2) => s2.progress);
  const status = store((s2) => s2.status);
  const statusTone = store((s2) => s2.statusTone);
  const lastApplied = store((s2) => s2.lastApplied);
  const draft = store((s2) => s2.draft);
  const formKey = store((s2) => s2.formKey);
  const st = store.getState();
  const [, setTick] = useState(0);
  useEffect(() => api2.settings.onChange(() => setTick((n) => n + 1)), []);
  const conn = useConnection(React2, api2);
  useEffect(() => {
    if (conn.state !== "checking") st.connectionIs(conn.ok, conn.epoch);
  });
  const s = readPrefs(api2);
  const cloudOk = cloudReady(api2);
  const cfg = cloudConfig(api2);
  const copy = (text) => {
    try {
      navigator.clipboard.writeText(text);
      st.setStatusMsg(tr("Link copied."));
    } catch {
    }
  };
  const openUrl = (u) => {
    try {
      if (/^https?:\/\//i.test(u)) window.open(u, "_blank", "noopener");
    } catch {
    }
  };
  const openSetup = () => {
    try {
      if (api2.preferences && api2.preferences.open) api2.preferences.open("web-tools");
    } catch {
    }
  };
  const mode = draft.mode;
  const count = sourcePhotos().length;
  const sourceLabel = s.source === "selected" ? tr("selected photos") : s.source === "all" ? tr("all (non-rejected)") : tr("your picks");
  const photos = (n) => tr("{count} photos", { count: n });
  const galleries = listGalleries(api2);
  const groups = [];
  const byFolder = /* @__PURE__ */ new Map();
  for (const g of galleries) {
    const key2 = shownFolder(g.folder, tr);
    if (!byFolder.has(key2)) {
      byFolder.set(key2, []);
      groups.push(key2);
    }
    byFolder.get(key2).push(g);
  }
  const linkStyle = { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 };
  const secondary = { color: t.textSecondary };
  const renderGallery = (g) => {
    const url = cloudShareLink(cfg, g.projectId, g.token);
    const decided = g.lastInfo && {
      client: g.lastInfo.client || tr("Client"),
      summary: decisionSummary(g.lastInfo.counts, tr),
      note: g.lastInfo.note
    };
    const decision = decided ? decided.note ? tr("{client}: {summary} \u2014 \u201C{note}\u201D", decided) : tr("{client}: {summary}", decided) : canApplyDecisions(api2, g) ? tr("Awaiting client decision\u2026") : tr("Client decisions can't be applied to this older gallery");
    return h2(
      Card,
      { key: g.projectId },
      h2(
        Stack,
        { gap: 6 },
        h2(
          Row,
          { gap: 6 },
          h2("span", { style: { flex: 1, fontWeight: 600, wordBreak: "break-word" } }, g.title),
          h2(Badge, null, g.kind === "public" ? tr("Public") : tr("Proofing"))
        ),
        g.count > 0 ? h2("div", { style: secondary }, photos(g.count)) : null,
        url ? h2(
          React2.Fragment,
          null,
          h2("div", { style: linkStyle }, displayLink(url)),
          h2(
            Row,
            { gap: 6, wrap: true },
            h2(Button, { variant: "primary", size: "sm", onClick: () => openUrl(url) }, tr("Open")),
            h2(Button, { size: "sm", onClick: () => copy(url), title: g.token ? tr("Copy the client's link, with their access token") : tr("Copy the gallery's link") }, tr("Copy")),
            h2(
              "span",
              { style: { marginLeft: "auto" } },
              h2(Button, {
                variant: "ghost",
                size: "sm",
                onClick: () => st.unpublish(g),
                title: tr("Delete this gallery from the web: its link stops working")
              }, tr("Remove"))
            )
          )
        ) : h2("div", { style: { color: warningColour(t) } }, tr("Add your Worker URL + key to get the link.")),
        g.kind === "proofing" ? h2("div", { style: secondary }, decision) : null
      )
    );
  };
  return /* @__PURE__ */ h2("div", { className: TEXT_SM2, style: { color: t.textPrimary } }, /* @__PURE__ */ h2(Panel, { id: "Status", title: tr("Status") }, /* @__PURE__ */ h2(Row, { gap: 6 }, /* @__PURE__ */ h2(ColourMark, { colour: connColor(conn.state, t), filled: conn.state === "ok" }), /* @__PURE__ */ h2("span", { style: { flex: 1, ...secondary } }, conn.ok ? tr("Ready to publish") : tr(conn.message, conn.values)), /* @__PURE__ */ h2(Button, { variant: "ghost", size: "sm", onClick: openSetup, title: setupTitle(conn.state, tr) }, tr("Set up")))), /* @__PURE__ */ h2(Panel, { id: "New gallery", title: tr("New gallery") }, /* @__PURE__ */ h2(Stack, { gap: 8 }, /* @__PURE__ */ h2(
    SegmentedControl,
    {
      value: mode,
      onChange: (v) => st.setDraft({ mode: v }),
      options: [
        { value: "proofing", label: tr("Proofing"), title: tr("Client picks/rejects come back to you") },
        { value: "public", label: tr("Public"), title: tr("A public portfolio gallery (no client review), rendered at your export resolution and quality (Preferences \u25B8 Export)") }
      ]
    }
  ), /* @__PURE__ */ h2(TextInput, { key: `title-${formKey}`, placeholder: tr("Gallery title"), value: draft.title, onChange: (v) => st.setDraft({ title: v }) }), mode === "proofing" && /* @__PURE__ */ h2(React2.Fragment, null, /* @__PURE__ */ h2(TextInput, { key: `client-${formKey}`, placeholder: tr("Client name"), value: draft.clientName, onChange: (v) => st.setDraft({ clientName: v }) }), /* @__PURE__ */ h2(TextInput, { key: `email-${formKey}`, placeholder: tr("Client email (optional)"), value: draft.clientEmail, onChange: (v) => st.setDraft({ clientEmail: v }) })), /* @__PURE__ */ h2("div", { style: secondary }, withParts(s.source === "selected" ? tr("Source: {source} \u2014 {photos}") : tr("Source: {source} in {folder} \u2014 {photos}"), {
    source: /* @__PURE__ */ h2("b", null, sourceLabel),
    folder: /* @__PURE__ */ h2("b", null, shownFolder(folderLabel(curFolder), tr)),
    photos: photos(count)
  })), /* @__PURE__ */ h2(Button, { variant: "primary", full: true, disabled: busy || !conn.ok || !count, onClick: () => st.publish() }, busy ? busyLabel(progress, cancelling, tr) : mode === "public" ? tr("Publish portfolio \xB7 {photos}", { photos: photos(count) }) : tr("Publish proofing \xB7 {photos}", { photos: photos(count) })), busy && /* @__PURE__ */ h2(Row, { gap: 6 }, /* @__PURE__ */ h2("div", { style: { flex: 1, minWidth: 0 } }, /* @__PURE__ */ h2(
    ProgressBar,
    {
      label: busyLabel(progress, cancelling, tr),
      indeterminate: cancelling || !progress || progress.done === 0,
      value: progress && progress.total ? progress.done / progress.total : 0
    }
  )), /* @__PURE__ */ h2(Button, { size: "sm", disabled: cancelling, onClick: () => st.cancel(), title: tr("Stop the publish once the photo in hand is done; anything already uploaded is taken down") }, tr("Cancel"))))), galleries.length > 0 && /* @__PURE__ */ h2(Panel, { id: "Your galleries", title: tr("Your galleries") }, /* @__PURE__ */ h2(Stack, { gap: 8 }, groups.map((folder) => /* @__PURE__ */ h2(React2.Fragment, { key: folder }, /* @__PURE__ */ h2("div", { style: { color: t.textMuted, marginTop: "2px" } }, folder), byFolder.get(folder).map(renderGallery))))), /* @__PURE__ */ h2(Panel, { id: "Client decisions", title: tr("Client decisions") }, /* @__PURE__ */ h2(Stack, { gap: 8 }, /* @__PURE__ */ h2(Row, { gap: 6 }, /* @__PURE__ */ h2(Button, { size: "sm", disabled: !cloudOk, onClick: () => st.checkNow(), title: tr("Every gallery is also checked for client replies automatically") }, tr("Check now"))), lastApplied && /* @__PURE__ */ h2("div", { style: secondary }, tr("Last: {client} \u2192 \u201C{title}\u201D", { client: lastApplied.client || tr("client"), title: lastApplied.title }), lastApplied.note ? /* @__PURE__ */ h2("div", { style: { fontStyle: "italic", marginTop: "3px" } }, "\u201C", lastApplied.note, "\u201D") : null))), /* @__PURE__ */ h2(
    "p",
    {
      role: "status",
      "aria-live": "polite",
      style: status ? { margin: 0, padding: "12px", lineHeight: 1.4, color: statusTone === "error" ? dangerColour(t) : t.textSecondary } : { margin: 0 }
    },
    status
  ));
}
function withBoundary(Comp, label) {
  return class extends React2.Component {
    constructor(p) {
      super(p);
      this.state = { err: null };
    }
    static getDerivedStateFromError(err) {
      return { err };
    }
    render() {
      if (!this.state.err) return React2.createElement(Comp, this.props);
      const t = api2.ui.tokens;
      return React2.createElement(
        "div",
        { className: TEXT_SM2, style: { padding: "12px", color: t.textPrimary } },
        React2.createElement(
          "div",
          { style: { color: dangerColour(t), marginBottom: "6px" } },
          label === "panel" ? api2.i18n.t("Web Tools panel error \u2014 please report this:") : api2.i18n.t("Web Tools settings error \u2014 please report this:")
        ),
        React2.createElement(
          "pre",
          { style: { whiteSpace: "pre-wrap", color: t.textSecondary } },
          String(this.state.err && this.state.err.message || this.state.err)
        )
      );
    }
  };
}
function activate(_api) {
  api2 = _api;
  React2 = api2.react;
  store = makeStore();
  api2.registerPanel({
    id: "web-tools.panel",
    title: "Web Tools",
    component: withBoundary(WebToolsPanel, "panel"),
    defaultDock: { module: "library", direction: "right", order: 3, width: 300, height: 380 }
  });
  api2.registerSettings({
    title: "Web Tools",
    fields: [],
    keywords: ["gallery", "proofing", "publish", "client", "cloudflare", "worker"],
    component: withBoundary(makeSetupWizard({ React: React2, store, api: api2 }), "settings")
  });
  stopKeyWatch = watchWriteKey(api2);
  const activeApi = api2;
  loadWriteKey(api2).catch(() => {
  }).then(() => {
    if (api2 === activeApi) ensureCloudPoller();
  });
}
function deactivate() {
  if (stopCloud) {
    stopCloud();
    stopCloud = null;
  }
  if (stopKeyWatch) {
    stopKeyWatch();
    stopKeyWatch = null;
  }
  stopConnectionMonitor();
  if (store) store.getState().cancel();
  forgetWriteKey();
  api2 = null;
  React2 = null;
  store = null;
}
export {
  activate,
  deactivate
};
