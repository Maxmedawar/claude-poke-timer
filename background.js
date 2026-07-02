/*
 * Claude Poke Timer — background service worker (MV3)
 *
 * Fires a configurable "poke" message into a specific claude.ai tab on a fixed
 * timer. The timer is driven by chrome.alarms (NOT setInterval): MV3 service
 * workers get suspended after ~30s of inactivity, so setInterval would silently
 * die. chrome.alarms is the durable primitive that wakes the worker back up.
 *
 * The send mechanism (paste via ClipboardEvent + DataTransfer in the MAIN world,
 * then a synthetic Enter) is the proven method for claude.ai's contenteditable
 * composer. It is injected on demand with chrome.scripting.executeScript, so no
 * persistent content script is required.
 *
 * HARD RULES (do not violate):
 *   - NEVER call document.execCommand('delete') anywhere. It wipes a human's
 *     typed draft. This file contains zero delete calls.
 *   - Never clear/overwrite text that is already in the composer. If a human has
 *     a draft in there, we SKIP the cycle rather than touch it.
 *   - Never send while claude.ai is mid-generation (a visible Stop button).
 */

'use strict';

const STORAGE_PREFIX = 'poke:';
const ALARM_PREFIX = 'poke:';
const CLAUDE_URL_RE = /^https:\/\/claude\.ai\//i;

const DEFAULTS = {
  enabled: false,
  intervalMinutes: 10,
  message: 'check in',
  pokeCount: 0,
  lastPokeAt: null,
  nextPokeAt: null,
  lastStatus: null, // 'sent' | 'busy' | 'draft-present' | 'no-composer' | 'not-claude' | 'error'
};

// ─── Storage helpers ────────────────────────────────────────────────────────

function keyFor(tabId) {
  return STORAGE_PREFIX + tabId;
}

function alarmFor(tabId) {
  return ALARM_PREFIX + tabId;
}

function tabIdFromAlarm(name) {
  if (!name.startsWith(ALARM_PREFIX)) return null;
  const id = Number(name.slice(ALARM_PREFIX.length));
  return Number.isInteger(id) ? id : null;
}

async function getState(tabId) {
  const key = keyFor(tabId);
  const stored = await chrome.storage.local.get(key);
  return { ...DEFAULTS, ...(stored[key] || {}) };
}

async function setState(tabId, patch) {
  const key = keyFor(tabId);
  const current = await getState(tabId);
  const next = { ...current, ...patch };
  await chrome.storage.local.set({ [key]: next });
  return next;
}

async function clearState(tabId) {
  await chrome.storage.local.remove(keyFor(tabId));
}

// ─── Alarm scheduling ───────────────────────────────────────────────────────

function normalizeInterval(minutes) {
  const n = Number(minutes);
  if (!Number.isFinite(n) || n < 1) return 1; // enforce minimum 1 minute
  return n;
}

async function scheduleAlarm(tabId, intervalMinutes) {
  const minutes = normalizeInterval(intervalMinutes);
  // delayInMinutes === periodInMinutes → first poke fires one full interval from
  // now (we intentionally do NOT poke immediately on enable).
  await chrome.alarms.create(alarmFor(tabId), {
    delayInMinutes: minutes,
    periodInMinutes: minutes,
  });
  return Date.now() + minutes * 60_000;
}

async function clearAlarm(tabId) {
  await chrome.alarms.clear(alarmFor(tabId));
}

// ─── The injected MAIN-world poke ───────────────────────────────────────────
//
// This function is serialized and run inside the page's own JS context
// (world: 'MAIN') so that the paste/keyboard events reach claude.ai's own
// event listeners. It is self-contained: it may only reference its argument
// and page globals.

