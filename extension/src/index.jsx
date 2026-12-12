// Safelight Web Tools — in-app extension (Cloudflare-only).
//
// Publishes proofing or public galleries from the Library straight to your
// Cloudflare Worker, and polls the Worker for the client's picks/rejects,
// applying them to the catalogue. The app's CSP lets extensions reach
// https://*.workers.dev, so the extension talks to the Worker directly — no
// local helper, folder, or per-gallery setup.
//
// Galleries are folder-scoped and several can be live at once: publish one
// folder's picks, switch folders and keep editing, and each gallery's decisions
// sync back independently. The "Your galleries" list shows them grouped by folder.
//
// Set up once: deploy the Worker (see the README), then paste the Worker URL +
// write key in Preferences ▸ Web Tools.
//
// Built with esbuild (`npm run build`); JSX → h(...). React comes from api.react.

import {
  publishToCloud, publishedStatus, publicRenderSettings, proofingRenderSettings, startCloudPoller, checkCloudNow,
  cloudReady, cloudConfig, cloudShareLink, displayLink, useConnection, connColor, listGalleries,
  unpublishGallery, decisionSummary, recheckConnection, connectionEpoch, stopConnectionMonitor, WorkerUnreachableError,
  canApplyDecisions, dangerColour, warningColour, ShownError,
} from "./cloud.js";
import { readPrefs } from "./prefs.js";
import { loadWriteKey, watchWriteKey, forgetWriteKey } from "./write-key.js";
import { makeSetupWizard } from "./SetupWizard.jsx";

let api = null;
let React = null;
let store = null;
let stopCloud = null;
let stopKeyWatch = null;

function h(...args) { return React.createElement(...args); }

const cat = () => api.stores.useCatalogStore;
const uiStore = () => api.stores.useUIStore;

/** Best available in-catalog preview pixels for a photo, as a Blob. Used by the
 *  proofing path (and as a fallback when a full-res render isn't available). */
async function previewBlob(photo) {
  if (photo.thumbnailBlob) return photo.thumbnailBlob;
  if (photo.thumbnailUrl) {
    try { return await (await fetch(photo.thumbnailUrl)).blob(); } catch { return null; }
  }
  return null;
}

// ── Folder scoping ────────────────────────────────────────────────────────────
// Galleries are organized per folder: picks/all are scoped to the Library's
// active folder so each gallery covers one shoot. Mirrors core's inFolder()
// (visible-photos.ts) including the showSubfolderPhotos preference.

function activeFolder() { try { return uiStore().getState().activeFolder; } catch { return null; } }
/** The project's top folder by the name the Folders panel gives it. */
function projectName() {
  const s = api.stores.useProjectStore.getState();
  return s.name || (s.tree && s.tree.name) || "Project";
}
// The name a gallery's folder is kept under: the English "All Photos" for no
// folder, so galleries group the same whatever the language.
const ALL_PHOTOS = "All Photos";
function folderLabel(f) { return f == null ? ALL_PHOTOS : f === "" ? projectName() : f; }
/** A kept folder name as the panel shows it. */
function shownFolder(folder, t) { return !folder || folder === ALL_PHOTOS ? t("All Photos") : folder; }
function showSubfolders() { try { return !!api.stores.useSettings.getState().showSubfolderPhotos; } catch { return false; } }
function inActiveFolder(p, f) {
  if (f == null) return true; // "All Photos"
  if (p.folder === f) return true;
  if (!showSubfolders()) return false;
  return f === "" || (p.folder && p.folder.startsWith(f + "/"));
}

/** Which photos to publish, per the configured source and active folder. */
function sourcePhotos() {
  const c = cat().getState();
  const all = c.photos;
  const s = readPrefs(api);
  // An explicit selection is taken verbatim — folder scoping would be surprising.
  if (s.source === "selected") return all.filter((p) => c.selectedIds.has(p.id));
  const f = activeFolder();
  const base = s.source === "all" ? all.filter((p) => p.flag !== "reject") : all.filter((p) => p.flag === "pick");
  return base.filter((p) => inActiveFolder(p, f));
}

/** Render settings for a publish, or null to publish the catalogue previews:
 *  a public gallery renders at the Export settings, a proofing one at the
 *  Image size when Preferences ▸ Web Tools asks for rendered proofing images. */
function buildExportSettings(kind, s) {
  if (kind === "proofing" && s.proofingImages !== "render") return null;
  if (!api.export || typeof api.export.getDefaultSettings !== "function") return null;
  let def = null;
  try { def = api.export.getDefaultSettings(); } catch { return null; }
  if (!def) return null;
  return kind === "public" ? publicRenderSettings(def, s.webEdge) : proofingRenderSettings(def, s.webEdge, s.quality);
}

