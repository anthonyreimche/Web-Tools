// The panel and the Preferences page over a stand-in host: the src is bundled
// with esbuild (as `npm run build` does) and rendered through a minimal React
// whose kit components are named markers, so a test can see which kit control
// carries what. Run with `npm test` in extension/.

import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { fakeI18n, locale } from "./fake-i18n.js";
import { sourceKeys } from "./locale-keys.js";

const entry = fileURLToPath(new URL("../src/index.jsx", import.meta.url));

async function loadExtension() {
  const out = await build({
    entryPoints: [entry], bundle: true, write: false, format: "esm",
    jsxFactory: "h", jsxFragment: "React.Fragment", external: ["react", "react-dom"], logLevel: "silent",
  });
  const code = out.outputFiles[0].text;
  return import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}#${Math.random()}`);
}

const EL = Symbol("element");
const Fragment = Symbol("fragment");

function fakeReact() {
  let hooks = [];
  let cursor = 0;
  let effects = [];
  return {
    Fragment,
    Component: class { constructor(props) { this.props = props; } },
    createElement: (type, props, ...children) => ({ [EL]: true, type, props: { ...(props || {}), children: children.flat() } }),
    useState(init) {
      const i = cursor++;
      if (!(i in hooks)) hooks[i] = typeof init === "function" ? init() : init;
      return [hooks[i], (v) => { hooks[i] = typeof v === "function" ? v(hooks[i]) : v; }];
    },
    useEffect(fn) { effects.push(fn); },
    beginRender() { cursor = 0; effects = []; },
    runEffects() { for (const fn of effects) fn(); effects = []; },
    /** A fresh mount: every hook starts again from its initial value. */
    remount() { hooks = []; },
  };
}

const isEl = (v) => v != null && typeof v === "object" && v[EL];

function render(React, el) {
  if (el == null || el === false || el === true) return [];
  if (Array.isArray(el)) return el.flatMap((c) => render(React, c));
  if (!isEl(el)) return [String(el)];
  const { type, props } = el;
  if (type === Fragment) return render(React, props.children);
  if (typeof type === "function" && type.kitName) {
    const slots = {};
    for (const [k, v] of Object.entries(props)) if (k !== "children" && isEl(v)) slots[k] = render(React, v);
    return [{ type: type.kitName, props, slots, children: render(React, props.children) }];
  }
  if (typeof type === "function" && type.prototype && typeof type.prototype.render === "function") {
    const inst = new type(props);
    inst.state = inst.state || {};
    return render(React, inst.render());
  }
  if (typeof type === "function") return render(React, type(props));
  return [{ type, props, slots: {}, children: render(React, props.children) }];
}

function walk(nodes, visit) {
  for (const n of nodes) {
    if (typeof n === "string") continue;
    visit(n);
    for (const s of Object.values(n.slots)) walk(s, visit);
    walk(n.children, visit);
  }
}
const find = (nodes, pred) => { const hits = []; walk(nodes, (n) => { if (pred(n)) hits.push(n); }); return hits; };
function text(nodes) {
  let out = "";
  for (const n of nodes) {
    if (typeof n === "string") out += n;
    else out += Object.values(n.slots).map(text).join("") + text(n.children);
  }
  return out;
}
const button = (tree, label) => find(tree, (n) => n.type === "Button" && text(n.children).startsWith(label))[0];
const styled = (nodes) => find(nodes, (n) => n.props.style && typeof n.props.style === "object");

function makeStore(init) {
  let state = init;
  const hook = (sel) => sel(state);
  hook.getState = () => state;
  hook.setState = (p) => { state = { ...state, ...p }; };
  return hook;
}

function fakeSecrets() {
  const kept = new Map();
  return {
    kept,
    available: async () => true,
    get: async (k) => (kept.has(k) ? kept.get(k) : null),
    set: async (k, v) => void kept.set(k, v),
    delete: async (k) => void kept.delete(k),
  };
}

/** What every stand-in host's api.i18n was asked for, over the whole file. */
const everAsked = [];