function injectedPoke(message) {
  function isVisible(el) {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return false;
    const s = getComputedStyle(el);
    if (s.display === 'none' || s.visibility === 'hidden' || s.opacity === '0') return false;
    return true;
  }

  const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

  return (async () => {
    // 1) Busy check — do not send while claude.ai is generating. A visible
    //    button whose aria-label/title matches /stop/i means a response is
    //    streaming.
    const stopRe = /stop/i;
    const buttons = Array.from(document.querySelectorAll('button, [role="button"]'));
    const generating = buttons.some((b) => {
      if (!isVisible(b)) return false;
      const label = (b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('title') || '');
      return stopRe.test(label);
    });
    if (generating) return { status: 'busy' };

    // 2) Find the composer: the lowest visible [contenteditable="true"].
    const editables = Array.from(document.querySelectorAll('[contenteditable="true"]')).filter(isVisible);
    if (editables.length === 0) return { status: 'no-composer' };
    editables.sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
    const composer = editables[editables.length - 1];

    // 3) Retry-loop / draft safety. This is a single-shot send (one per alarm),
    //    not a live retry loop, so we must NEVER clear or delete text that is
    //    already there. If the human has a draft in the composer, skip the cycle
    //    entirely and leave their text untouched.
    if ((composer.textContent || '').trim().length > 0) {
      return { status: 'draft-present' };
    }

    // 4) Focus and place the caret at the end of the (empty) composer so the
    //    paste lands inside it.
    composer.focus();
    try {
      const range = document.createRange();
      range.selectNodeContents(composer);
      range.collapse(false);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    } catch (_e) { /* selection is best-effort */ }

    // 5) Paste via ClipboardEvent + DataTransfer — the proven injection path for
    //    claude.ai's ProseMirror composer.
    const dt = new DataTransfer();
    dt.setData('text/plain', message);
    const pasteEvent = new ClipboardEvent('paste', {
      bubbles: true,
      cancelable: true,
      clipboardData: dt,
    });
    composer.dispatchEvent(pasteEvent);

    await sleep(80);

    // Backstop (NOT a delete): if the paste somehow inserted nothing, fall back
    // to insertText. The composer was verified empty above, so this cannot
    // duplicate or overwrite anything.
    let usedFallback = false;
    if ((composer.textContent || '').trim().length === 0) {
      try {
        document.execCommand('insertText', false, message);
      } catch (_e) { /* ignore */ }
      usedFallback = true;
      await sleep(60);
    }

    // If we still have nothing in the composer, bail rather than send an empty
    // Enter.
    if ((composer.textContent || '').trim().length === 0) {
      return { status: 'error', detail: 'composer stayed empty after paste' };
    }

    // 6) Send: synthetic Enter (keydown + keyup, keyCode/which 13). Plain Enter
    //    submits on claude.ai; Shift+Enter would insert a newline, so we leave
    //    shiftKey false.
    const enterInit = {
      key: 'Enter',
      code: 'Enter',
      keyCode: 13,
      which: 13,
      bubbles: true,
      cancelable: true,
    };
    const target = (document.activeElement && composer.contains(document.activeElement))
      ? document.activeElement
      : composer;
    target.dispatchEvent(new KeyboardEvent('keydown', enterInit));
    target.dispatchEvent(new KeyboardEvent('keyup', enterInit));

    // 7) Confirm the send by checking the composer emptied out.
    await sleep(120);
    const cleared = (composer.textContent || '').trim().length === 0;
    return {
      status: cleared ? 'sent' : 'sent-unconfirmed',
      usedFallback,
    };
  })();
}

// ─── Poke driver (runs on each alarm) ───────────────────────────────────────

async function doPoke(tabId) {
  // Confirm the tab still exists and is a claude.ai tab.
  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch (_e) {
    // Tab is gone — tear everything down.
    await clearAlarm(tabId);
    await clearState(tabId);
    return { status: 'gone' };
  }

  const state = await getState(tabId);

  if (!tab.url || !CLAUDE_URL_RE.test(tab.url)) {
    // Tab navigated away from claude.ai. Skip this cycle but stay armed.
    // (nextPokeAt is owned by the alarm listener / setEnabled / setConfig, not
    // here, so a manual "Poke now" never disturbs the real schedule.)
    await setState(tabId, { lastStatus: 'not-claude' });
    return { status: 'not-claude' };
  }

  let result;
  try {
    const [frame] = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: injectedPoke,
      args: [state.message],
    });
    result = frame && frame.result ? frame.result : { status: 'error', detail: 'no result' };
  } catch (e) {
    result = { status: 'error', detail: String(e && e.message ? e.message : e) };
  }

  const sent = result.status === 'sent' || result.status === 'sent-unconfirmed';
  const patch = { lastStatus: result.status };
  if (sent) {
    // Re-read the count *after* the injection round-trip so a concurrent poke
    // (e.g. "Poke now" landing during an alarm fire) cannot clobber the other's
    // increment with a value read before this injection started.
    const latest = await getState(tabId);
    patch.pokeCount = (latest.pokeCount || 0) + 1;
    patch.lastPokeAt = Date.now();
  }
  await setState(tabId, patch);
  return result;
}

// ─── Alarm listener ─────────────────────────────────────────────────────────

