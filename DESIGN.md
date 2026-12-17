# Foxglove: System Design

How Foxglove is built, what was chosen at each step, and why.

## The problem

An AI agent (Claude Code) runs as a process on your machine. Your browser runs as another process, with your logins in it. The agent speaks **MCP** (Model Context Protocol), a JSON-RPC protocol where a client calls "tools" on a server. The browser speaks none of that. Foxglove is the bridge, and it has to:

1. expose browser actions as MCP tools,
2. get those calls into your real Firefox profile (not a fresh, logged-out one),
3. run code inside web pages to read and interact with them,
4. do all of this without letting arbitrary websites take control.

## Architecture

```
┌─────────────┐  stdio (JSON-RPC)  ┌────────────┐  WebSocket   ┌──────────────────────┐  executeScript  ┌──────────┐
│ Claude Code │ ─────────────────> │ server.js  │ <─────────── │ background.js        │ ──────────────> │ web page │
│ (MCP client)│ <───────────────── │ (MCP server│ ───────────> │ (extension, privileged│ <────────────── │ (content │
└─────────────┘                    │  + WS host)│  127.0.0.1   │  browser APIs)        │    results      │  script) │
                                   └────────────┘  :8765-8774  └──────────────────────┘                  └──────────┘
```

Three processes and contexts, each with different powers:

| Piece | Runs in | Can | Can't |
|---|---|---|---|
| `server.js` | Node.js | Talk MCP over stdio, read local files, open sockets | Touch the browser |
| `background.js` | Firefox extension background page | Use privileged APIs: tabs, screenshots, network events, inject scripts | Touch page DOM directly |
| Injected functions + `content.js` | Each web page (content-script sandbox) | Read and change the DOM, dispatch events | Use most browser APIs |

Every tool call goes down this chain and the result comes back up. A request looks like `{id, tool, args}` and the reply is `{id, result}` or `{id, error}`.

## Decisions

### 1. Extension + local server (not WebDriver, not Playwright)

