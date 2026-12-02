// The gallery defaults in Preferences ▸ Web Tools, read back in range. A field
// keeps what is typed until it loses focus, then shows the value that is used.

export const WEB_EDGE = { min: 768, max: 4096, step: 64, fallback: 2048 };
export const QUALITY = { min: 0.5, max: 0.97, step: 0.01, fallback: 0.85 };

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** A long edge in pixels, a multiple of 64 within 768–4096 (2048 included). */
export function normalizeWebEdge(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return WEB_EDGE.fallback;
  const stepped = WEB_EDGE.min + Math.round((n - WEB_EDGE.min) / WEB_EDGE.step) * WEB_EDGE.step;
  return clamp(stepped, WEB_EDGE.min, WEB_EDGE.max);
}

/** A JPEG quality, to 0.01 and within 0.5–0.97. */
export function normalizeQuality(value) {
  const n = Number(value);
  if (value == null || value === "" || !Number.isFinite(n)) return QUALITY.fallback;
  return clamp(Math.round(n * 100) / 100, QUALITY.min, QUALITY.max);
}

/** Where proofing images come from: the catalogue preview, or a render at the
 *  Image size. */
export const PROOFING_IMAGES = ["preview", "render"];

export function readPrefs(api) {
  const g = (k, f) => api.settings.get(k, f);
  const proofingImages = g("proofingImages", "preview");
  return {
    photographer: g("photographer", ""),
    webEdge: normalizeWebEdge(g("webEdge", WEB_EDGE.fallback)),
    quality: normalizeQuality(g("quality", QUALITY.fallback)),
    source: g("source", "picks"),
    proofingImages: PROOFING_IMAGES.includes(proofingImages) ? proofingImages : "preview",
  };
}
