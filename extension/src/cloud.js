// Direct Cloudflare path — the extension talks to the gallery Worker itself, so
// there is NO local helper, folder, or wrangler. The app's CSP lets it reach
// https://*.workers.dev; a Worker on any other domain is blocked unless the
// SAFELIGHT_GALLERY_ORIGINS environment variable names it.
//
// Publish = upload images + manifest to the Worker. Decisions = poll the Worker
// and apply flags. The Worker URL lives in api.settings; the write key in the
// system keychain (write-key.js).
//
// Galleries are tracked as a LIST in settings (key "galleries"), so several can
// be live at once — publish one folder's picks, keep editing, and each gallery's
// client decisions sync back independently on the poll.

import { newProjectId, newProjectToken, newPhotoId, makeProject, validateDecision, bucketDecision } from "../../shared/protocol.js";
import { encodeJpeg } from "./images.js";
import { currentWriteKey, onWriteKeyChange } from "./write-key.js";

/** An error the panel shows in the person's language. `text` is the English,
 *  a key of locales/<code>.json, and `values` fill its {placeholders};
 *  `message` is the English with them filled. */
export class ShownError extends Error {
  constructor(text, values) {
    super(values ? text.replace(/\{(\w+)\}/g, (token, name) => (name in values ? String(values[name]) : token)) : text);
    this.text = text;
    this.values = values;
  }
}