**Options considered**
- **Playwright MCP.** It already exists and supports Firefox, but it launches its *own* browser with an empty profile. You'd lose your logins, which is the point of the project.
- **WebDriver BiDi** (Firefox's built-in remote protocol). It can drive a real profile, but only if Firefox was *started* with `--remote-debugging-port`. That's friction every time, and it exposes a powerful debugging port.
- **An extension plus a local server** (chosen). The extension lives in your everyday Firefox, so it has your sessions. The server is a thin translator.

**Why:** it's the only option that works with the browser you already have open, with no special launch flags. Claude in Chrome uses the same pattern.

### 2. The bridge is a WebSocket (not native messaging)

Firefox extensions have an official way to talk to local programs: **native messaging**. Firefox launches a registered executable and talks to it over stdin/stdout.

**Why not native messaging:**
- On Windows it needs a registry key and a JSON manifest pointing to an executable. That's more install steps and more ways to break.
- Firefox would *launch* the host process. But our process is already launched, by Claude Code over stdio. Two parents for one process doesn't work. You'd need a third relay process.

**Why a WebSocket:** the MCP server just listens on `127.0.0.1`, and the extension connects as a client. It's simple, debuggable, and has no registry entries.

**The tradeoff:** any local program could also connect to that port. See *Security* below for how that's handled.

**Direction matters:** the *extension* is the client and the *server* listens. Browsers can open WebSocket connections out but can't accept them in, so this is the only direction that works.

### 3. Manifest V2 with a persistent background page

Firefox supports both Manifest V2 and V3. In MV3, the background script is an **event page** that Firefox suspends when idle, which would drop the WebSocket. MV2's persistent background page stays alive, so the socket stays open.

**Tradeoff:** MV2 is the older format. Firefox (unlike Chrome) has said it will keep supporting it, so this is a safe bet for now.

### 4. One port per Claude session (8765–8774)

Each MCP server is a separate process, one per Claude Code session. Two processes can't listen on the same port.

**Options**
- One port, so a second session fails. That's how 0.1.0 worked.
- A broker process that sessions share. More moving parts, and it needs a lifecycle (who starts it, who kills it?).
- **A port range** (chosen). Each server takes the first free port in 8765–8774. The extension keeps a socket to every port and reconnects every 3 seconds.

**Why:** no extra process, no coordination. Up to 10 sessions. The badge on the toolbar icon shows how many are connected.

### 5. Elements are addressed by "refs," not CSS selectors

`read_page` walks the DOM, finds interactive elements, and stamps each with `data-mcp-ref="12"`. Then it returns a compact list:

```
[12] button "Sign in" @(340,220)
```

`click`, `type` and the other actions take `ref: "12"`.

**Why:**
- Language models are bad at writing robust CSS selectors for pages they've only seen as text.
- Numbers are short. Short means fewer tokens, which matters when a page has 300 buttons.
- The coordinates let the model cross-check against a screenshot.

**Tradeoff:** refs go stale when the page re-renders. The error message says "call read_page again," which the model handles fine.

### 6. Injected functions are serialized source code

`tabs.executeScript` takes a **string of code**. So each page function (`clickEl`, `typeInto`…) is written as a normal function in `background.js`, then turned back into source with `${fn}` and called with JSON arguments:

```js
`(() => { ${PRELUDE} return (${fn})(...${JSON.stringify(args)}); })()`
```

Two details worth knowing:
- **PRELUDE** carries shared helpers (`byRef`, `target`, `label`) into every injection, because a serialized function can't see variables from the file it came from.
- **The IIFE wrapper is required.** All injected scripts on a page share one global scope, so a second top-level `const byRef` would throw "redeclaration of const." The smoke test caught this bug.

### 7. Content-script sandbox and "Xray vision"

Injected code runs in Firefox's **content-script sandbox**. It sees the real DOM, but through *Xray wrappers*: it sees native DOM properties and not the page's own JavaScript modifications. This has consequences that show up all over the code:

- **Typing into React inputs just works.** React tracks input values by hooking the `value` setter on the page side. Setting `el.value` from the sandbox goes through the native setter, so React sees a change it didn't make and fires `onChange`. On Chrome you need a trick for this.
- **Page globals need `window.wrappedJSObject`.** That's how `read_console` wraps the page's `console`, and how `handle_dialogs` replaces `alert` and `confirm`.
- **Objects handed to the page must be made by the page.** A drag-and-drop `DataTransfer` created in the sandbox is invisible to page handlers. So `upload_file` builds the `File`, `DataTransfer` and `DragEvent` with the page's own constructors, using `cloneInto` and `exportFunction`. The test caught this one too: file inputs worked while drops silently failed.

### 8. Synthetic input (and emulating what it doesn't do)

Clicks and keys are `dispatchEvent` calls, so `event.isTrusted` is `false`. The browser deliberately does *not* run default actions for untrusted events: a synthetic Tab doesn't move focus, and a synthetic Enter doesn't submit forms.

**Choice:** `press_key` dispatches the events, then, if the page didn't call `preventDefault()`, **emulates the default action** for the common keys: Tab focuses the next element, Enter submits or clicks, Space toggles, arrows scroll or change a select, Backspace deletes, ctrl+a selects.

**Why not real input?** Real OS-level input would need a native helper that moves your actual mouse. That's invasive and fragile. Synthetic events cover nearly all sites.

**Known limit:** anything that requires a genuine user gesture (native file picker, fullscreen) won't work. That's also why `upload_file` sets `input.files` directly instead of opening the picker.

### 9. "Wait until loaded" is harder than it looks

Every tab has a `status` that is `loading` or `complete`. The naive approach, waiting for `complete`, breaks two ways:
- A brand-new tab is briefly `complete` on `about:blank` *before* your URL starts loading. The first version returned too early because of this, and the test caught it.
- An in-page change (like `#section`) never goes to `loading` at all, so waiting for a full load would hang.

**Solution (`loadAfter`):** start listening for `loading` events *before* the action. After it, poll until the tab is `complete`, not on `about:blank`, and either a `loading` was seen or 1 second passed with none, meaning there was no page load to wait for.

### 10. Privacy-respecting defaults

- **Network log:** recorded only while a Claude session is connected, in memory only, capped at 500 requests per tab.
- **Console capture:** off until the first `read_console` on a page. Wrapping `console` makes DevTools show `content.js` as the source of every log line, which would annoy you during normal browsing. Page *errors* are captured from load, using event listeners that don't affect DevTools.
- **Passwords:** `read_page` never includes a password field's value.

## Security model

**Threat: a malicious website tries to control your browser.** A page can open `ws://127.0.0.1:8765` too. But browsers attach an `Origin` header to WebSocket handshakes that pages can't forge, and the server only accepts `moz-extension://` origins. Pages get rejected at the handshake.

**Threat: a malicious local program.** It could listen on 8765 before Foxglove does and send commands to the extension. This isn't defended against: a program already running as your user can read your browser profile directly anyway. That's a deliberate scope decision.

**Trust boundary:** the connected Claude session has your full browser access. Claude Code's own per-tool permission prompts are the human-in-the-loop layer, so Foxglove doesn't add its own.

## Testing strategy

`npm test` runs one **end-to-end** test instead of unit tests, because nearly every bug here lives *between* layers: sandbox rules, timing, Firefox quirks. Mocks would hide exactly those.

1. Start a local HTTP server with a test page full of buttons, forms, a file input, a drop zone and delayed content.
2. Start **two** real MCP clients (each spawns `server.js`), which also tests multi-session.
3. Launch a throwaway Firefox profile with the extension (`web-ext`).
4. Call every tool and assert on visible effects in the page.

**Isolation:** the test copies the extension and rewrites its port base to 18765, and passes `FOXGLOVE_PORT=18765` to the servers. Without this, a Foxglove installed in your real Firefox would join the test's servers and the test would click around in *your* browser.

**Cleanup:** on Windows, `firefox.exe` is a launcher that starts the real browser and exits. `web-ext` kills the launcher and leaves the browser running. The test finds the real process by its unique `-start-debugger-server <port>` argument and kills that.

## Shipping

- **Signing:** regular Firefox only installs Mozilla-signed extensions. `npm run sign` uploads to addons.mozilla.org on the **unlisted** channel: automated validation, signed in seconds, no public listing. Keys live in `.env` (git-ignored).
- **Releases:** the signed `.xpi` is attached to a GitHub release, so users never need developer mode.

## Concepts to study

- **MCP / JSON-RPC over stdio:** how a parent process and child talk through pipes.
- **WebSocket handshake and the `Origin` header:** why browsers send it and why it's a security boundary.
- **Browser extension architecture:** background vs content scripts, permissions, MV2 vs MV3 lifecycles.
- **Xray vision / compartments:** Firefox's isolation between privileged and page JavaScript.
- **Trusted vs untrusted events:** why `isTrusted` exists and what browsers refuse to do for scripts.
- **Race conditions in async state:** the `about:blank` load bug is a textbook "check-then-act" race.
- **End-to-end vs unit testing:** when integration bugs make mocks useless.