function fakeApi(settings = {}, { photos = [], selectedIds = new Set(), activeFolder = null, renderPhotos, confirmAnswer = true, olderCore = false, language, messages } = {}) {
  const React = fakeReact();
  const kitNames = ["Button", "TextInput", "SegmentedControl", "ProgressBar", "Badge", "Field", "Select",
    "NumberInput", "Section", "Card", "Stack", "Row", "ColourMark"];
  const ui = {
    tokens: {
      textPrimary: "var(--color-text-primary)", textSecondary: "var(--color-text-secondary)", textMuted: "var(--color-text-muted)",
      accent: "var(--color-accent)", labelRed: "var(--color-label-red)", labelYellow: "var(--color-label-yellow)",
      labelGreen: "var(--color-label-green)",
      ...(olderCore ? {} : { danger: "var(--color-danger)", warning: "var(--color-warning)" }),
    },
  };
  for (const name of kitNames) { const f = () => null; f.kitName = name; ui[name] = f; }
  const confirms = [];
  ui.confirmDialog = async (o) => { confirms.push(o); return confirmAnswer; };
  const Panel = () => null;
  Panel.kitName = "Panel";
  const values = new Map(Object.entries(settings));
  const listeners = new Set();
  const registered = {};
  const { i18n, asked } = fakeI18n({ language, messages });
  everAsked.push(asked);
  const api = {
    react: React,
    i18n,
    ui,
    components: { Panel },
    secrets: fakeSecrets(),
    settings: {
      get: (k, f) => (values.get(k) !== undefined ? values.get(k) : f),
      set: (k, v) => { values.set(k, v); for (const fn of [...listeners]) fn(k, v); },
      onChange: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    },
    stores: {
      useCatalogStore: makeStore({ photos, selectedIds, applyFlag: async () => {} }),
      useUIStore: makeStore({ activeFolder }),
      useSettings: makeStore({}),
      useProjectStore: makeStore({ name: "photos-cur", tree: { name: "photos-cur" } }),
      create: (init) => {
        let hook;
        const set = (p) => hook.setState(p);
        hook = makeStore(init(set, () => hook.getState()));
        return hook;
      },
    },
    export: renderPhotos ? { getDefaultSettings: () => ({ format: "image/jpeg", quality: 0.9, longEdge: null }), renderPhotos } : undefined,
    registerPanel: (p) => { registered.panel = p.component; },
    registerSettings: (s) => { registered.settings = s.component; },
  };
  return { api, React, registered, values, confirms, asked };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

/** Renders, lets the async work it started land, then renders again. */
async function settle(React, Comp) {
  React.beginRender();
  render(React, React.createElement(Comp, {}));
  React.runEffects();
  for (let i = 0; i < 5; i++) await tick();
  React.beginRender();
  const tree = render(React, React.createElement(Comp, {}));
  React.runEffects();
  return tree;
}

const WORKER = "https://swt.example.workers.dev";
const ready = { cloudWorkerUrl: WORKER, cloudWriteKey: "k" };

function worker({ auth = true, upload = 200, decisions = {} } = {}) {
  const requests = [];
  globalThis.fetch = async (url, init = {}) => {
    const path = new URL(url).pathname;
    requests.push(`${init.method || "GET"} ${path}`);
    if (path === "/health") return new Response(JSON.stringify({ ok: true, auth }));
    if (path.startsWith("/decision/")) {
      const d = decisions[path.slice("/decision/".length)];
      return d ? new Response(JSON.stringify(d)) : new Response(null, { status: 204 });
    }
    if (path.startsWith("/img/")) return new Response("{}", { status: upload });
    return new Response("{}");
  };
  return requests;
}

async function withExtension(settings, fn, opts = {}) {
  const mod = await loadExtension();
  const host = fakeApi(settings, opts);
  if (!opts.keepFetch) worker();
  mod.activate(host.api);
  for (let i = 0; i < 5; i++) await tick();
  try { await fn(host); } finally { mod.deactivate(); }
}

/** Types `key` into Preferences' write-key field and lets the debounced
 *  connection check land, then renders the panel. */
async function typeKey(React, registered, key) {
  React.remount();
  const prefs = await settle(React, registered.settings);
  find(prefs, (n) => n.type === "TextInput" && n.props.type === "password")[0].props.onChange(key);
  await new Promise((r) => setTimeout(r, 450));
  React.remount();
  await settle(React, registered.panel);
  return settle(React, registered.panel);
}

const photo = (id, extra = {}) => ({ id, filename: `${id}.RAF`, flag: "pick", folder: "", thumbnailBlob: new Blob(["preview"]), ...extra });

globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
globalThis.createImageBitmap = async () => ({ width: 640, height: 427, close() {} });
globalThis.OffscreenCanvas = class {
  getContext() { return { drawImage() {} }; }
  async convertToBlob() { return new Blob(["jpeg"], { type: "image/jpeg" }); }
};

test("connection dot colours are the kit's tokens, the semantic ones where core has them", async () => {
  const { connColor } = await import("../src/cloud.js");
  const kit = fakeApi().api.ui.tokens;
  assert.equal(connColor("ok", kit), "var(--color-label-green)");
  assert.equal(connColor("checking", kit), "var(--color-warning)");
  assert.equal(connColor("unconfigured", kit), "var(--color-text-secondary)");
  for (const bad of ["bad-key", "unreachable", "bad-worker"]) assert.equal(connColor(bad, kit), "var(--color-danger)");

  const older = fakeApi({}, { olderCore: true }).api.ui.tokens;
  assert.equal(connColor("checking", older), "var(--color-label-yellow)");
  assert.equal(connColor("bad-key", older), "var(--color-label-red)");
});

test("the connection is marked with the kit's ColourMark, a ring filled once it is ready (#369)", async () => {
  await withExtension(ready, async ({ React, registered }) => {
    const panel = await settle(React, registered.panel);
    const [mark] = find(panel, (n) => n.type === "ColourMark");
    assert.equal(mark.props.colour, "var(--color-label-green)");
    assert.equal(mark.props.filled, true);
    React.remount();
    const prefs = await settle(React, registered.settings);
    assert.equal(find(prefs, (n) => n.type === "ColourMark").length, 1);
  });
  await withExtension({}, async ({ React, registered }) => {
    const [mark] = find(await settle(React, registered.panel), (n) => n.type === "ColourMark");
    assert.equal(mark.props.colour, "var(--color-text-secondary)");
    assert.equal(mark.props.filled, false);
  });
});

test("an error in the status line takes the danger token, and the label red on a core without it", async () => {
  for (const [olderCore, red] of [[false, "var(--color-danger)"], [true, "var(--color-label-red)"]]) {
    await withExtension(ready, async ({ React, registered }) => {
      worker({ upload: 401 });
      let tree = await settle(React, registered.panel);
      await button(tree, "Publish").props.onClick();
      tree = await settle(React, registered.panel);
      const line = find(tree, (n) => n.props.role === "status")[0];
      assert.match(text([line]), /Publish failed/);
      assert.equal(line.props.style.color, red);
    }, { photos: [photo("a")], olderCore });
  }
});

test("a menu path in the panel's messages is written with ▸, as core writes it", async () => {
  await withExtension({}, async ({ React, registered }) => {
    let tree = await settle(React, registered.panel);
    await button(tree, "Publish").props.onClick();
    tree = await settle(React, registered.panel);
    const said = text([find(tree, (n) => n.props.role === "status")[0]]);
    assert.match(said, /Preferences ▸ Web Tools/);
    assert.doesNotMatch(said, /→/);
  }, { photos: [photo("a")] });
});

test("after a publish the form's fields are fresh inputs, so the browser's undo can't put the old entry back", async () => {
  await withExtension(ready, async ({ React, registered }) => {
    const keys = (tree) => find(tree, (n) => n.type === "TextInput").map((n) => n.props.key);
    let tree = await settle(React, registered.panel);
    const before = keys(tree);
    assert.equal(before.length, 3);
    assert.ok(before.every((k) => k != null));
    find(tree, (n) => n.type === "TextInput")[0].props.onChange("Smith Proofs");
    tree = await settle(React, registered.panel);
    assert.deepEqual(keys(tree), before, "typing keeps the same inputs");

    await button(tree, "Publish").props.onClick();
    tree = await settle(React, registered.panel);
    assert.match(text(tree), /Published "Smith Proofs"/);
    const after = keys(tree);
    assert.equal(after.length, 3);
    assert.ok(after.every((k, i) => k != null && k !== before[i]), `${before} → ${after}`);
    assert.equal(new Set(after).size, 3);
  }, { photos: [photo("a")] });
});

test("the panel's and Preferences' own text takes core's small size, which Larger text raises", async () => {
  await withExtension(ready, async ({ React, registered }) => {
    for (const Comp of [registered.panel, registered.settings]) {
      React.remount();
      const tree = await settle(React, Comp);
      assert.match(tree[0].props.className || "", /(^|\s)text-\[11px\](\s|$)/);
      const sized = styled(tree).filter((n) => "fontSize" in n.props.style || "fontFamily" in n.props.style);
      assert.deepEqual(sized.map((n) => n.props.style), []);
    }
  });
});

test("an unconfigured panel explains setup in the Set up tooltip, pointing at the README", async () => {
  await withExtension({}, async ({ React, registered }) => {
    const tree = await settle(React, registered.panel);
    const setUp = find(tree, (n) => n.type === "Button" && text(n.children) === "Set up");
    assert.equal(setUp.length, 1);
    assert.match(setUp[0].props.title, /README/);
    assert.doesNotMatch(setUp[0].props.title, /npm run/);
    assert.doesNotMatch(text(tree), /Deploy the Worker once/);
  });
});

test("the public-render and auto-check notes are tooltips, not captions", async () => {
  await withExtension({}, async ({ React, registered }) => {
    const tree = await settle(React, registered.panel);
    const seg = find(tree, (n) => n.type === "SegmentedControl")[0];
    const pub = seg.props.options.find((o) => o.value === "public");
    assert.match(pub.title, /export resolution and quality/);
    const check = button(tree, "Check now");
    assert.match(check.props.title, /checked for client replies automatically/);
    assert.doesNotMatch(text(tree), /Auto-checks every gallery/);
  });
});

test("panel groups are core Panels, as Export's, and each gallery is a kit Card", async () => {
  const galleries = [{ projectId: "p1", kind: "proofing", title: "Coast", token: "t", folder: "2026/coast", count: 3 }];
  await withExtension({ ...ready, galleries }, async ({ React, registered }) => {
    const tree = await settle(React, registered.panel);
    assert.deepEqual(find(tree, (n) => n.type === "Panel").map((n) => n.props.title),
      ["Status", "New gallery", "Your galleries", "Client decisions"]);
    assert.equal(find(tree, (n) => n.type === "Section").length, 0);
    const seg = find(tree, (n) => n.type === "SegmentedControl")[0];
    assert.equal(seg.props.size, undefined, "the Proofing/Public control is the full-size one Export uses");
    const cards = find(tree, (n) => n.type === "Card");
    assert.equal(cards.length, 1);
    assert.match(text(cards), /Coast/);
    const colours = styled(tree).flatMap((n) => Object.values(n.props.style).map(String));
    assert.ok(colours.every((v) => !/#[0-9a-f]{3,8}\b/i.test(v)), "no hex colour in panel styles");
  });
});

test("no empty status band is left at the bottom of the panel", async () => {
  await withExtension(ready, async ({ React, registered }) => {
    const tree = await settle(React, registered.panel);
    const [line] = find(tree, (n) => n.props.role === "status");
    assert.equal(text([line]), "");
    assert.deepEqual(line.props.style, { margin: 0 });
    assert.equal(find(tree, (n) => n.props.style && n.props.style.minHeight).length, 0);
  });
});

test("a rejected key is said once and Publish stays off until it is fixed", async () => {
  worker({ auth: false });
  await withExtension(ready, async ({ React, registered }) => {
    const tree = await settle(React, registered.panel);
    assert.equal(text(tree).split("Write key rejected").length - 1, 1, text(tree));
    assert.doesNotMatch(text(tree), /check the URL/);
    assert.equal(button(tree, "Publish").props.disabled, true);
    assert.match(button(tree, "Set up").props.title, /URL and write key/);
  }, { photos: [photo("a")], keepFetch: true });
});

test("a publish failure is cleared once a fixed key connects, and kept over a remount", async () => {
  await withExtension(ready, async ({ React, registered }) => {
    worker({ upload: 401 });
    let tree = await settle(React, registered.panel);
    await button(tree, "Publish").props.onClick();
    tree = await settle(React, registered.panel);
    assert.match(text(tree), /Publish failed: image upload failed \(401\)/);

    React.remount();
    tree = await settle(React, registered.panel);
    assert.match(text(tree), /Publish failed/);

    const typeKey = async (key) => {
      React.remount();
      const prefs = await settle(React, registered.settings);
      find(prefs, (n) => n.type === "TextInput" && n.props.type === "password")[0].props.onChange(key);
      await new Promise((r) => setTimeout(r, 450));
      React.remount();
      await settle(React, registered.panel);
      return settle(React, registered.panel);
    };

    worker({ auth: false });
    tree = await typeKey("wrong");
    assert.match(text(tree), /Write key rejected/);

    worker();
    tree = await typeKey("fixed");
    assert.match(text(tree), /Ready to publish/);
    assert.doesNotMatch(text(tree), /Publish failed/);
  }, { photos: [photo("a")] });
});

test("Remove asks before taking a gallery off the web", async () => {
  const galleries = [{ projectId: "prf-1", kind: "proofing", title: "Coast", token: "t", folder: "", count: 3 }];
  for (const answer of [false, true]) {
    const requests = worker();
    await withExtension({ ...ready, galleries }, async ({ api, React, registered, confirms }) => {
      const tree = await settle(React, registered.panel);
      const remove = button(tree, "Remove");
      assert.match(remove.props.title, /web/);
      await remove.props.onClick();
      assert.equal(confirms.length, 1);
      assert.equal(confirms[0].variant, "danger");
      assert.match(confirms[0].message, /Coast/);
      assert.equal(requests.includes("DELETE /g/prf-1"), answer);
      assert.equal(api.settings.get("galleries", []).length, answer ? 0 : 1);
    }, { confirmAnswer: answer, keepFetch: true });
  }
});

test("the New gallery form clears after a publish and survives a remount", async () => {
  await withExtension(ready, async ({ React, registered }) => {
    let tree = await settle(React, registered.panel);
    const [title, client] = find(tree, (n) => n.type === "TextInput");
    title.props.onChange("Smith wedding");
    client.props.onChange("Jane Client");

    React.remount();
    tree = await settle(React, registered.panel);
    assert.deepEqual(find(tree, (n) => n.type === "TextInput").slice(0, 2).map((n) => n.props.value), ["Smith wedding", "Jane Client"]);

    await button(tree, "Publish").props.onClick();
    tree = await settle(React, registered.panel);
    assert.match(text(tree), /Published "Smith wedding"/);
    assert.deepEqual(find(tree, (n) => n.type === "TextInput").map((n) => n.props.value), ["", "", ""]);
  }, { photos: [photo("a")] });
});

test("the project's top folder takes its name, as in the Folders panel", async () => {
  await withExtension(ready, async ({ React, registered }) => {
    const tree = await settle(React, registered.panel);
    assert.match(text(tree), /in photos-cur/);
    assert.doesNotMatch(text(tree), /Project root/);
  }, { activeFolder: "", photos: [photo("a")] });
});

test("the selected-photos source line gives the count once", async () => {
  await withExtension({ ...ready, source: "selected" }, async ({ React, registered }) => {
    const tree = await settle(React, registered.panel);
    assert.match(text(tree), /Source: selected photos — 2 photos/);
    assert.doesNotMatch(text(tree), /selected\)/);
  }, { photos: [photo("a"), photo("b")], selectedIds: new Set(["a", "b"]) });
});

test("a gallery card counts a decision as the status line does", async () => {
  const lastInfo = { client: "Jane Client", counts: { pick: 1, reject: 0, none: 1 }, note: "" };
  const galleries = [{ projectId: "prf-1", kind: "proofing", title: "Coast", token: "t", folder: "", count: 2, lastInfo }];
  await withExtension({ ...ready, galleries }, async ({ React, registered }) => {
    const tree = await settle(React, registered.panel);
    assert.match(text(find(tree, (n) => n.type === "Card")), /Jane Client: 1 pick, 0 rejects, 1 unset/);
  });
});

test("a migrated gallery that can't take decisions back says so, with no made-up count", async () => {
  const galleries = [
    { projectId: "prf-legacy-0001", kind: "proofing", title: "Legacy Shoot", token: "", folder: "All Photos", count: 0, appliedAt: "", lastInfo: null },
    { projectId: "prf-2", kind: "proofing", title: "Coast", token: "t", folder: "", count: 3, appliedAt: "", lastInfo: null },
  ];
  const cache = { projectId: "prf-2", kind: "proofing", title: "Coast", photos: [{ photoId: "p-1", catalogId: "a" }] };
  await withExtension({ ...ready, galleries, "project:prf-2": cache }, async ({ React, registered }) => {
    const tree = await settle(React, registered.panel);
    const [legacy, current] = find(tree, (n) => n.type === "Card");
    assert.doesNotMatch(text([legacy]), /0 photos/);
    assert.doesNotMatch(text([legacy]), /Awaiting client decision/);
    assert.match(text([legacy]), /can't be applied/);
    assert.match(text([current]), /3 photos/);
    assert.match(text([current]), /Awaiting client decision/);
  });
});

test("a card shows its link on one line without the client's token; Copy still carries it", async () => {
  const galleries = [{ projectId: "prf-1", kind: "proofing", title: "Coast", token: "tok123", folder: "", count: 2 }];
  await withExtension({ ...ready, galleries }, async ({ React, registered }) => {
    const copied = [];
    Object.defineProperty(globalThis, "navigator", { value: { clipboard: { writeText: (t) => copied.push(t) } }, configurable: true });
    const tree = await settle(React, registered.panel);
    const card = find(tree, (n) => n.type === "Card");
    assert.doesNotMatch(text(card), /tok123/);
    assert.ok(!find(card, (n) => typeof n.props.title === "string").some((n) => n.props.title.includes("tok123")));
    const link = find(card, (n) => n.props.style && n.props.style.textOverflow === "ellipsis");
    assert.equal(link.length, 1);
    assert.equal(link[0].props.style.whiteSpace, "nowrap");
    button(tree, "Copy").props.onClick();
    assert.deepEqual(copied, [`${WORKER}/g/prf-1?t=tok123`]);
  });
});

test("a public publish shows progress from the start of the render and can be cancelled", async () => {
  let started = false;
  const renderPhotos = (_ps, _s, _p, options) => new Promise((_resolve, reject) => {
    started = true;
    options.signal.addEventListener("abort", () => reject(Object.assign(new Error("stopped"), { name: "AbortError" })));
  });
  await withExtension(ready, async ({ React, registered }) => {
    let tree = await settle(React, registered.panel);
    find(tree, (n) => n.type === "SegmentedControl")[0].props.onChange("public");
    tree = await settle(React, registered.panel);
    const run = button(tree, "Publish").props.onClick();
    tree = await settle(React, registered.panel);
    assert.ok(started);
    assert.equal(find(tree, (n) => n.type === "ProgressBar").length, 1);
    assert.match(text(tree), /Rendering 1 of 2/);
    button(tree, "Cancel").props.onClick();
    await run;
    tree = await settle(React, registered.panel);
    assert.match(text(tree), /Publish cancelled/);
    assert.equal(find(tree, (n) => n.type === "ProgressBar").length, 0);
  }, { photos: [photo("a"), photo("b")], renderPhotos });
});

test("Proofing images rendered at Image size are rendered at that size", async () => {
  const asked = [];
  const renderPhotos = async (ps, s) => { asked.push([s.longEdge, s.quality]); return ps.map((p) => ({ photo: p, blob: new Blob(["x"]), width: 2048, height: 1365 })); };
  await withExtension({ ...ready, proofingImages: "render", webEdge: 2048, quality: 0.8 }, async ({ React, registered }) => {
    const tree = await settle(React, registered.panel);
    await button(tree, "Publish").props.onClick();
    assert.deepEqual(asked, [[2048, 0.8]]);
  }, { photos: [photo("a")], renderPhotos });
});

test("Preferences has no help paragraph, and the write key is a masked kit TextInput kept in the keychain", async () => {
  await withExtension({}, async ({ api, React, registered, values }) => {
    const tree = await settle(React, registered.settings);
    assert.equal(find(tree, (n) => n.type === "input").length, 0);
    assert.ok(find(tree, (n) => n.type === "Field").every((n) => n.props.hint == null));
    assert.doesNotMatch(text(tree), /npm run deploy-worker/);
    const pw = find(tree, (n) => n.type === "TextInput" && n.props.type === "password");
    assert.equal(pw.length, 1);
    assert.ok(pw[0].props.title);
    pw[0].props.onChange(" key ");
    for (let i = 0; i < 5; i++) await tick();
    assert.equal(api.secrets.kept.get("cloudWriteKey"), "key");
    assert.ok(![...values.values()].includes("key"));
  });
});

test("Preferences offers the proofing image source as a choice, defaulting to the preview", async () => {
  await withExtension({}, async ({ React, registered }) => {
    const tree = await settle(React, registered.settings);
    const select = find(tree, (n) => n.type === "Select" && n.props.options.some((o) => o.value === "render"))[0];
    assert.equal(select.props.value, "preview");
    assert.deepEqual(select.props.options.map((o) => o.value), ["preview", "render"]);
  });
});

test("the size and quality fields are labelled and keep only values in range and on step", async () => {
  await withExtension({}, async ({ React, registered, values }) => {
    let tree = await settle(React, registered.settings);
    let [size, quality] = find(tree, (n) => n.type === "NumberInput");
    assert.ok(size.props["aria-label"] && size.props.title);
    assert.ok(quality.props["aria-label"] && quality.props.title);

    size.props.onChange(9000);
    quality.props.onChange(1.5);
    tree = await settle(React, registered.settings);
    [size, quality] = find(tree, (n) => n.type === "NumberInput");
    size.props.onBlur();
    quality.props.onBlur();
    tree = await settle(React, registered.settings);
    [size, quality] = find(tree, (n) => n.type === "NumberInput");
    assert.equal(values.get("webEdge"), 4096);
    assert.equal(size.props.value, 4096);
    assert.equal(values.get("quality"), 0.97);
    assert.equal(quality.props.value, 0.97);

    size.props.onChange(1000);
    tree = await settle(React, registered.settings);
    find(tree, (n) => n.type === "NumberInput")[0].props.onBlur();
    assert.equal(values.get("webEdge"), 1024);
  });
});

test("a card's link takes a text colour, not the accent that fills primary buttons", async () => {
  const galleries = [{ projectId: "prf-1", kind: "proofing", title: "Coast", token: "t", folder: "", count: 2 }];
  await withExtension({ ...ready, galleries }, async ({ React, registered }) => {
    const tree = await settle(React, registered.panel);
    const [link] = find(find(tree, (n) => n.type === "Card"), (n) => n.props.style && n.props.style.textOverflow === "ellipsis");
    assert.notEqual(link.props.style.color, "var(--color-accent)");
    assert.ok([undefined, "var(--color-text-primary)"].includes(link.props.style.color), link.props.style.color);
  });
});

test("a card's buttons wrap in a narrow rail instead of running past the card", async () => {
  const galleries = [{ projectId: "prf-1", kind: "proofing", title: "Coast", token: "t", folder: "", count: 2 }];
  await withExtension({ ...ready, galleries }, async ({ React, registered }) => {
    const tree = await settle(React, registered.panel);
    const [row] = find(tree, (n) => n.type === "Row" && find(n.children, (c) => c.type === "Button" && text(c.children) === "Remove").length > 0);
    assert.equal(row.props.wrap, true);
  });
});

test("a publish that can't reach the Worker says so, turns the dot red, and clears once a check passes again", async () => {
  await withExtension(ready, async ({ React, registered }) => {
    let tree = await settle(React, registered.panel);
    assert.match(text(tree), /Ready to publish/);

    globalThis.fetch = async () => { throw new TypeError("Failed to fetch"); };
    await button(tree, "Publish").props.onClick();
    tree = await settle(React, registered.panel);
    assert.match(text(tree), /Publish failed: couldn't reach the Worker/);
    assert.doesNotMatch(text(tree), /Failed to fetch/);
    assert.doesNotMatch(text(tree), /Ready to publish/);
    assert.match(text(tree), /Can't reach the Worker URL/);

    worker({ auth: false });
    tree = await typeKey(React, registered, "wrong");
    assert.match(text(tree), /Write key rejected/);
    worker();
    tree = await typeKey(React, registered, "k");
    assert.match(text(tree), /Ready to publish/);
    assert.doesNotMatch(text(tree), /Publish failed/);
  }, { photos: [photo("a")] });
});

test("Cancel says the publish is stopping at once, while the photo being rendered finishes", async () => {
  let finish;
  const renderPhotos = (ps) => new Promise((resolve) => {
    finish = () => resolve(ps.map((p) => ({ photo: p, blob: new Blob(["x"]), width: 10, height: 10 })));
  });
  await withExtension(ready, async ({ React, registered }) => {
    let tree = await settle(React, registered.panel);
    find(tree, (n) => n.type === "SegmentedControl")[0].props.onChange("public");
    tree = await settle(React, registered.panel);
    const run = button(tree, "Publish").props.onClick();
    tree = await settle(React, registered.panel);
    button(tree, "Cancel").props.onClick();
    tree = await settle(React, registered.panel);
    assert.match(text(tree), /Cancelling/);
    assert.doesNotMatch(text(tree), /Rendering 1 of 1/);
    assert.equal(button(tree, "Cancel").props.disabled, true);
    finish();
    await run;
    tree = await settle(React, registered.panel);
    assert.match(text(tree), /Publish cancelled/);
    assert.doesNotMatch(text(tree), /Cancelling/);
  }, { photos: [photo("a")], renderPhotos });
});

const decisionFor = (projectId) => ({
  schema: "swt.decision/1", projectId, submittedAt: "2026-11-30T10:00:00Z", client: { name: "Jane Client" }, note: "",
  decisions: [{ photoId: "p-1", pick: "reject" }],
});

test("Check now says when there is nothing new, even after a decision was applied", async () => {
  const galleries = [{ projectId: "prf-1", kind: "proofing", title: "Coast", token: "t", folder: "", count: 1, appliedAt: "", lastInfo: null }];
  const cache = { projectId: "prf-1", kind: "proofing", title: "Coast", photos: [{ photoId: "p-1", catalogId: "a" }] };
  worker({ decisions: { "prf-1": decisionFor("prf-1") } });
  await withExtension({ ...ready, galleries, "project:prf-1": cache }, async ({ React, registered }) => {
    let tree = await settle(React, registered.panel);
    assert.match(text(tree), /Applied Jane Client's decision/);
    await button(tree, "Check now").props.onClick();
    tree = await settle(React, registered.panel);
    assert.match(text(tree), /No new client decisions yet/);
    await button(tree, "Check now").props.onClick();
    tree = await settle(React, registered.panel);
    assert.match(text(tree), /No new client decisions yet/);
  }, { keepFetch: true });
});

test("the decision poll waits while the connection check rejects the key", async () => {
  const galleries = [{ projectId: "prf-1", kind: "proofing", title: "Coast", token: "t", folder: "", count: 1 }];
  const requests = worker({ auth: false });
  await withExtension({ ...ready, galleries }, async ({ React, registered }) => {
    let tree = await settle(React, registered.panel);
    assert.match(text(tree), /Write key rejected/);
    await button(tree, "Check now").props.onClick();
    tree = await settle(React, registered.panel);
    assert.deepEqual(requests.filter((r) => r.includes("/decision/")), []);
    assert.match(text(tree), /Couldn't check for client decisions/);
  }, { keepFetch: true });
});

test("one Worker URL change is probed once, with the panel and Preferences both open", async () => {
  await withExtension(ready, async ({ React, registered }) => {
    await settle(React, registered.panel);
    React.remount();
    const prefs = await settle(React, registered.settings);
    const probes = [];
    const doc = new EventTarget();
    globalThis.document = doc;
    globalThis.fetch = async (url) => {
      probes.push(String(url));
      setTimeout(() => doc.dispatchEvent(Object.assign(new Event("securitypolicyviolation"), { blockedURI: String(url), effectiveDirective: "connect-src" })), 0);
      throw new TypeError("Failed to fetch");
    };
    find(prefs, (n) => n.type === "TextInput" && n.props.placeholder && n.props.placeholder.startsWith("https://"))[0]
      .props.onChange("https://galleries.example.com");
    await new Promise((r) => setTimeout(r, 450));
    for (let i = 0; i < 5; i++) await tick();
    const tree = await settle(React, registered.settings);
    delete globalThis.document;
    assert.deepEqual(probes, ["https://galleries.example.com/health"]);
    assert.match(text(tree), /workers\.dev/);
  });
});

test("Remove names lost client decisions only for a proofing gallery", async () => {
  const galleries = [
    { projectId: "pub-1", kind: "public", title: "Portfolio", token: "", folder: "", count: 3 },
    { projectId: "prf-1", kind: "proofing", title: "Coast", token: "t", folder: "", count: 3 },
  ];
  const cache = { projectId: "prf-1", kind: "proofing", title: "Coast", photos: [{ photoId: "p-1", catalogId: "a" }] };
  await withExtension({ ...ready, galleries, "project:prf-1": cache }, async ({ React, registered, confirms }) => {
    const tree = await settle(React, registered.panel);
    const removes = find(tree, (n) => n.type === "Button" && text(n.children) === "Remove");
    await removes[0].props.onClick();
    await removes[1].props.onClick();
    assert.doesNotMatch(confirms[0].message, /decision/);
    assert.match(confirms[1].message, /decision/);
  }, { confirmAnswer: false });
});

test("Remove on an older gallery that can't take decisions back doesn't warn of losing one", async () => {
  const galleries = [{ projectId: "prf-legacy-0001", kind: "proofing", title: "Legacy Shoot", token: "", folder: "All Photos", count: null }];
  await withExtension({ ...ready, galleries }, async ({ React, registered, confirms }) => {
    const tree = await settle(React, registered.panel);
    await button(tree, "Remove").props.onClick();
    assert.match(confirms[0].message, /Legacy Shoot/);
    assert.doesNotMatch(confirms[0].message, /decision/);
  }, { confirmAnswer: false });
});

const statusLine = (tree) => find(tree, (n) => n.props.role === "status")[0];

for (const [what, deleteAnswer, said] of [
  ["rejects the key", () => new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 }), /write key/],
  ["can't be reached", () => { throw new TypeError("Failed to fetch"); }, /couldn't reach the Worker/],
]) {
  test(`Remove keeps the card and says it failed when the Worker ${what}`, async () => {
    const galleries = [{ projectId: "prf-1", kind: "proofing", title: "Coast", token: "t", folder: "", count: 3 }];
    await withExtension({ ...ready, galleries }, async ({ api, React, registered }) => {
      let tree = await settle(React, registered.panel);
      const up = globalThis.fetch;
      globalThis.fetch = async (url, init = {}) => (init.method === "DELETE" ? deleteAnswer() : up(url, init));
      await button(tree, "Remove").props.onClick();
      tree = await settle(React, registered.panel);
      assert.equal(api.settings.get("galleries", []).length, 1);
      assert.equal(find(tree, (n) => n.type === "Card").length, 1);
      assert.doesNotMatch(text(tree), /Gallery removed/);
      assert.match(text([statusLine(tree)]), /Couldn't remove "Coast"/);
      assert.match(text([statusLine(tree)]), said);
      assert.equal(statusLine(tree).props.style.color, "var(--color-danger)");
    });
  });
}

test("Remove without a write key sends nothing and keeps the card", async () => {
  const galleries = [{ projectId: "prf-1", kind: "proofing", title: "Coast", token: "t", folder: "", count: 3 }];
  const requests = worker();
  await withExtension({ cloudWorkerUrl: WORKER, galleries }, async ({ api, React, registered }) => {
    let tree = await settle(React, registered.panel);
    await button(tree, "Remove").props.onClick();
    tree = await settle(React, registered.panel);
    assert.ok(!requests.some((r) => r.startsWith("DELETE")));
    assert.equal(api.settings.get("galleries", []).length, 1);
    assert.doesNotMatch(text(tree), /Gallery removed/);
    assert.match(text([statusLine(tree)]), /write key/);
    assert.match(text([statusLine(tree)]), /Preferences ▸ Web Tools/);
  }, { keepFetch: true });
});

const POLL_MS = 30000;

/** Lets the 30 s decision poll run once, with the clock moved on to match. */
async function nextPoll() {
  mock.timers.tick(POLL_MS);
  for (let i = 0; i < 10; i++) await tick();
}

test("a failed Check now is red, and clears once the poll finds the Worker back", async () => {
  mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() });
  try {
    await withExtension(ready, async ({ React, registered }) => {
      let tree = await settle(React, registered.panel);
      assert.match(text(tree), /Ready to publish/);
      globalThis.fetch = async () => { throw new TypeError("Failed to fetch"); };
      await button(tree, "Check now").props.onClick();
      tree = await settle(React, registered.panel);
      assert.match(text([statusLine(tree)]), /Couldn't check for client decisions/);
      assert.equal(statusLine(tree).props.style.color, "var(--color-danger)");

      worker();
      await nextPoll();
      tree = await settle(React, registered.panel);
      assert.match(text(tree), /Ready to publish/);
      assert.doesNotMatch(text(tree), /Couldn't check/);
    });
  } finally { mock.timers.reset(); }
});

test("the dot leaves Ready to publish when the poll can't reach the Worker, with nothing published", async () => {
  mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() });
  try {
    await withExtension(ready, async ({ React, registered }) => {
      let tree = await settle(React, registered.panel);
      assert.match(text(tree), /Ready to publish/);
      globalThis.fetch = async () => { throw new TypeError("Failed to fetch"); };
      await nextPoll();
      tree = await settle(React, registered.panel);
      assert.doesNotMatch(text(tree), /Ready to publish/);
      assert.match(text(tree), /Can't reach the Worker URL/);
      assert.equal(button(tree, "Publish").props.disabled, true);
    }, { photos: [photo("a")] });
  } finally { mock.timers.reset(); }
});

test("the Status line names only the missing setting", async () => {
  for (const [settings, said] of [
    [{ cloudWorkerUrl: WORKER }, "Needs your write key"],
    [{ cloudWriteKey: "k" }, "Needs your Worker URL"],
    [{}, "Needs your Worker URL + key"],
  ]) {
    await withExtension(settings, async ({ React, registered }) => {
      const tree = await settle(React, registered.panel);
      const [status] = find(tree, (n) => n.type === "Panel" && n.props.title === "Status");
      assert.equal(text([status]).replace("Set up", ""), said);
    });
  }
});

test("the panel, Preferences and the status line follow the interface's language", async () => {
  const fr = locale("fr");
  const galleries = [{ projectId: "prf-1", kind: "proofing", title: "Coast", token: "t", folder: "", count: 1, appliedAt: "", lastInfo: null }];
  await withExtension({ ...ready, galleries }, async ({ React, registered }) => {
    let tree = await settle(React, registered.panel);
    const titles = find(tree, (n) => n.type === "Panel").map((n) => [n.props.id, n.props.title]);
    assert.deepEqual(titles, [
      ["Status", fr.Status], ["New gallery", fr["New gallery"]], ["Your galleries", fr["Your galleries"]], ["Client decisions", fr["Client decisions"]],
    ]);
    assert.match(text(tree), new RegExp(fr["Ready to publish"]));
    assert.ok(button(tree, "Publier l'épreuvage · 1 photo"), "the Publish button counts in French");
    assert.match(text(tree), /Source : vos photos retenues dans photos-cur — 1 photo/);
    await button(tree, fr["Check now"]).props.onClick();
    tree = await settle(React, registered.panel);
    assert.match(text(tree), new RegExp(fr["No new client decisions yet."]));

    React.remount();
    const prefs = await settle(React, registered.settings);
    assert.match(text(prefs), new RegExp(fr["Connected to your Worker"]));
    const fields = find(prefs, (n) => n.type === "Field" && n.props.label).map((n) => n.props.label);
    assert.ok(fields.includes(fr["Write key"]) && !fields.includes("Write key"), fields.join(" | "));
  }, { photos: [photo("a")], activeFolder: "", language: "fr", messages: fr });
});

test("a connection message with a value is filled in the language in use", async () => {
  const de = locale("de");
  globalThis.fetch = async () => new Response("{}", { status: 503 });
  await withExtension(ready, async ({ React, registered }) => {
    const tree = await settle(React, registered.panel);
    assert.match(text(tree), /Worker hat 503 zurückgegeben/);
  }, { keepFetch: true, language: "de", messages: de });
});

// Last, so it sees what every test above asked for.
test("everything the panel and Preferences asked for, in every test here, is a key the locale files have", () => {
  const keys = sourceKeys();
  const asked = new Set(everAsked.flatMap((set) => [...set]));
  assert.ok(asked.size > 60, `only ${asked.size} keys were asked for`);
  assert.deepEqual([...asked].filter((k) => !keys.has(k)), []);
});
