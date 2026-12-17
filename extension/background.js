// MV2 persistent background page: an MV3 event page would be suspended and drop the sockets.
// Each Claude session's server takes the first free port in this range; we keep a socket to every one.
const BASE_PORT = 8765; // the smoke test rewrites this line to stay off the real ports
const PORTS = Array.from({ length: 10 }, (_, i) => BASE_PORT + i);
const sockets = new Map();

function connect(port) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  ws.onopen = () => (sockets.set(port, ws), updateBadge());
  ws.onmessage = async (e) => {
    const { id, tool, args } = JSON.parse(e.data);
    try {
      if (!tools[tool]) throw new Error(`Unknown tool ${tool}`);
      ws.send(JSON.stringify({ id, result: await tools[tool](args || {}) }));
    } catch (err) {
      ws.send(JSON.stringify({ id, error: String(err?.message || err) }));
    }
  };
  ws.onclose = () => {
    if (sockets.get(port) === ws) sockets.delete(port), updateBadge();
    setTimeout(() => connect(port), 3000);
  };
}
PORTS.forEach(connect);

function updateBadge() {
  const n = sockets.size;
  browser.browserAction.setBadgeText({ text: n ? String(n) : "" });
  browser.browserAction.setBadgeBackgroundColor({ color: "#2e7d32" });
  browser.browserAction.setTitle({ title: n ? `Foxglove: ${n} Claude session${n > 1 ? "s" : ""} connected` : "Foxglove: no Claude session connected" });
}
updateBadge();

// ---- network log: recorded in memory only while a Claude session is connected ----
const net = new Map();
function logRequest(d, extra) {
  if (d.tabId < 0 || !sockets.size) return;
  const list = net.get(d.tabId) || [];
  list.push({ t: Date.now(), method: d.method, url: d.url, type: d.type, ...extra });
  if (list.length > 500) list.shift();
  net.set(d.tabId, list);
}
browser.webRequest.onCompleted.addListener((d) => logRequest(d, { status: d.statusCode }), { urls: ["<all_urls>"] });
browser.webRequest.onErrorOccurred.addListener((d) => logRequest(d, { error: d.error }), { urls: ["<all_urls>"] });
browser.tabs.onRemoved.addListener((id) => net.delete(id));