function ensureCloudPoller() {
  if (stopCloud) return;
  stopCloud = startCloudPoller(api, (info) => store.getState()._onApplied(info));
}

const errorMessage = (e) => (e instanceof ShownError ? api.i18n.t(e.text, e.values) : e && e.message ? e.message : String(e));

/** The status line on a client decision the poll applied. */
function appliedStatus(info) {
  const values = {
    client: info.client || api.i18n.t("client"),
    title: info.title,
    summary: decisionSummary(info.counts, api.i18n.t),
    count: info.unknown,
  };
  return info.unknown
    ? api.i18n.t("Applied {client}'s decision to \"{title}\": {summary}, {count} unmatched.", values)
    : api.i18n.t("Applied {client}'s decision to \"{title}\": {summary}.", values);
}

// ── Store ─────────────────────────────────────────────────────────────────────
// The New gallery form lives here, not in the panel's state, so it survives the
// panel being floated, docked or the module switched.
const EMPTY_FORM = { title: "", clientName: "", clientEmail: "" };

function makeStore() {
  return api.stores.create((set, get) => ({
    busy: false,
    cancelling: false, // Cancel was clicked; the photo being rendered still finishes
    progress: null, // {phase: "render" | "upload", done, total} while publishing
    controller: null,
    status: "",
    statusTone: "info", // "error" for a failure the connection may explain
    errorEpoch: 0, // the connection epoch a failed publish ran in
    lastApplied: null, // info from the poller (most recent applied decision)
    draft: { mode: "proofing", ...EMPTY_FORM },
    // Bumped when a publish clears the form, so its fields mount as new inputs.
    // A cleared input keeps the browser's own undo history, and Ctrl+Z with no
    // field focused would put the old entry back, doubled, into the form.
    formKey: 0,

    setDraft(patch) { set({ draft: { ...get().draft, ...patch } }); },
    setStatusMsg(status) { set({ status, statusTone: "info" }); },

    /** A failure the connection may explain, kept until a passing check from a
     *  later epoch than `epoch`. */
    failed(status, epoch) { set({ status, statusTone: "error", errorEpoch: epoch }); },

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
      if (!photos.length) { set({ status: api.i18n.t("No photos match the selected source."), statusTone: "info" }); return; }
      if (!cloudReady(api)) { set({ status: api.i18n.t("Add your Worker URL and key in Preferences ▸ Web Tools."), statusTone: "info" }); return; }

      const controller = new AbortController();
      set({ busy: true, cancelling: false, status: "", statusTone: "info", progress: null, controller });
      try {
        const s = readPrefs(api);
        const published = await publishToCloud(api, {
          kind, title: title || api.i18n.t("Untitled gallery"), client: { name: clientName, email: clientEmail },
          photographer: s.photographer, source: photos, webEdge: s.webEdge, quality: s.quality,
          exportSettings: buildExportSettings(kind, s), folder: folderLabel(activeFolder()),
          getBlob: previewBlob, signal: controller.signal,
          onProgress: (progress) => set({ progress }),
        });
        ensureCloudPoller();
        set({ status: publishedStatus(published, api.i18n.t), statusTone: "info", draft: { ...get().draft, ...EMPTY_FORM }, formKey: get().formKey + 1 });
      } catch (e) {
        if (e && e.name === "AbortError") set({ status: api.i18n.t("Publish cancelled."), statusTone: "info" });
        else {
          get().failed(api.i18n.t("Publish failed: {error}", { error: errorMessage(e) }), connectionEpoch(api));
          if (e instanceof WorkerUnreachableError) recheckConnection(api).catch(() => {});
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
      const ok = await api.ui.confirmDialog({
        title: api.i18n.t("Take this gallery off the web?"),
        message: g.kind === "proofing" && canApplyDecisions(api, g)
          ? api.i18n.t('"{title}" will be deleted from your Worker. Its link stops working, and a client decision not yet applied is lost. This can\'t be undone.', { title: g.title })
          : api.i18n.t('"{title}" will be deleted from your Worker. Its link stops working. This can\'t be undone.', { title: g.title }),
        confirmLabel: api.i18n.t("Remove"),
        variant: "danger",
      });
      if (!ok) return;
      try {
        await unpublishGallery(api, g.projectId);
        set({ status: api.i18n.t("Gallery removed."), statusTone: "info" });
      } catch (e) {
        get().failed(api.i18n.t('Couldn\'t remove "{title}": {error}.', { title: g.title, error: errorMessage(e) }), connectionEpoch(api));
        if (e instanceof WorkerUnreachableError) recheckConnection(api).catch(() => {});
      }
    },

    async checkNow() {
      const checkFailed = (conn) =>
        get().failed(api.i18n.t("Couldn't check for client decisions. {reason}.", { reason: api.i18n.t(conn.message, conn.values) }), conn.epoch);
      const conn = await recheckConnection(api, { asked: true });
      if (!conn.ok) { checkFailed(conn); return; }
      let applied = 0;
      const lost = await checkCloudNow(api, (info) => { applied++; get()._onApplied(info); });
      if (lost && !lost.ok) checkFailed(lost);
      else if (!applied) set({ status: api.i18n.t("No new client decisions yet."), statusTone: "info" });
    },

    _onApplied(info) {
      set({
        lastApplied: info,
        status: appliedStatus(info),
        statusTone: "info",
      });
    },
  }));
}

// ── UI ──────────────────────────────────────────────────────────────────────
// Groups are core Panels, as in Export; controls come from the kit (api.ui).
// Only the status dot, the share link and the status line are styled here.

// The dock sets no type size for a panel body. `text-[11px]` is core's class,
// so its CSS exists, and Accessibility ▸ Larger text raises it to 13px with the
// rest of the interface; an inline size would stay at 11px.
const TEXT_SM = "text-[11px]";


function busyLabel(progress, cancelling, tr) {
  if (cancelling) return tr("Cancelling…");
  if (!progress) return tr("Preparing…");
  const values = { n: Math.min(progress.done + 1, progress.total), total: progress.total };
  return progress.phase === "render" ? tr("Rendering {n} of {total}…", values) : tr("Uploading {n} of {total}…", values);
}

function setupTitle(state, tr) {
  if (state === "unconfigured") return tr("Deploy the gallery Worker once (see the Web Tools README), then paste its URL and key here.");
  if (state === "ok" || state === "checking") return tr("The Worker URL, write key and gallery defaults, in Preferences ▸ Web Tools");
  return tr("Check the Worker URL and write key in Preferences ▸ Web Tools");
}

/** `text`, a translated message left with its {placeholders} unfilled, with
 *  each placeholder replaced by the element `parts` gives for it. */
function withParts(text, parts) {
  return text.split(/\{(\w+)\}/).map((piece, i) => (i % 2 ? h(React.Fragment, { key: i }, parts[piece]) : piece));
}

function WebToolsPanel() {
  const { Button, TextInput, SegmentedControl, ProgressBar, Badge, Card, Stack, Row, ColourMark, tokens: t } = api.ui;
  const { Panel } = api.components;
  const { useState, useEffect } = React;
  const tr = api.i18n.useT();
  cat()((s) => s.selectedIds); // re-render when the selection changes
  cat()((s) => s.photos); // re-render when the catalogue changes
  const curFolder = uiStore()((s) => s.activeFolder); // re-render when the folder changes
  api.stores.useProjectStore((s) => s.name); // re-render when the project changes

  const busy = store((s) => s.busy);
  const cancelling = store((s) => s.cancelling);
  const progress = store((s) => s.progress);
  const status = store((s) => s.status);
  const statusTone = store((s) => s.statusTone);
  const lastApplied = store((s) => s.lastApplied);
  const draft = store((s) => s.draft);
  const formKey = store((s) => s.formKey);
  const st = store.getState();

  const [, setTick] = useState(0);
  useEffect(() => api.settings.onChange(() => setTick((n) => n + 1)), []);
  const conn = useConnection(React, api);
  useEffect(() => { if (conn.state !== "checking") st.connectionIs(conn.ok, conn.epoch); });
  const s = readPrefs(api);

  const cloudOk = cloudReady(api);
  const cfg = cloudConfig(api);
  const copy = (text) => { try { navigator.clipboard.writeText(text); st.setStatusMsg(tr("Link copied.")); } catch { /* no clipboard; the link is still under Open */ } };
  // Only open absolute http(s) links — a schemeless URL would resolve against the
  // app:// origin and open a new app window instead of the system browser.
  const openUrl = (u) => { try { if (/^https?:\/\//i.test(u)) window.open(u, "_blank", "noopener"); } catch { /* nothing to open */ } };
  const openSetup = () => { try { if (api.preferences && api.preferences.open) api.preferences.open("web-tools"); } catch { /* Preferences unavailable */ } };

  const mode = draft.mode;
  const count = sourcePhotos().length;
  const sourceLabel = s.source === "selected" ? tr("selected photos") : s.source === "all" ? tr("all (non-rejected)") : tr("your picks");
  const photos = (n) => tr("{count} photos", { count: n });

  // Galleries grouped by folder, newest first within each group (list is already
  // newest-first). Reads from settings; re-renders via the onChange tick above.
  const galleries = listGalleries(api);
  const groups = [];
  const byFolder = new Map();
  for (const g of galleries) {
    const key = shownFolder(g.folder, tr);
    if (!byFolder.has(key)) { byFolder.set(key, []); groups.push(key); }
    byFolder.get(key).push(g);
  }

  const linkStyle = { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 };
  const secondary = { color: t.textSecondary };

  const renderGallery = (g) => {
    const url = cloudShareLink(cfg, g.projectId, g.token);
    const decided = g.lastInfo && {
      client: g.lastInfo.client || tr("Client"),
      summary: decisionSummary(g.lastInfo.counts, tr),
      note: g.lastInfo.note,
    };
    const decision = decided
      ? decided.note ? tr("{client}: {summary} — “{note}”", decided) : tr("{client}: {summary}", decided)
      : canApplyDecisions(api, g) ? tr("Awaiting client decision…") : tr("Client decisions can't be applied to this older gallery");
    return h(Card, { key: g.projectId },
      h(Stack, { gap: 6 },
        h(Row, { gap: 6 },
          h("span", { style: { flex: 1, fontWeight: 600, wordBreak: "break-word" } }, g.title),
          h(Badge, null, g.kind === "public" ? tr("Public") : tr("Proofing"))),
        g.count > 0 ? h("div", { style: secondary }, photos(g.count)) : null,
        url
          ? h(React.Fragment, null,
              h("div", { style: linkStyle }, displayLink(url)),
              h(Row, { gap: 6, wrap: true },
                h(Button, { variant: "primary", size: "sm", onClick: () => openUrl(url) }, tr("Open")),
                h(Button, { size: "sm", onClick: () => copy(url), title: g.token ? tr("Copy the client's link, with their access token") : tr("Copy the gallery's link") }, tr("Copy")),
                h("span", { style: { marginLeft: "auto" } },
                  h(Button, {
                    variant: "ghost", size: "sm", onClick: () => st.unpublish(g),
                    title: tr("Delete this gallery from the web: its link stops working"),
                  }, tr("Remove")))))
          : h("div", { style: { color: warningColour(t) } }, tr("Add your Worker URL + key to get the link.")),
        g.kind === "proofing" ? h("div", { style: secondary }, decision) : null));
  };

  return (
    <div className={TEXT_SM} style={{ color: t.textPrimary }}>
      <Panel id="Status" title={tr("Status")}>
        <Row gap={6}>
          <ColourMark colour={connColor(conn.state, t)} filled={conn.state === "ok"} />
          <span style={{ flex: 1, ...secondary }}>{conn.ok ? tr("Ready to publish") : tr(conn.message, conn.values)}</span>
          <Button variant="ghost" size="sm" onClick={openSetup} title={setupTitle(conn.state, tr)}>{tr("Set up")}</Button>
        </Row>
      </Panel>

      <Panel id="New gallery" title={tr("New gallery")}>
        <Stack gap={8}>
          <SegmentedControl
            value={mode}
            onChange={(v) => st.setDraft({ mode: v })}
            options={[
              { value: "proofing", label: tr("Proofing"), title: tr("Client picks/rejects come back to you") },
              { value: "public", label: tr("Public"), title: tr("A public portfolio gallery (no client review), rendered at your export resolution and quality (Preferences ▸ Export)") },
            ]}
          />
          <TextInput key={`title-${formKey}`} placeholder={tr("Gallery title")} value={draft.title} onChange={(v) => st.setDraft({ title: v })} />
          {mode === "proofing" && (
            <React.Fragment>
              <TextInput key={`client-${formKey}`} placeholder={tr("Client name")} value={draft.clientName} onChange={(v) => st.setDraft({ clientName: v })} />
              <TextInput key={`email-${formKey}`} placeholder={tr("Client email (optional)")} value={draft.clientEmail} onChange={(v) => st.setDraft({ clientEmail: v })} />
            </React.Fragment>
          )}
          <div style={secondary}>
            {withParts(s.source === "selected" ? tr("Source: {source} — {photos}") : tr("Source: {source} in {folder} — {photos}"), {
              source: <b>{sourceLabel}</b>,
              folder: <b>{shownFolder(folderLabel(curFolder), tr)}</b>,
              photos: photos(count),
            })}
          </div>
          <Button variant="primary" full disabled={busy || !conn.ok || !count} onClick={() => st.publish()}>
            {busy
              ? busyLabel(progress, cancelling, tr)
              : mode === "public" ? tr("Publish portfolio · {photos}", { photos: photos(count) }) : tr("Publish proofing · {photos}", { photos: photos(count) })}
          </Button>
          {busy && (
            <Row gap={6}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <ProgressBar
                  label={busyLabel(progress, cancelling, tr)}
                  indeterminate={cancelling || !progress || progress.done === 0}
                  value={progress && progress.total ? progress.done / progress.total : 0}
                />
              </div>
              <Button size="sm" disabled={cancelling} onClick={() => st.cancel()} title={tr("Stop the publish once the photo in hand is done; anything already uploaded is taken down")}>{tr("Cancel")}</Button>
            </Row>
          )}
        </Stack>
      </Panel>

      {galleries.length > 0 && (
        <Panel id="Your galleries" title={tr("Your galleries")}>
          <Stack gap={8}>
            {groups.map((folder) => (
              <React.Fragment key={folder}>
                <div style={{ color: t.textMuted, marginTop: "2px" }}>{folder}</div>
                {byFolder.get(folder).map(renderGallery)}
              </React.Fragment>
            ))}
          </Stack>
        </Panel>
      )}

      <Panel id="Client decisions" title={tr("Client decisions")}>
        <Stack gap={8}>
          <Row gap={6}>
            <Button size="sm" disabled={!cloudOk} onClick={() => st.checkNow()} title={tr("Every gallery is also checked for client replies automatically")}>{tr("Check now")}</Button>
          </Row>
          {lastApplied && (
            <div style={secondary}>
              {tr("Last: {client} → “{title}”", { client: lastApplied.client || tr("client"), title: lastApplied.title })}
              {lastApplied.note ? <div style={{ fontStyle: "italic", marginTop: "3px" }}>“{lastApplied.note}”</div> : null}
            </div>
          )}
        </Stack>
      </Panel>

      <p
        role="status"
        aria-live="polite"
        style={status
          ? { margin: 0, padding: "12px", lineHeight: 1.4, color: statusTone === "error" ? dangerColour(t) : t.textSecondary }
          : { margin: 0 }}
      >
        {status}
      </p>
    </div>
  );
}

// Wrap a component so a render error shows inline instead of breaking the host UI.
function withBoundary(Comp, label) {
  return class extends React.Component {
    constructor(p) { super(p); this.state = { err: null }; }
    static getDerivedStateFromError(err) { return { err }; }
    render() {
      if (!this.state.err) return React.createElement(Comp, this.props);
      const t = api.ui.tokens;
      return React.createElement("div", { className: TEXT_SM, style: { padding: "12px", color: t.textPrimary } },
        React.createElement("div", { style: { color: dangerColour(t), marginBottom: "6px" } },
          label === "panel" ? api.i18n.t("Web Tools panel error — please report this:") : api.i18n.t("Web Tools settings error — please report this:")),
        React.createElement("pre", { style: { whiteSpace: "pre-wrap", color: t.textSecondary } },
          String((this.state.err && this.state.err.message) || this.state.err)));
    }
  };
}

// ── Activation ────────────────────────────────────────────────────────────────
export function activate(_api) {
  api = _api;
  React = api.react;
  store = makeStore();

  api.registerPanel({
    id: "web-tools.panel",
    title: "Web Tools",
    component: withBoundary(WebToolsPanel, "panel"),
    defaultDock: { module: "library", direction: "right", order: 3, width: 300, height: 380 },
  });

  // Setup wizard (Worker URL + key + gallery defaults) as the Preferences UI.
  // `fields: []` is required even with a custom component — the host indexes
  // c.fields unconditionally for settings search (PreferencesDialog).
  api.registerSettings({
    title: "Web Tools",
    fields: [],
    keywords: ["gallery", "proofing", "publish", "client", "cloudflare", "worker"],
    component: withBoundary(makeSetupWizard({ React, store, api }), "settings"),
  });

  stopKeyWatch = watchWriteKey(api);
  const activeApi = api;
  loadWriteKey(api)
    .catch(() => {})
    .then(() => { if (api === activeApi) ensureCloudPoller(); });
}

export function deactivate() {
  if (stopCloud) { stopCloud(); stopCloud = null; }
  if (stopKeyWatch) { stopKeyWatch(); stopKeyWatch = null; }
  stopConnectionMonitor();
  if (store) store.getState().cancel();
  forgetWriteKey();
  api = null; React = null; store = null;
}
