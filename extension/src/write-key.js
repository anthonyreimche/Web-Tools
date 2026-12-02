// The Worker write key, kept encrypted by the system keychain (api.secrets),
// never in the plain-text extension settings. Versions before 0.2.2 kept it in
// the settings under the same name; it moves into the keychain the first time
// one is there to take it. Where there is no keychain (Linux without one), an
// earlier key stays where it was and a newly typed one lasts for the session.
//
// The keychain doesn't say when another window changes a value, so a save
// stamps a setting, and every window reloads the key when it sees the stamp.

const SECRET = "cloudWriteKey";
export const LEGACY_SETTING = "cloudWriteKey";
const STAMP = "cloudWriteKeyChangedAt";

let key = "";
let ownStamp = null;
let saving = Promise.resolve();
const listeners = new Set();

export function currentWriteKey() { return key; }

/** Calls `fn` whenever the key changes; returns the unsubscribe. */
export function onWriteKeyChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function setKey(value) {
  if (value === key) return;
  key = value;
  for (const fn of [...listeners]) fn(key);
}

async function hasKeychain(api) {
  try { return !!api.secrets && (await api.secrets.available()); } catch { return false; }
}

const legacyKey = (api) => String(api.settings.get(LEGACY_SETTING, "") || "");

export async function loadWriteKey(api) {
  const legacy = legacyKey(api);
  if (!(await hasKeychain(api))) { setKey(legacy); return; }
  if (legacy) {
    try {
      await api.secrets.set(SECRET, legacy);
      api.settings.set(LEGACY_SETTING, "");
    } catch {
      setKey(legacy);
      return;
    }
  }
  setKey((await api.secrets.get(SECRET).catch(() => null)) || "");
}

/** Keep `value` (trimmed) as the key. Saves run one after another, so the
 *  keychain ends on the last one typed. */
export function saveWriteKey(api, value) {
  const v = String(value || "").trim();
  setKey(v);
  saving = saving.then(async () => {
    if (await hasKeychain(api)) {
      try {
        if (v) await api.secrets.set(SECRET, v);
        else await api.secrets.delete(SECRET);
        ownStamp = Date.now();
        api.settings.set(STAMP, ownStamp);
      } catch { /* kept for the session */ }
    }
    if (legacyKey(api)) api.settings.set(LEGACY_SETTING, "");
  });
  return saving;
}

/** Reload the key when another window saves one; returns the unsubscribe. */
export function watchWriteKey(api) {
  const off = api.settings.onChange((k, v) => {
    if (k === STAMP && v !== ownStamp) loadWriteKey(api).catch(() => {});
  });
  return typeof off === "function" ? off : () => {};
}

export function forgetWriteKey() {
  key = "";
  ownStamp = null;
  listeners.clear();
}