async function handleAlarmFire(tabId) {
  const state = await getState(tabId);
  if (!state.enabled) {
    // Stray alarm for a disabled tab — clear it and do nothing.
    await clearAlarm(tabId);
    return;
  }
  const result = await doPoke(tabId);
  if (result.status === 'gone') return; // doPoke already cleared alarm + state
  // The periodic alarm will next fire ~one interval from now; reflect that in
  // the stored countdown. This is the ONLY place (besides setEnabled/setConfig)
  // that owns nextPokeAt, so the popup countdown always tracks the real alarm.
  const interval = normalizeInterval(state.intervalMinutes);
  await setState(tabId, { nextPokeAt: Date.now() + interval * 60_000 });
}

chrome.alarms.onAlarm.addListener((alarm) => {
  const tabId = tabIdFromAlarm(alarm.name);
  if (tabId === null) return;
  // Fire-and-forget; the worker stays alive for the duration of this promise.
  handleAlarmFire(tabId);
});

// ─── Message API (popup ⇄ background) ────────────────────────────────────────

async function handleMessage(msg) {
  const tabId = msg && Number.isInteger(msg.tabId) ? msg.tabId : null;

  switch (msg && msg.type) {
    case 'getState': {
      if (tabId === null) return { ok: false, error: 'missing tabId' };
      return { ok: true, state: await getState(tabId) };
    }

    case 'setConfig': {
      if (tabId === null) return { ok: false, error: 'missing tabId' };
      const before = await getState(tabId);
      const patch = {};
      let intervalChanged = false;
      if (msg.intervalMinutes !== undefined) {
        const ni = normalizeInterval(msg.intervalMinutes);
        if (ni !== before.intervalMinutes) intervalChanged = true;
        patch.intervalMinutes = ni;
      }
      if (msg.message !== undefined) patch.message = String(msg.message);
      let state = await setState(tabId, patch);
      // Only reschedule (and reset the countdown) when the INTERVAL actually
      // changed. Editing just the message must not push the next poke out.
      if (state.enabled && intervalChanged) {
        const nextPokeAt = await scheduleAlarm(tabId, state.intervalMinutes);
        state = await setState(tabId, { nextPokeAt });
      }
      return { ok: true, state };
    }

    case 'setEnabled': {
      if (tabId === null) return { ok: false, error: 'missing tabId' };
      const enabled = !!msg.enabled;
      if (enabled) {
        const cur = await getState(tabId);
        const nextPokeAt = await scheduleAlarm(tabId, cur.intervalMinutes);
        const state = await setState(tabId, { enabled: true, nextPokeAt, lastStatus: null });
        return { ok: true, state };
      }
      await clearAlarm(tabId);
      const state = await setState(tabId, { enabled: false, nextPokeAt: null });
      return { ok: true, state };
    }

    case 'pokeNow': {
      if (tabId === null) return { ok: false, error: 'missing tabId' };
      const result = await doPoke(tabId);
      return { ok: true, result, state: await getState(tabId) };
    }

    default:
      return { ok: false, error: 'unknown message' };
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  handleMessage(msg)
    .then(sendResponse)
    .catch((e) => sendResponse({ ok: false, error: String(e && e.message ? e.message : e) }));
  return true; // keep the message channel open for the async response
});

// ─── Lifecycle: clean up + re-sync alarms ────────────────────────────────────

// When a tab closes, drop its alarm and stored state.
chrome.tabs.onRemoved.addListener(async (tabId) => {
  await clearAlarm(tabId);
  await clearState(tabId);
});

// On install/startup, reconcile stored state with reality: re-arm alarms for
// tabs that still exist and are enabled; clean up ones whose tab is gone.
async function resync() {
  const all = await chrome.storage.local.get(null);
  for (const [key, value] of Object.entries(all)) {
    if (!key.startsWith(STORAGE_PREFIX)) continue;
    const tabId = Number(key.slice(STORAGE_PREFIX.length));
    if (!Number.isInteger(tabId)) continue;

    let tab = null;
    try {
      tab = await chrome.tabs.get(tabId);
    } catch (_e) {
      tab = null;
    }

    const isClaude = tab && tab.url && CLAUDE_URL_RE.test(tab.url);
    if (!tab || !isClaude) {
      // Stale (tab closed, or IDs shuffled on restart) — tear down.
      await clearAlarm(tabId);
      await clearState(tabId);
      continue;
    }

    if (value && value.enabled) {
      const nextPokeAt = await scheduleAlarm(tabId, value.intervalMinutes);
      await setState(tabId, { nextPokeAt });
    } else {
      await clearAlarm(tabId);
    }
  }
}

chrome.runtime.onInstalled.addListener(() => { resync(); });
chrome.runtime.onStartup.addListener(() => { resync(); });
