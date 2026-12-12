# Web Tools

Publish **proofing** and **public** photo galleries to the web, and pull the
client's picks/rejects back into Safelight.

Flag your selects, click **Publish**, and send the client a link. They review the
gallery — your picks already chosen — change whatever they like, and submit.
Their decision flows back into your Library as pick/reject flags, with an optional
email the moment they're done.

## Setup

Galleries live on **your own Cloudflare Worker** (free, no credit card). The
Worker isn't part of the installed extension: deploy it once from the
[Web Tools repository](https://github.com/anthonyreimche/Web-Tools) — clone it,
then `npm install` and `npm run deploy-worker`, or follow the dashboard steps in
its README. Then in **Preferences ▸ Web Tools** paste the **Worker URL** and
**Write key**. The status dot turns green and you're ready.

Safelight reaches Workers on `https://*.workers.dev`. A Worker on your own domain
also needs the `SAFELIGHT_GALLERY_ORIGINS` environment variable (see the
repository README).

The panel appears in the Library's right column. If you saved a Library layout
before installing, turn it on under **View ▸ Web Tools**.

## Using it

1. Flag your picks (press **P**).
2. **Web Tools** panel → **Proofing** or **Public** → title (+ client) → **Publish**.
   A gallery covers the folder you're viewing, so each maps to one shoot.
3. Each gallery appears under **Your galleries** (grouped by folder) with its link —
   **Open** to preview, **Copy** to send, **Remove** to delete it from your Worker
   after you confirm. Several can be live at once, so keep editing other folders
   while a client reviews.
4. Client picks/rejects and submits; the flags update in your Library automatically,
   per gallery, whenever they finish.

**Public** galleries are rendered at your Export resolution/quality (Preferences ▸
Export); **proofing** galleries use the fast catalogue preview unless **Proofing
images** asks for a render. **Cancel** stops a publish under way
before anything more is uploaded; a render under way finishes first.

## Languages

From 0.3.0, on Safelight 3.2.11 or newer, the panel and Preferences ▸ Web Tools follow Safelight's language: English, French, German, Simplified Chinese and Traditional Chinese. The translations are in `locales/`, keyed by the English text. The published gallery pages, the Worker and the CLI stay in English.

## Settings (Preferences ▸ Web Tools)

- **Worker URL / Write key** — from your deployed Worker. The key is kept in your
  system keychain.
- **Which photos** — your picks, the current selection, or all non-rejected.
- **Your name / studio** — shown on public galleries.
- **Proofing images** — the catalogue preview (fast, the default), or a render at
  the Image size.
- **Image size (px)** — the long edge of rendered proofing images (768–4096), and
  the cap for a public gallery when Export is set to "Original".
- **Quality** — the JPEG quality of proofing images (0.5–0.97).

MIT licensed. Requires a deployed Cloudflare Worker (in the repository).