// ---- helpers ----
async function tabOf(tabId) {
  if (tabId != null) return tabId;
  const [t] = await browser.tabs.query({ active: true, lastFocusedWindow: true });
  if (!t) throw new Error("No active tab");
  return t.id;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Runs action (returns a tab id) and waits for the page load it started to finish.
async function loadAfter(action, ms = 15000) {
  const loading = new Set();
  const onUpd = (id, info) => info.status === "loading" && loading.add(id);
  browser.tabs.onUpdated.addListener(onUpd);
  try {
    const id = await action();
    const start = Date.now();
    while (Date.now() - start < ms) {
      await sleep(100);
      const t = await browser.tabs.get(id);
      if (t.status !== "complete" || t.url === "about:blank") continue; // new tabs sit on about:blank first
      // no "loading" within 1s means the action didn't start a page load (e.g. a hash change)
      if (loading.has(id) || Date.now() - start > 1000) break;
    }
    return info(id);
  } finally {
    browser.tabs.onUpdated.removeListener(onUpd);
  }
}

// Shared helpers prepended to every injected function.
const PRELUDE = `const byRef = ${byRef}; const target = ${target}; const label = ${label};`;

// Runs fn in the page's content-script context; fn must only use its args and the PRELUDE helpers.
async function inPage(tabId, fn, ...args) {
  // Wrapped in a function: injected scripts share one global scope per page, so top-level consts would clash.
  const [r] = await browser.tabs.executeScript(tabId, { code: `(() => { ${PRELUDE} return (${fn})(...${JSON.stringify(args)}); })()` });
  return r;
}

// content.js is declared for every page, but pages opened before the extension loaded don't have it.
async function ensureContent(tabId) {
  const [has] = await browser.tabs.executeScript(tabId, { code: "typeof __foxglove !== 'undefined'" });
  if (!has) await browser.tabs.executeScript(tabId, { file: "content.js" });
}

const info = async (id) => {
  const t = await browser.tabs.get(id);
  return { tabId: t.id, url: t.url, title: t.title };
};

const filterLines = (lines, pattern) => {
  if (!pattern) return lines;
  const re = new RegExp(pattern, "i");
  return lines.filter((l) => re.test(l));
};

// ---- tools ----
const tools = {
  async tabs_list() {
    const tabs = await browser.tabs.query({});
    return tabs.map((t) => ({ tabId: t.id, windowId: t.windowId, active: t.active, title: t.title, url: t.url }));
  },

  async tab_create({ url }) {
    if (!url) return info((await browser.tabs.create({})).id);
    return loadAfter(async () => (await browser.tabs.create({ url })).id);
  },

  async tab_close({ tabId }) {
    await browser.tabs.remove(tabId);
    return "closed";
  },

  async tab_activate({ tabId }) {
    const t = await browser.tabs.update(tabId, { active: true });
    await browser.windows.update(t.windowId, { focused: true });
    return info(tabId);
  },

  async navigate({ tabId, url }) {
    const id = await tabOf(tabId);
    return loadAfter(async () => {
      if (url === "back") await browser.tabs.goBack(id);
      else if (url === "forward") await browser.tabs.goForward(id);
      else if (url === "reload") await browser.tabs.reload(id);
      else await browser.tabs.update(id, { url });
      return id;
    });
  },

  async screenshot({ tabId, fullPage = false }) {
    const id = await tabOf(tabId);
    const opts = { format: "jpeg", quality: 80, scale: 1 }; // scale 1 = CSS pixels, matching click(x, y)
    if (fullPage) {
      const [width, height] = await inPage(id, () => [document.documentElement.scrollWidth, document.documentElement.scrollHeight]);
      opts.rect = { x: 0, y: 0, width, height: Math.min(height, 10000) };
    }
    return browser.tabs.captureTab(id, opts);
  },

  async resize_window({ tabId, width, height }) {
    const t = await browser.tabs.get(await tabOf(tabId));
    const w = await browser.windows.update(t.windowId, { state: "normal", width, height });
    return { windowId: w.id, width: w.width, height: w.height };
  },

  async read_page({ tabId, maxChars = 8000 }) {
    return inPage(await tabOf(tabId), readPage, maxChars, null);
  },

  async find({ tabId, query }) {
    return inPage(await tabOf(tabId), readPage, 0, query);
  },

  async click({ tabId, ref, x, y }) {
    return inPage(await tabOf(tabId), clickEl, ref ?? null, x, y);
  },

  async hover({ tabId, ref, x, y }) {
    return inPage(await tabOf(tabId), hoverEl, ref ?? null, x, y);
  },

  async type({ tabId, ref, text, clear = true, submit = false }) {
    return inPage(await tabOf(tabId), typeInto, ref, text, clear, submit);
  },

  async press_key({ tabId, key, ref }) {
    return inPage(await tabOf(tabId), pressKey, key, ref ?? null);
  },

  async upload_file({ tabId, ref, files }) {
    return inPage(await tabOf(tabId), uploadFiles, ref, files);
  },

  async scroll({ tabId, dy = 600, ref }) {
    return inPage(await tabOf(tabId), scrollPage, dy, ref ?? null);
  },

  async wait_for({ tabId, text, selector, gone = false, timeoutMs = 10000 }) {
    return inPage(await tabOf(tabId), waitFor, text ?? null, selector ?? null, gone, timeoutMs);
  },

  async handle_dialogs({ tabId, accept = true, promptText = "" }) {
    const id = await tabOf(tabId);
    await ensureContent(id);
    const [r] = await browser.tabs.executeScript(id, { code: `__foxglove.handleDialogs(${JSON.stringify(accept)}, ${JSON.stringify(promptText)})` });
    return r;
  },

  async read_console({ tabId, pattern, clear = false }) {
    const id = await tabOf(tabId);
    await ensureContent(id);
    const [logs] = await browser.tabs.executeScript(id, { code: `__foxglove.startConsole(); __foxglove.take(${JSON.stringify(clear)})` });
    const lines = filterLines(logs.map((l) => `${new Date(l.t).toISOString().slice(11, 23)} [${l.level}] ${l.text}`), pattern);
    return lines.length ? lines.join("\n") : "No messages yet. Console capture starts on the first read_console call for a page; page errors are captured from load.";
  },

  async read_network({ tabId, pattern, clear = false }) {
    const id = await tabOf(tabId);
    const list = net.get(id) || [];
    if (clear) net.delete(id);
    const lines = filterLines(list.map((r) => `${r.status ?? "ERR"} ${r.method} ${r.type} ${r.url}${r.error ? ` (${r.error})` : ""}`), pattern);
    return lines.length ? lines.join("\n") : "No requests recorded (requests are only recorded while a Claude session is connected).";
  },

  async run_js({ tabId, code }) {
    const [r] = await browser.tabs.executeScript(await tabOf(tabId), { code });
    return r;
  },
};

// ---- functions below are injected into pages (see PRELUDE / inPage) ----

function byRef(ref) {
  const el = document.querySelector(`[data-mcp-ref="${CSS.escape(String(ref))}"]`);
  if (!el) throw new Error(`No element with ref ${ref}; call read_page again`);
  return el;
}

function target(ref, x, y) {
  if (ref != null) {
    const el = byRef(ref);
    el.scrollIntoView({ block: "center" });
    return el;
  }
  const el = document.elementFromPoint(x, y);
  if (!el) throw new Error(`Nothing at (${x},${y})`);
  return el;
}

function label(el) {
  const value = el.type === "password" ? "" : el.value; // never hand password contents to the model
  return (el.getAttribute("aria-label") || el.innerText || value || el.placeholder || el.title || el.alt || el.name || el.id || "")
    .trim().replace(/\s+/g, " ").slice(0, 80);
}

function readPage(maxChars, query) {
  const SEL =
    'a[href],button,input,select,textarea,summary,label,[role=button],[role=link],[role=checkbox],[role=radio],[role=tab],[role=menuitem],[role=option],[role=switch],[contenteditable=""],[contenteditable=true],[onclick],[tabindex]:not([tabindex="-1"])';
  document.querySelectorAll("[data-mcp-ref]").forEach((e) => e.removeAttribute("data-mcp-ref"));
  const q = query?.toLowerCase();
  const lines = [];
  let n = 0;
  for (const el of document.querySelectorAll(SEL)) {
    const r = el.getBoundingClientRect();
    const isFile = el.type === "file"; // file inputs are usually hidden behind a styled button
    if (!isFile && (!r.width || !r.height || getComputedStyle(el).visibility === "hidden")) continue;
    if (el.tagName === "LABEL" && !el.control) continue;
    const text = label(el);
    if (q && !text.toLowerCase().includes(q)) continue;
    if (n >= 400) { lines.push("... more elements omitted"); break; }
    const ref = String(++n);
    el.setAttribute("data-mcp-ref", ref);
    const kind = el.tagName.toLowerCase() + (el.type ? `[${el.type}]` : el.getAttribute("role") ? `[${el.getAttribute("role")}]` : "");
    const state = (el.checked ? " checked" : "") + (el.disabled ? " disabled" : "");
    const where = isFile && !r.width ? "(hidden)" : `@(${Math.round(r.x + r.width / 2)},${Math.round(r.y + r.height / 2)})${r.bottom < 0 || r.top > innerHeight ? " (offscreen)" : ""}`;
    lines.push(`[${ref}] ${kind} "${text}"${state} ${where}`);
  }
  if (q) return lines.length ? lines.join("\n") : `No interactive element matching "${query}"`;
  const body = (document.body?.innerText || "").slice(0, maxChars);
  return `URL: ${location.href}\nTitle: ${document.title}\nViewport: ${innerWidth}x${innerHeight}, scrollY ${Math.round(scrollY)}\n\n--- Interactive elements ---\n${lines.join("\n")}\n\n--- Text ---\n${body}`;
}

function clickEl(ref, x, y) {
  const el = target(ref, x, y);
  const r = el.getBoundingClientRect();
  const opts = { bubbles: true, cancelable: true, view: window, clientX: r.x + r.width / 2, clientY: r.y + r.height / 2 };
  for (const t of ["pointerdown", "mousedown", "pointerup", "mouseup"]) el.dispatchEvent(new MouseEvent(t, opts));
  el.focus?.();
  el.click();
  return `clicked <${el.tagName.toLowerCase()}> ${label(el)}`;
}

function hoverEl(ref, x, y) {
  const el = target(ref, x, y);
  const r = el.getBoundingClientRect();
  const opts = { view: window, clientX: r.x + r.width / 2, clientY: r.y + r.height / 2 };
  for (const t of ["pointerover", "pointerenter", "mouseover", "mouseenter", "pointermove", "mousemove"])
    el.dispatchEvent(new MouseEvent(t, { ...opts, bubbles: !t.endsWith("enter"), cancelable: true }));
  return `hovering <${el.tagName.toLowerCase()}> ${label(el)}`;
}

function typeInto(ref, text, clear, submit) {
  const el = byRef(ref);
  el.scrollIntoView({ block: "center" });
  el.focus();
  if (el.isContentEditable) {
    if (clear) document.execCommand("selectAll");
    document.execCommand("insertText", false, text);
  } else if (el instanceof HTMLSelectElement) {
    const opt = [...el.options].find((o) => o.value === text || o.text.trim() === text);
    if (!opt) throw new Error(`No option "${text}"; options: ${[...el.options].map((o) => o.text.trim()).join(", ")}`);
    el.value = opt.value;
  } else {
    // Content scripts see the native value setter, which also gets React to notice the change.
    el.value = clear ? text : el.value + text;
  }
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  if (submit && el.form) el.form.requestSubmit();
  else if (submit) // no form: synthetic Enter for sites that listen for it themselves
    for (const t of ["keydown", "keypress", "keyup"])
      el.dispatchEvent(new KeyboardEvent(t, { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true }));
  return `typed into <${el.tagName.toLowerCase()}>${submit ? " and submitted" : ""}`;
}

function pressKey(combo, ref) {
  const parts = combo.split("+");
  const raw = parts.pop();
  const mods = new Set(parts.map((p) => p.toLowerCase()));
  const NAMES = { enter: "Enter", return: "Enter", tab: "Tab", escape: "Escape", esc: "Escape", space: " ", backspace: "Backspace", delete: "Delete",
    up: "ArrowUp", down: "ArrowDown", left: "ArrowLeft", right: "ArrowRight", arrowup: "ArrowUp", arrowdown: "ArrowDown", arrowleft: "ArrowLeft",
    arrowright: "ArrowRight", home: "Home", end: "End", pageup: "PageUp", pagedown: "PageDown" };
  const key = NAMES[raw.toLowerCase()] || raw;
  const CODES = { Enter: 13, Tab: 9, Escape: 27, " ": 32, Backspace: 8, Delete: 46, ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39, Home: 36, End: 35, PageUp: 33, PageDown: 34 };
  const keyCode = CODES[key] ?? key.toUpperCase().charCodeAt(0);
  const el = ref != null ? byRef(ref) : document.activeElement || document.body;
  if (ref != null) el.focus();
  const init = { key, keyCode, which: keyCode, bubbles: true, cancelable: true,
    ctrlKey: mods.has("ctrl") || mods.has("control"), shiftKey: mods.has("shift"), altKey: mods.has("alt"), metaKey: mods.has("meta") || mods.has("cmd") };
  const notCancelled = el.dispatchEvent(new KeyboardEvent("keydown", init));
  if (key.length === 1 || key === "Enter") el.dispatchEvent(new KeyboardEvent("keypress", init));
  el.dispatchEvent(new KeyboardEvent("keyup", init));
  if (!notCancelled) return `pressed ${combo} (page handled it)`;

  // Synthetic key events don't trigger browser defaults, so emulate the common ones.
  const isText = el.matches?.("input:not([type=checkbox]):not([type=radio]):not([type=button]):not([type=submit]), textarea");
  if (key === "Tab") {
    const all = [...document.querySelectorAll('a[href],button,input,select,textarea,summary,[contenteditable=""],[contenteditable=true],[tabindex]:not([tabindex="-1"])')]
      .filter((e) => !e.disabled && e.getClientRects().length && e.type !== "hidden");
    const next = all[(all.indexOf(el) + (init.shiftKey ? -1 : 1) + all.length) % all.length];
    next?.focus();
    return `pressed ${combo}; focus on <${next?.tagName.toLowerCase()}> ${next ? label(next) : ""}`;
  }
  if (key === "Enter" && isText && el.form && el.tagName === "INPUT") el.form.requestSubmit();
  else if ((key === "Enter" || key === " ") && el.matches?.("a[href],button,summary,input[type=checkbox],input[type=radio],input[type=submit],[role=button]")) el.click();
  else if (init.ctrlKey && key.toLowerCase() === "a" && isText) el.select();
  else if (key === "Backspace" && isText) {
    const s = el.selectionStart, e = el.selectionEnd;
    el.setRangeText("", s === e ? Math.max(0, s - 1) : s, e, "end");
    el.dispatchEvent(new Event("input", { bubbles: true }));
  } else if (el instanceof HTMLSelectElement && (key === "ArrowDown" || key === "ArrowUp")) {
    el.selectedIndex = Math.min(el.options.length - 1, Math.max(0, el.selectedIndex + (key === "ArrowDown" ? 1 : -1)));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  } else if (!isText && ["ArrowDown", "ArrowUp", "PageDown", "PageUp", "Home", "End", " "].includes(key)) {
    const dy = { ArrowDown: 40, ArrowUp: -40, PageDown: innerHeight * 0.9, " ": innerHeight * 0.9, PageUp: -innerHeight * 0.9 }[key];
    if (key === "Home") scrollTo(0, 0);
    else if (key === "End") scrollTo(0, document.documentElement.scrollHeight);
    else scrollBy(0, dy);
  } else if (key === "Escape") el.blur?.();
  return `pressed ${combo}`;
}

function uploadFiles(ref, files) {
  const el = byRef(ref);
  // Built with the page's own constructors: page handlers can't read a DataTransfer made in the content-script sandbox.
  const W = window.wrappedJSObject;
  const dt = new W.DataTransfer();
  for (const f of files) {
    const bytes = Uint8Array.from(atob(f.data), (c) => c.charCodeAt(0));
    dt.items.add(new W.File(cloneInto([bytes], window), f.name, cloneInto({ type: f.type }, window)));
  }
  if (el instanceof HTMLInputElement && el.type === "file") {
    el.files = dt.files;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return `attached ${files.length} file(s) to <input type=file>`;
  }
  // Not a file input: treat it as a drag-and-drop zone.
  el.scrollIntoView({ block: "center" });
  for (const t of ["dragenter", "dragover", "drop"])
    el.dispatchEvent(new W.DragEvent(t, cloneInto({ bubbles: true, cancelable: true, dataTransfer: dt }, window, { wrapReflectors: true })));
  return `dropped ${files.length} file(s) on <${el.tagName.toLowerCase()}>`;
}

function scrollPage(dy, ref) {
  if (ref != null) byRef(ref).scrollIntoView({ block: "center" });
  else scrollBy(0, dy);
  return `scrollY ${Math.round(scrollY)} of ${document.documentElement.scrollHeight - innerHeight}`;
}

async function waitFor(text, selector, gone, timeoutMs) {
  const start = Date.now();
  const found = () => (selector ? !!document.querySelector(selector) : (document.body?.innerText || "").includes(text));
  while (Date.now() - start < timeoutMs) {
    if (found() !== gone) return `${gone ? "gone" : "found"} after ${Date.now() - start}ms`;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${selector || JSON.stringify(text)} to ${gone ? "disappear" : "appear"}`);
}
