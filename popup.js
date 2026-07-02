/*
 * Claude Poke Timer — popup UI logic.
 *
 * The popup is a thin client: it reads/writes per-tab settings through the
 * background service worker (which owns the alarms and chrome.storage), and
 * renders live status. All timer logic lives in background.js.
 */

'use strict';

const CLAUDE_URL_RE = /^https:\/\/claude\.ai\//i;
const STORAGE_PREFIX = 'poke:';

const el = {
  dot: document.getElementById('statusDot'),
  notice: document.getElementById('notice'),
  controls: document.getElementById('controls'),
  enabled: document.getElementById('enabled'),
  interval: document.getElementById('interval'),
  message: document.getElementById('message'),
  pokeNow: document.getElementById('pokeNow'),
  countdown: document.getElementById('countdown'),
  lastPoke: document.getElementById('lastPoke'),
  pokeCount: document.getElementById('pokeCount'),
  lastStatus: document.getElementById('lastStatus'),
};

let currentTabId = null;
let nextPokeAt = null;
let enabled = false;
let countdownTimer = null;

const STATUS_LABEL = {
  sent: 'sent ✓',
  'sent-unconfirmed': 'sent (unconfirmed)',
  busy: 'skipped — generating',
  'draft-present': 'skipped — draft in box',
  'no-composer': 'no chat box found',
  'not-claude': 'tab not on claude.ai',
  gone: 'tab closed',
  error: 'error',
};

function send(msg) {
  return chrome.runtime.sendMessage(msg);
}

function fmtTime(ts) {
  if (!ts) return 'never';
  const d = new Date(ts);
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function fmtCountdown(ms) {
  if (ms <= 0) return 'due…';
  const total = Math.round(ms / 1000);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function renderCountdown() {
  if (!enabled || !nextPokeAt) {
    el.countdown.textContent = enabled ? '—' : 'off';
    return;
  }
  el.countdown.textContent = fmtCountdown(nextPokeAt - Date.now());
}

function applyState(state) {
  enabled = !!state.enabled;
  nextPokeAt = state.nextPokeAt || null;

  el.enabled.checked = enabled;
  // Only overwrite the input fields when they are not being actively edited,
  // so we don't clobber the user's typing on a live storage update.
  if (document.activeElement !== el.interval) el.interval.value = state.intervalMinutes;
  if (document.activeElement !== el.message) el.message.value = state.message;

  el.pokeCount.textContent = state.pokeCount || 0;
  el.lastPoke.textContent = fmtTime(state.lastPokeAt);
  el.lastStatus.textContent = state.lastStatus ? (STATUS_LABEL[state.lastStatus] || state.lastStatus) : '—';

  el.dot.classList.toggle('on', enabled);
  renderCountdown();
}

function disableForNonClaude() {
  el.controls.classList.add('disabled');
  el.dot.classList.add('warn');
  el.notice.hidden = false;
  el.notice.textContent = 'Open a claude.ai chat tab, then reopen this popup to turn the timer on for it.';
}

async function refreshState() {
  if (currentTabId === null) return;
  const res = await send({ type: 'getState', tabId: currentTabId });
  if (res && res.ok) applyState(res.state);
}

async function init() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !Number.isInteger(tab.id)) {
    disableForNonClaude();
    return;
  }
  currentTabId = tab.id;

  // host_permissions for claude.ai means tab.url is populated for claude.ai
  // tabs; for anything else it will be undefined or non-matching.
  if (!tab.url || !CLAUDE_URL_RE.test(tab.url)) {
    disableForNonClaude();
    return;
  }

  await refreshState();

  // Live countdown ticker.
  countdownTimer = setInterval(renderCountdown, 1000);

  // React to background updates (pokes firing, status changes) while the popup
  // is open.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    const key = STORAGE_PREFIX + currentTabId;
    if (changes[key] && changes[key].newValue) applyState(changes[key].newValue);
  });

  // ── Wire controls ─────────────────────────────────────────────────────────
  el.enabled.addEventListener('change', async () => {
    const res = await send({ type: 'setEnabled', tabId: currentTabId, enabled: el.enabled.checked });
    if (res && res.ok) applyState(res.state);
  });

  const pushConfig = async () => {
    let interval = parseInt(el.interval.value, 10);
    if (!Number.isFinite(interval) || interval < 1) interval = 1;
    const res = await send({
      type: 'setConfig',
      tabId: currentTabId,
      intervalMinutes: interval,
      message: el.message.value,
    });
    if (res && res.ok) applyState(res.state);
  };

  // Save config on change/blur (not on every keystroke, to avoid churn).
  el.interval.addEventListener('change', pushConfig);
  el.message.addEventListener('change', pushConfig);
  el.message.addEventListener('blur', pushConfig);

  el.pokeNow.addEventListener('click', async () => {
    el.pokeNow.disabled = true;
    el.pokeNow.textContent = 'Poking…';
    try {
      const res = await send({ type: 'pokeNow', tabId: currentTabId });
      if (res && res.ok && res.state) applyState(res.state);
    } finally {
      el.pokeNow.disabled = false;
      el.pokeNow.textContent = 'Poke now';
    }
  });
}

window.addEventListener('unload', () => {
  if (countdownTimer) clearInterval(countdownTimer);
});

init();
