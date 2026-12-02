// Setup UI in Preferences ▸ Extensions ▸ Web Tools (registerSettings component).
// Cloudflare-only: paste the Worker URL + write key (printed when the Worker is
// deployed; see the README), plus a few gallery defaults. Applies as you type
// (the number fields on leaving them) — no Save button.

import { useConnection, connColor } from "./cloud.js";
import { currentWriteKey, saveWriteKey } from "./write-key.js";
import { WEB_EDGE, QUALITY, normalizeWebEdge, normalizeQuality, readPrefs } from "./prefs.js";

let React;
let api;
function h(...a) { return React.createElement(...a); }

// The Preferences page sets no type size of its own. `text-[11px]` is core's
// class, so its CSS exists, and Accessibility ▸ Larger text raises it to 13px
// with the rest of the interface; an inline size would stay at 11px.
const TEXT_SM = "text-[11px]";

const dot = (color) => ({ width: "7px", height: "7px", borderRadius: "50%", flex: "0 0 auto", background: color });

const blurOnEnter = (e) => { if (e.key === "Enter") e.currentTarget.blur(); };

export function makeSetupWizard(ctx) {
  React = ctx.React;
  api = ctx.api;

  return function SetupWizard() {
    const { Field, TextInput, Select, NumberInput, Stack, Row, tokens } = api.ui;
    const { useState, useEffect } = React;
    const [, force] = useState(0);
    useEffect(() => api.settings.onChange(() => force((t) => t + 1)), []);
    const conn = useConnection(React, api);
    const prefs = readPrefs(api);

    const [workerUrl, setWorkerUrl] = useState(api.settings.get("cloudWorkerUrl", ""));
    const [writeKey, setWriteKey] = useState(currentWriteKey());
    const [webEdge, setWebEdge] = useState(prefs.webEdge);
    const [quality, setQuality] = useState(prefs.quality);

    // Persist the Worker URL as typed. cloudConfig() normalizes at read time
    // (adds https:// if missing, strips trailing slashes), so we keep the raw
    // text in the field instead of rewriting it mid-keystroke.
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

    return h("div", { className: TEXT_SM, style: { color: tokens.textPrimary } },
      h(Stack, { gap: 16 },
        h(Field, null,
          h(Row, { gap: 8 },
            h("span", { style: dot(connColor(conn.state, tokens)) }),
            h("span", null, conn.message))),

        h(Field, { label: "Worker URL" },
          h(TextInput, {
            placeholder: "https://swt-worker.you.workers.dev", value: workerUrl, onChange: commitWorkerUrl,
            title: "The URL printed when you deployed the gallery Worker (see the Web Tools README). Safelight reaches workers.dev URLs; a custom domain also needs the SAFELIGHT_GALLERY_ORIGINS environment variable.",
          })),

        h(Field, { label: "Write key" },
          h(TextInput, {
            type: "password", placeholder: "your WRITE_KEY", value: writeKey,
            title: "The write key printed when you deployed the Worker. It is kept in your system keychain.",
            onChange: (v) => { setWriteKey(v); saveWriteKey(api, v); },
          })),

        h(Field, { label: "Which photos to publish" },
          h(Select, {
            value: prefs.source, onChange: (v) => api.settings.set("source", v),
            options: [
              { value: "picks", label: "My picks (flagged)" },
              { value: "selected", label: "Selected photos" },
              { value: "all", label: "All (except rejects)" },
            ],
          })),
        h(Field, { label: "Your name / studio" },
          h(TextInput, { value: prefs.photographer, placeholder: "Shown on public galleries", onChange: (v) => api.settings.set("photographer", v) })),
        h(Field, { label: "Proofing images" },
          h(Select, {
            value: prefs.proofingImages, onChange: (v) => api.settings.set("proofingImages", v),
            title: "The catalogue preview publishes at once. A render takes each photo through the develop pipeline at the Image size below, which takes longer.",
            options: [
              { value: "preview", label: "Catalogue preview (fast)" },
              { value: "render", label: "Rendered at Image size" },
            ],
          })),
        h(Field, { label: "Image size (px)" },
          h(NumberInput, {
            min: WEB_EDGE.min, max: WEB_EDGE.max, step: WEB_EDGE.step, value: webEdge, width: "90px",
            "aria-label": "Image size in pixels",
            title: "Long edge of rendered proofing images, and of public images while Export is set to Original",
            onChange: setWebEdge, onBlur: commitWebEdge, onKeyDown: blurOnEnter,
          })),
        h(Field, { label: "Quality" },
          h(NumberInput, {
            min: QUALITY.min, max: QUALITY.max, step: QUALITY.step, value: quality, width: "80px",
            "aria-label": "JPEG quality",
            title: "JPEG quality of proofing images, from 0.5 to 0.97",
            onChange: setQuality, onBlur: commitQuality, onKeyDown: blurOnEnter,
          }))));
  };
}
