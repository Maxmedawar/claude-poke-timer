# Claude Poke Timer

A tiny, self-contained Chrome (MV3) extension that sends a configurable "poke"
message into a **claude.ai** chat box on a fixed timer — e.g. every 10 minutes —
so a conversation keeps moving without you having to type into it yourself.

That's the whole thing. Turn it on for a tab, pick an interval and a message,
and it types + sends that message on schedule.

## Why this is its own project (and not part of Tandem / cloud-code-mcp)

This repo is **deliberately separate** from the Tandem Bridge / `cloud-code-mcp`
work. That's an intentional call:

- **No backend.** No Cloudflare Worker, no relay, no pairing codes.
- **No Claude Code dependency.** It does not need a Claude Code session to exist,
  a Stop hook, or any MCP server. It never talks to Claude Code at all.
- **No secrets.** There is no token, key, or credential anywhere in this project,
  which is why the `.gitignore` is boring and there's nothing sensitive to leak.

The *only* thing it borrows from the Tandem work is the **proven send mechanism**
for claude.ai's composer: a MAIN-world paste (`ClipboardEvent` + `DataTransfer`)
followed by a synthetic Enter. Nothing else is shared.

If you want the full remote-control / Claude Code bridge, that's the other
project. This one is just a dumb, reliable timer that pokes a chat box.

## How it works

- A **background service worker** runs the timer with
  [`chrome.alarms`](https://developer.chrome.com/docs/extensions/reference/api/alarms)
  — **not** `setInterval`. MV3 service workers get suspended after ~30 seconds of
  inactivity, which would kill a `setInterval`; `chrome.alarms` is the durable
  primitive that wakes the worker back up on schedule.
- On each tick it uses `chrome.scripting.executeScript({ world: 'MAIN' })` to run
  a small function **inside the page's own JS context**, so the paste and Enter
  events reach claude.ai's own listeners. No persistent content script is
  injected.
- Before sending it checks whether claude.ai is **mid-generation** (a visible
  Stop button). If it is, it **skips that cycle** rather than interrupting.
- If you already have a **draft typed in the box**, it also skips — it will never
  clear, delete, or overwrite text you put there.

### Permissions (kept minimal)

| Permission | Why |
|---|---|
| `scripting` | Inject the paste+Enter into the tab on each tick |
| `alarms` | The durable timer |
| `storage` | Remember per-tab on/off, interval, message, counters |
| `host_permissions: https://claude.ai/*` | Scope injection + tab-URL reads to claude.ai only |

No `tabs`, no `activeTab`, no `<all_urls>`.

## Install (load unpacked)

1. Clone this repo:
   ```bash
   git clone https://github.com/Maxmedawar/claude-poke-timer.git
   ```
2. Open `chrome://extensions` in Chrome.
3. Toggle **Developer mode** on (top-right).
4. Click **Load unpacked** and select the `claude-poke-timer` folder.
5. Pin the extension if you like (puzzle-piece icon → pin).

## Usage

1. Open a **claude.ai** chat in a tab.
2. Click the extension icon to open the popup.
3. Set the **interval** (minutes, minimum 1, default 10) and the **message**
   (default `check in`).
4. Flip **Poke this tab** on.

That's it. The popup shows a live countdown to the next poke, the last-poke time,
a running poke count, and the last status (sent / skipped-because-generating /
skipped-because-draft / etc.). Use **Poke now** to fire one immediately (handy for
testing).

Settings are stored **per tab** for the current browser session. If you close the
tab (or restart the browser and tab IDs change), just reopen the popup on a
claude.ai tab and turn it on again.

## Notes & limits

- The timer targets **one specific tab**. Open the popup on the tab you want to
  poke.
- Minimum interval is **1 minute** (Chrome's alarm floor for packed extensions).
- It sends plain **Enter** to submit, so it assumes the standard claude.ai
  composer where Enter sends and Shift+Enter makes a newline.
- If claude.ai changes its composer markup, the "lowest visible
  `[contenteditable="true"]`" heuristic may need a tweak.

## Files

```
manifest.json   MV3 manifest, minimal permissions
background.js   Service worker: alarms + MAIN-world paste/Enter send
popup.html      Popup markup
popup.css       Popup styling
popup.js        Popup logic (thin client over the service worker)
```
