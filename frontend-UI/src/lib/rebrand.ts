/**
 * Track Toolkit rebrand — product naming and announcement gating.
 *
 * SoundCloud's API Terms of Use forbid "SoundCloud" in an app's name or its
 * domain, so the product renamed from SoundCloud Toolkit (shown in the UI as
 * "SC Toolkit") to Track Toolkit. References to SoundCloud itself — the
 * platform, the OAuth connection, the API — stay, because those are factual.
 *
 * The announcement is gated in localStorage only, no server call and no
 * database, exactly like lib/whatsNew.ts: a name change is a one-time notice,
 * not something that needs a per-account record. Per-browser dismissal is the
 * right trade-off — the cost of a user seeing it once more on a second device
 * is far lower than the cost of a round trip and a table.
 *
 * Bump REBRAND_ANNOUNCEMENT_VERSION to re-announce to everyone; the stored
 * value is the version, so an old dismissal never suppresses a new announcement.
 */

export const PRODUCT_NAME = "Track Toolkit";
export const PREVIOUS_PRODUCT_NAME = "SoundCloud Toolkit";

export const REBRAND_ANNOUNCEMENT_VERSION = "2026-09-track-toolkit";

const ACK_KEY = "track-toolkit-rebrand-ack";

function readKey(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    // Private mode / blocked storage: treat as "not yet seen". Showing the
    // announcement again is a far better failure than throwing inside render.
    return null;
  }
}

function writeKey(key: string) {
  try {
    localStorage.setItem(key, REBRAND_ANNOUNCEMENT_VERSION);
  } catch {
    // ignore quota / privacy errors — the announcement is not load-bearing
  }
}

/**
 * True once the user has acknowledged the announcement modal.
 *
 * Also consulted by the dashboard before it opens "What's new", so the two
 * never stack in one session — see WhatsNewModal and lib/whatsNew.ts.
 */
export function isRebrandAcknowledged(): boolean {
  return readKey(ACK_KEY) === REBRAND_ANNOUNCEMENT_VERSION;
}

export function acknowledgeRebrand() {
  writeKey(ACK_KEY);
}