export function cloudConfig(api) {
  // Normalize at read-time so a URL pasted without a scheme (e.g. straight from
  // the Cloudflare dashboard, "swt-worker.you.workers.dev") still resolves to the
  // Worker. Without https://, fetch() and window.open() resolve relative to the
  // app:// origin — uploads silently fail and "Open" spawns a new app window.
  let workerUrl = (api.settings.get("cloudWorkerUrl", "") || "").trim().replace(/\/+$/, "");
  if (workerUrl && !/^https?:\/\//i.test(workerUrl)) workerUrl = "https://" + workerUrl;
  return {
    workerUrl,
    writeKey: currentWriteKey(),
  };
}
export function cloudReady(api) {
  const c = cloudConfig(api);
  return !!(c.workerUrl && c.writeKey);
}

// Chromium reports a fetch its content security policy blocked in a task of its
// own, after the fetch has already failed, so a failed probe waits this long
// for the report before calling the Worker merely unreachable.
const VIOLATION_WAIT_MS = 50;

function originOf(url) {
  try { return new URL(url).origin; } catch { return ""; }
}

/** fetch(), resolving to { response, blocked }: `response` is null when nothing
 *  came back, and `blocked` is set when the app's policy refused the URL rather
 *  than the Worker being down. A Worker outside the allowed origins and a stopped one both fail
 *  as "Failed to fetch"; only the policy's violation report tells them apart. */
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

/** What an action that needs the Worker URL and key rejects with, naming what is missing. */
function notConfigured(c) {
  if (!c.workerUrl && !c.writeKey) return new ShownError("add your Worker URL + key in Preferences ▸ Web Tools");
  if (!c.workerUrl) return new ShownError("add your Worker URL in Preferences ▸ Web Tools");
  return new ShownError("add your write key in Preferences ▸ Web Tools");
}

/**
 * Live connectivity probe — what makes the status dot mean "actually reachable
 * and authorized", not just "both fields are filled in". GET /health with the
 * write key answers {ok:true, auth:true|false} on a current Worker. A Worker
 * deployed before 0.2.2 leaves `auth` out; for it the key is tried on
 * GET /decision/<probe> (404 = accepted, 401 = rejected), which costs a 404
 * line in the console.
 * Never throws; always resolves to a {state, ok, message, values?} object:
 * `message` is the English, a key of locales/<code>.json, with `values` for
 * its placeholders.
 */
export async function checkConnection(api, { signal } = {}) {
  const c = cloudConfig(api);
  if (!c.workerUrl || !c.writeKey) return unconfigured(c);
  const headers = { Authorization: `Bearer ${c.writeKey}` };
  const h = await probe(`${c.workerUrl}/health`, { headers, signal });
  if (!h.response) return unreachable(h.blocked);
  if (!h.response.ok) return { state: "unreachable", ok: false, message: "Worker returned {status}", values: { status: h.response.status } };
  const health = await h.response.json().catch(() => null);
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

/** The Worker URL and write key as one value, to tell when either changed. */
export function configId(api) {
  const c = cloudConfig(api);
  return `${c.workerUrl}\n${c.writeKey}`;
}

let sharedCheck = null;

/** checkConnection, with every caller asking about the same URL and key while
 *  one is under way handed that one, so the panel and Preferences don't each
 *  send their own. */
export function sharedConnectionCheck(api) {
  const id = configId(api);
  if (sharedCheck && sharedCheck.id === id) return sharedCheck.promise;
  const promise = checkConnection(api).finally(() => {
    if (sharedCheck && sharedCheck.promise === promise) sharedCheck = null;
  });
  sharedCheck = { id, promise };
  return promise;
}

// tokens.danger and tokens.warning arrive with Safelight 3.2.9; an older core
// has neither, and the label colours are what they resolve to by default.
export const dangerColour = (tokens) => tokens.danger || tokens.labelRed;
export const warningColour = (tokens) => tokens.warning || tokens.labelYellow;

/** Dot colour for a checkConnection state, from the kit's `tokens`. */
export function connColor(state, tokens) {
  switch (state) {
    case "ok": return tokens.labelGreen;
    case "checking": return warningColour(tokens);
    case "unconfigured": return tokens.textSecondary;
    default: return dangerColour(tokens); // unreachable | bad-worker | bad-key
  }
}

const CHECKING = { state: "checking", ok: false, message: "Checking…" };
const CONFIG_DEBOUNCE_MS = 400;
// The decision poll re-checks a Worker it couldn't reach once the last answer
// is this old, so a check that has only just run isn't repeated.
const RETRY_UNREACHABLE_MS = 5000;
// A Worker that answered is asked again on the next 30 s poll, so the dot turns
// red when it stops, whether or not any gallery is waiting on a decision.
const RECHECK_OK_MS = 25000;

/**
 * The one connection state every view and the decision poll share, so a
 * Worker URL change is probed once however many views are open (a CSP-blocked
 * probe fails at once, so a per-view debounce started a second one).
 *
 * `epoch` counts the answers that are news: the Worker URL or key changed, the
 * person asked for a check, or the Worker came back after it couldn't be
 * reached. A publish failure is cleared only by an "ok" from a later epoch, so
 * the check a remount runs doesn't hide it.
 */
function createMonitor(api) {
  let epoch = 0;
  let id = configId(api);
  let status = { ...CHECKING, epoch };
  let settled = null;
  let pending = null;
  let runId = 0;
  let timer = null;
  const subscribers = new Set();
  const emit = (s) => { status = s; for (const fn of [...subscribers]) fn(s); };

  const run = () => {
    if (timer) { clearTimeout(timer); timer = null; }
    const myRun = ++runId;
    const runConfig = configId(api);
    const promise = sharedConnectionCheck(api).then((s) => {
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
    const next = configId(api);
    if (next === id) return;
    id = next;
    epoch++;
    ++runId;
    pending = null;
    emit({ ...CHECKING, epoch });
    if (timer) clearTimeout(timer);
    timer = setTimeout(run, CONFIG_DEBOUNCE_MS);
  };
  const offSettings = api.settings.onChange ? api.settings.onChange(configChanged) : null;
  const offKey = onWriteKeyChange(configChanged);

  const current = () => {
    if (pending) return pending;
    if (settled && settled.id === configId(api) && !timer) return Promise.resolve(settled);
    return run();
  };

  return {
    api,
    get status() { return status; },
    get epoch() { return epoch; },
    current,
    recheck(asked) {
      if (asked) epoch++;
      return run();
    },
    subscribe(fn) {
      subscribers.add(fn);
      current().catch(() => {});
      return () => subscribers.delete(fn);
    },
    stop() {
      ++runId;
      if (timer) clearTimeout(timer);
      if (typeof offSettings === "function") offSettings();
      offKey();
      subscribers.clear();
    },
  };
}

let monitor = null;

function connectionMonitor(api) {
  if (monitor && monitor.api === api) return monitor;
  if (monitor) monitor.stop();
  monitor = createMonitor(api);
  return monitor;
}

export function stopConnectionMonitor() {
  if (monitor) { monitor.stop(); monitor = null; }
}

/** Check the connection again now, for every view showing it. `asked` marks a
 *  check the person asked for (Check now), whose "ok" clears a publish failure. */
export function recheckConnection(api, { asked = false } = {}) {
  return connectionMonitor(api).recheck(asked);
}

/** The connection epoch now, to stamp a publish failure with. */
export function connectionEpoch(api) {
  return connectionMonitor(api).epoch;
}

/**
 * The connection state the decision poll goes by: the last answer for the
 * current Worker URL and key, checked again when the Worker answered (it may
 * have stopped) or couldn't be reached (it may be back), but not when the app's
 * policy reported blocking the URL, the key is rejected or a field is empty,
 * which only a settings change fixes.
 */
export async function pollConnection(api, now = Date.now()) {
  const m = connectionMonitor(api);
  const s = await m.current();
  if (s.state === "ok" && now - s.at >= RECHECK_OK_MS) return m.recheck(false);
  if (s.state === "unreachable" && !s.blocked && now - s.at >= RETRY_UNREACHABLE_MS) return m.recheck(false);
  return s;
}

/**
 * React hook (React injected by the host) with the shared connection state:
 * checked on first use, and again, debounced, whenever the Worker URL or the
 * write key changes; other settings (the gallery list the poller rewrites)
 * don't re-check.
 */
export function useConnection(React, api) {
  const { useState, useEffect } = React;
  const m = connectionMonitor(api);
  const [status, setStatus] = useState(() => m.status);
  useEffect(() => m.subscribe(setStatus), []);
  return status;
}

export function cloudShareLink(cfg, projectId, token) {
  if (!cfg.workerUrl) return "";
  return `${cfg.workerUrl}/g/${projectId}${token ? `?t=${token}` : ""}`;
}

/** The link as shown in a gallery card: without the scheme or the client's
 *  token, which only Copy and Open carry. */
export function displayLink(url) {
  return url.replace(/^https?:\/\//i, "").replace(/\?.*$/, "");
}

/** What a publish rejects with when a request never reached the Worker
 *  (offline, stopped, or blocked by the app); the browser only says
 *  "Failed to fetch". */
export class WorkerUnreachableError extends ShownError {
  constructor() { super("couldn't reach the Worker"); this.name = "WorkerUnreachableError"; }
}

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

// ── Gallery list (multiple live galleries) ────────────────────────────────────
// Each record: { projectId, kind, title, token, folder, count, createdAt,
//                appliedAt, lastInfo }. `token` is "" for public galleries.

const GKEY = "galleries";

// A gallery from before folder scoping was published from the whole
// catalogue, so it goes under the panel's label for that.
const LEGACY_FOLDER = "All Photos";

export function listGalleries(api) {
  const v = api.settings.get(GKEY, null);
  if (Array.isArray(v)) return v;
  // First run on the new shape: migrate the old single-gallery state once.
  const migrated = migrateLegacy(api);
  api.settings.set(GKEY, migrated);
  // A setting set to undefined is left out when the settings are saved.
  api.settings.set("lastPublished", undefined);
  api.settings.set("cloudProjects", undefined);
  return migrated;
}

function saveGalleries(api, galleries) { api.settings.set(GKEY, galleries); }

function addGallery(api, rec) {
  // Newest first; replace any existing record for the same project.
  const galleries = listGalleries(api).filter((g) => g.projectId !== rec.projectId);
  galleries.unshift(rec);
  saveGalleries(api, galleries);
}

/** Stop tracking a gallery locally (keeps it online). */
export function removeGallery(api, projectId) {
  saveGalleries(api, listGalleries(api).filter((g) => g.projectId !== projectId));
  // A setting set to undefined is left out when the settings are saved.
  api.settings.set(`project:${projectId}`, undefined);
}

/** Whether a client decision can be applied to this gallery: only with the
 *  photoId→catalogId map kept when it was published, which a gallery migrated
 *  from the single-gallery settings may not have. */
export function canApplyDecisions(api, g) {
  return !!api.settings.get(`project:${g.projectId}`, null);
}

/** DELETE a gallery on the Worker; rejects unless the Worker says it's gone. */
async function takeDown(cfg, projectId) {
  const res = await send(`${cfg.workerUrl}/g/${projectId}`, {
    method: "DELETE", headers: { Authorization: `Bearer ${cfg.writeKey}` },
  });
  if (res.status === 401) throw new ShownError("the Worker rejected the write key");
  if (!res.ok) throw new ShownError("the Worker returned {status}", { status: res.status });
}

/** Take a gallery offline (DELETE on the Worker), then stop tracking it. The
 *  card stays when the Worker didn't delete it, since it's the only way left
 *  to remove the gallery. */
export async function unpublishGallery(api, projectId) {
  const cfg = cloudConfig(api);
  if (!cfg.workerUrl || !cfg.writeKey) throw notConfigured(cfg);
  await takeDown(cfg, projectId);
  removeGallery(api, projectId);
}

// One-time migration from the pre-multi-gallery shape: a single `lastPublished`
// record plus a `cloudProjects` poll map. Client tokens were only kept for
// lastPublished, so other proofing galleries migrate view-only (no submit token).
// The photo count comes from the apply-back cache; without one it is unknown
// (null), not zero.
function migrateLegacy(api) {
  const out = [];
  const seen = new Set();
  const push = (rec) => {
    if (rec && rec.projectId && !seen.has(rec.projectId)) { seen.add(rec.projectId); out.push(rec); }
  };
  const last = api.settings.get("lastPublished", null);
  const projects = api.settings.get("cloudProjects", {}) || {};
  for (const id of Object.keys(projects)) {
    const cache = api.settings.get(`project:${id}`, null);
    const isLast = !!last && last.projectId === id;
    push({
      projectId: id,
      kind: (cache && cache.kind) || (isLast && last.kind) || (id.startsWith("pub") ? "public" : "proofing"),
      title: (cache && cache.title) || (isLast && last.title) || "Gallery",
      token: isLast ? (last.token || "") : "",
      folder: LEGACY_FOLDER,
      count: cachedCount(cache),
      createdAt: "",
      appliedAt: (projects[id] && projects[id].appliedAt) || "",
      lastInfo: null,
    });
  }
  if (last) {
    push({
      projectId: last.projectId, kind: last.kind || "proofing", title: last.title || "Gallery",
      token: last.token || "", folder: LEGACY_FOLDER, count: cachedCount(api.settings.get(`project:${last.projectId}`, null)),
      createdAt: "", appliedAt: "", lastInfo: null,
    });
  }
  return out;
}

function cachedCount(cache) {
  return cache && Array.isArray(cache.photos) ? cache.photos.length : null;
}

// ── Image preparation ─────────────────────────────────────────────────────────

/** Settings for a public render: the user's export resolution and quality,
 *  but always an sRGB JPEG without EXIF or GPS, since a public gallery is
 *  viewed in any browser by anyone. An "Original" (null) long edge is capped to
 *  the gallery's web size so full-sensor files aren't pushed. */
export function publicRenderSettings(defaults, webEdge) {
  return {
    ...defaults,
    format: "image/jpeg",
    longEdge: defaults.longEdge != null ? defaults.longEdge : webEdge,
    colorSpace: "srgb",
    includeMetadata: false,
    includeLocation: false,
  };
}

/** Settings for a rendered proofing gallery: the Image size and quality from
 *  Preferences ▸ Web Tools, as an sRGB JPEG without EXIF or GPS. */
export function proofingRenderSettings(defaults, webEdge, quality) {
  return {
    ...defaults,
    format: "image/jpeg",
    quality,
    longEdge: webEdge,
    colorSpace: "srgb",
    includeMetadata: false,
    includeLocation: false,
  };
}

function abortError() {
  return Object.assign(new Error("Publish cancelled."), { name: "AbortError" });
}

// A hidden window runs no animation frames, so the wait for one is capped.
const PAINT_WAIT_MS = 100;

/** Resolves once the browser has painted and handled the input waiting for
 *  it. Core's render holds the main thread until every photo is done, so
 *  without this turn the panel's Cancel is neither drawn nor clickable before
 *  the render ends. */
function afterPaint() {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, PAINT_WAIT_MS);
    const done = () => { clearTimeout(timer); resolve(); };
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => setTimeout(done, 0));
  });
}

/**
 * Build the upload-ready images for every source photo, as
 * [{ photo, photoId, web, thumb, width, height, fellBack }]. `web` is null
 * for a photo with neither a render nor a preview; `fellBack` marks a public
 * photo that went out at preview size because its render failed.
 *
 * Given `exportSettings`, each photo is rendered through the core export
 * pipeline (api.export.renderPhotos): a public gallery at the user's export
 * resolution/quality, a proofing one at the Image size when Preferences ▸ Web
 * Tools asks for rendered proofing images. Without them (and for photos that
 * fail to render) the fast catalogue preview is used.
 */
async function prepareImages(api, { source, webEdge, quality, exportSettings, getBlob, onProgress, signal }) {
  const items = source.map((p) => ({ photo: p, photoId: newPhotoId(), web: null, thumb: null, width: 0, height: 0, fellBack: false }));
  const total = source.length;

  const wantsRender = !!api.export && !!exportSettings;
  let renderedById = null;
  if (wantsRender) {
    if (onProgress) onProgress({ phase: "render", done: 0, total });
    await afterPaint();
    if (signal && signal.aborted) throw abortError();
    try {
      const rendered = await api.export.renderPhotos(source, exportSettings, (p) => {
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
      webBlob = r.blob; width = r.width; height = r.height;
    } else {
      // Preview path: downscale the catalogue preview to the configured web size.
      const src = await getBlob(p);
      if (src) { const web = await encodeJpeg(src, webEdge, quality); webBlob = web.blob; width = web.w; height = web.h; }
      it.fellBack = wantsRender && !!webBlob;
    }
    if (webBlob) {
      it.web = webBlob; it.width = width; it.height = height;
      const t = await encodeJpeg(webBlob, 512, quality); // gallery grid thumbnail
      it.thumb = t.blob;
    }
    if (signal && signal.aborted) throw abortError();
  }
  return items;
}

/**
 * Build + upload a gallery directly to the Worker. Photos with no image are
 * left out of it. `onProgress` gets {phase: "render" | "upload", done, total};
 * the render phase starts at done 0, before the first photo is finished.
 * Aborting `signal` stops the run before its next photo, takes down whatever
 * was already uploaded and rejects with an AbortError.
 * @returns { project, fallback, skipped }: the full project (with token), how
 *   many rendered photos went out at preview size, and how many were left out.
 */
export async function publishToCloud(api, {
  kind, title, client, photographer, source, webEdge, quality, exportSettings, folder,
  getBlob, onProgress, signal,
}) {
  const cfg = cloudConfig(api);
  if (!cfg.workerUrl || !cfg.writeKey) throw new ShownError("Set your Worker URL and key in Preferences ▸ Web Tools.");

  const projectId = newProjectId(kind);
  const token = kind === "proofing" ? newProjectToken() : "";

  const prepared = await prepareImages(api, { source, webEdge, quality, exportSettings, getBlob, onProgress, signal });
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
        photoId: it.photoId, catalogId: it.photo.id, filename: it.photo.filename,
        width: it.width, height: it.height,
        prePick: it.photo.flag === "pick" || it.photo.flag === "reject" ? it.photo.flag : "none",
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

  // 3) Upload the manifest.
  const project = makeProject({
    projectId, kind, title, photographer,
    client: kind === "proofing" ? client : undefined, token, photos: manifestPhotos,
  });
  const res = await send(`${cfg.workerUrl}/project/${projectId}`, {
    method: "PUT", headers: { Authorization: `Bearer ${cfg.writeKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ project }),
  });
  if (!res.ok) throw new ShownError("manifest upload failed ({status})", { status: res.status });

  // 4) Persist: the photoId→catalogId apply-back cache, and the gallery record
  // (which both the panel list and the decision poller read).
  api.settings.set(`project:${projectId}`, { projectId, kind, title, photos: project.photos.map((p) => ({ photoId: p.photoId, catalogId: p.catalogId })) });
  addGallery(api, {
    projectId, kind, title, token, folder: folder || "",
    count: manifestPhotos.length, createdAt: project.createdAt, appliedAt: "", lastInfo: null,
  });

  return {
    project,
    fallback: items.filter((it) => it.fellBack).length,
    skipped: prepared.length - items.length,
  };
}

/** A client decision's counts, as the gallery card and the status line show
 *  them, in the language of `t` (api.i18n.t). */
export function decisionSummary(c, t) {
  return t("{picks}, {rejects}, {unset}", {
    picks: t("{count} picks", { count: c.pick || 0 }),
    rejects: t("{count} rejects", { count: c.reject || 0 }),
    unset: t("{count} unset", { count: c.none || 0 }),
  });
}

/** The panel's line on a finished publish, naming any photos that went out at
 *  preview size or were left out, in the language of `t` (api.i18n.t). */
export function publishedStatus({ project, fallback, skipped }, t) {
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

async function applyDecision(api, projectId, decision) {
  const cached = api.settings.get(`project:${projectId}`, null);
  if (!cached) return null;
  const buckets = bucketDecision(cached, decision);
  const catalog = api.stores.useCatalogStore.getState();
  if (buckets.pick.length) await catalog.applyFlag(buckets.pick, "pick");
  if (buckets.reject.length) await catalog.applyFlag(buckets.reject, "reject");
  if (buckets.none.length) await catalog.applyFlag(buckets.none, "none");
  return { projectId, title: cached.title, client: decision.client && decision.client.name, note: decision.note, counts: { pick: buckets.pick.length, reject: buckets.reject.length, none: buckets.none.length }, unknown: buckets.unknown.length };
}

/** Ask the Worker for each proofing gallery's decision and apply any new one.
 *  Resolves to null, or, when a request couldn't reach the Worker, to the
 *  connection check that follows, which every view showing the connection
 *  gets too; the galleries not yet asked wait for the next poll. */
async function sweep(api, onApplied) {
  if (!cloudReady(api)) return null;
  const cfg = cloudConfig(api);
  const applied = new Map();
  let lost = null;
  for (const g of listGalleries(api)) {
    if (g.kind !== "proofing" || !canApplyDecisions(api, g)) continue;
    let decision;
    try { decision = await fetchDecision(cfg, g.projectId); } catch (e) {
      if (e instanceof WorkerUnreachableError) { lost = await connectionMonitor(api).recheck(false); break; }
      continue;
    }
    if (!decision || validateDecision(decision).length) continue;
    if (g.appliedAt && g.appliedAt >= decision.submittedAt) continue;
    let info;
    try { info = await applyDecision(api, g.projectId, decision); } catch (e) {
      console.warn(`[web-tools] couldn't apply the decision for ${g.projectId}; retrying on the next poll:`, e);
      continue;
    }
    if (!info) continue;
    applied.set(g.projectId, {
      appliedAt: decision.submittedAt,
      lastInfo: { client: info.client || "", counts: info.counts, note: info.note || "", at: decision.submittedAt },
    });
    if (onApplied) onApplied(info);
  }
  // Re-read: a publish or removal may have changed the list during the awaits.
  if (applied.size) saveGalleries(api, listGalleries(api).map((g) => (applied.has(g.projectId) ? { ...g, ...applied.get(g.projectId) } : g)));
  return lost;
}

/** Start polling the Worker for client decisions (Cloudflare backend). */
export function startCloudPoller(api, onApplied) {
  const tick = () => pollConnection(api)
    .then((s) => (s.ok ? sweep(api, onApplied) : null))
    .catch(() => {});
  const t = setInterval(tick, 30000);
  tick();
  return () => clearInterval(t);
}

export function checkCloudNow(api, onApplied) {
  return sweep(api, onApplied);
}
