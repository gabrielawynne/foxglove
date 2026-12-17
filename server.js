#!/usr/bin/env node
// Foxglove MCP server (stdio). Relays tool calls to the Firefox extension over a localhost WebSocket.
import { readFile, stat } from "node:fs/promises";
import { basename, extname, resolve } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { WebSocketServer } from "ws";
import { z } from "zod";

// Each Claude session takes the first free port; the extension connects to all of them. Keep in sync with extension/background.js.
const BASE_PORT = Number(process.env.FOXGLOVE_PORT) || 8765;
const PORTS = Array.from({ length: 10 }, (_, i) => BASE_PORT + i);
let ext = null;
let listenError = null;
let nextId = 1;
const pending = new Map();

function listen(port) {
  return new Promise((ok, fail) => {
    const wss = new WebSocketServer({
      host: "127.0.0.1",
      port,
      // Only extensions may connect; web pages cannot forge a moz-extension:// Origin.
      verifyClient: ({ origin }) => typeof origin === "string" && origin.startsWith("moz-extension://"),
    });
    wss.once("listening", () => ok(wss));
    wss.once("error", fail);
  });
}

async function start() {
  for (const port of PORTS) {
    try {
      return await listen(port);
    } catch (e) {
      if (e.code !== "EADDRINUSE") throw e;
    }
  }
  throw new Error(`ports ${PORTS[0]}-${PORTS.at(-1)} are all in use (too many Claude sessions)`);
}

start().then(
  (wss) =>
    wss.on("connection", (ws) => {
      ext?.close();
      ext = ws;
      ws.on("message", (data) => {
        const m = JSON.parse(data);
        const p = pending.get(m.id);
        if (!p) return;
        pending.delete(m.id);
        m.error ? p.reject(new Error(m.error)) : p.resolve(m.result);
      });
      ws.on("close", () => ext === ws && (ext = null));
    }),
  (e) => (listenError = e.message),
);

function call(tool, args, timeoutMs = 30000) {
  if (listenError) return Promise.reject(new Error(`foxglove: ${listenError}`));
  if (!ext) return Promise.reject(new Error("Firefox extension not connected. Is Firefox open with the Foxglove extension installed?"));
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => (pending.delete(id), reject(new Error(`${tool} timed out`))), timeoutMs);
    pending.set(id, {
      resolve: (v) => (clearTimeout(timer), resolve(v)),
      reject: (e) => (clearTimeout(timer), reject(e)),
    });
    ext.send(JSON.stringify({ id, tool, args }));
  });
}

const server = new McpServer({ name: "foxglove", version: "0.2.0" });
const asText = (v) => ({ content: [{ type: "text", text: typeof v === "string" ? v : JSON.stringify(v ?? null, null, 2) }] });
const asImage = (dataUrl) => ({ content: [{ type: "image", data: dataUrl.split(",")[1], mimeType: "image/jpeg" }] });

// prepare: optional async transform of the args before they go to the extension.
function tool(name, description, shape, { wrap = asText, prepare = async (a) => a, timeout = () => 30000 } = {}) {
  server.registerTool(name, { description, inputSchema: shape }, async (args) => {
    try {
      return wrap(await call(name, await prepare(args), timeout(args)));
    } catch (e) {
      return { content: [{ type: "text", text: e.message }], isError: true };
    }
  });
}

const MIME = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml",
  ".pdf": "application/pdf", ".txt": "text/plain", ".csv": "text/csv", ".json": "application/json", ".html": "text/html", ".zip": "application/zip",
  ".mp4": "video/mp4", ".webm": "video/webm", ".mp3": "audio/mpeg", ".wav": "audio/wav", ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document", ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};
const MAX_UPLOAD = 50 * 1024 * 1024;

async function loadFiles({ paths, ...rest }) {
  let total = 0;
  const files = [];
  for (const p of paths) {
    const full = resolve(p);
    total += (await stat(full)).size;
    if (total > MAX_UPLOAD) throw new Error(`Upload too large (limit ${MAX_UPLOAD / 1024 / 1024} MB total)`);
    files.push({ name: basename(full), type: MIME[extname(full).toLowerCase()] || "application/octet-stream", data: (await readFile(full)).toString("base64") });
  }
  return { ...rest, files };
}

const tabId = z.number().int().optional().describe("Tab id from tabs_list. Defaults to the active tab.");
const ref = z.string().describe('Element ref from the latest read_page or find, e.g. "12"');
const pattern = z.string().optional().describe("Only return lines matching this regex (case-insensitive)");
const clear = z.boolean().optional().describe("Clear the buffer after reading");

tool("tabs_list", "List all open Firefox tabs with ids, titles and URLs.", {});
tool("tab_create", "Open a new tab and wait for it to load.", { url: z.string().optional() });
tool("tab_close", "Close a tab.", { tabId: z.number().int() });
tool("tab_activate", "Switch to a tab and focus its window.", { tabId: z.number().int() });
tool("navigate", 'Load a URL in a tab and wait for it to finish. url may also be "back", "forward" or "reload".', { tabId, url: z.string() });
tool(
  "screenshot",
  "Screenshot a tab. Coordinates are CSS pixels; for the default viewport shot they match click(x, y).",
  { tabId, fullPage: z.boolean().optional().describe("Capture the whole page instead of the viewport (max 10000px tall)") },
  { wrap: asImage },
);
tool("resize_window", "Resize the browser window that holds a tab.", { tabId, width: z.number().int(), height: z.number().int() });
tool(
  "read_page",
  'Read a page: URL, numbered interactive elements ([ref] kind "label" @(x,y)) and visible text. Refs reset on every read_page/find call.',
  { tabId, maxChars: z.number().int().optional().describe("Max chars of page text (default 8000)") },
);
tool("find", "List only the interactive elements whose label contains the query (case-insensitive), with fresh refs.", { tabId, query: z.string() });
tool("click", "Click an element by ref (preferred) or at viewport coordinates x, y.", { tabId, ref: ref.optional(), x: z.number().optional(), y: z.number().optional() });
tool("hover", "Move the mouse over an element by ref or at x, y (fires mouseover/mouseenter/mousemove; CSS :hover does not apply).", {
  tabId,
  ref: ref.optional(),
  x: z.number().optional(),
  y: z.number().optional(),
});
tool("type", "Set the text of an input, textarea, contenteditable or select (option text or value).", {
  tabId,
  ref,
  text: z.string(),
  clear: z.boolean().optional().describe("Replace existing text (default true)"),
  submit: z.boolean().optional().describe("Submit the form / press Enter after typing"),
});
tool(
  "press_key",
  'Press a key or combo, e.g. "Enter", "Tab", "shift+Tab", "Escape", "ArrowDown", "ctrl+a", "Backspace". Sent to the focused element, or to ref after focusing it. Tab/Enter/Space/arrows/Backspace/ctrl+a behave like the real keys.',
  { tabId, key: z.string(), ref: ref.optional() },
);
tool(
  "upload_file",
  "Upload local files: attaches them to a file input (find it with read_page; it may be listed as hidden), or drops them onto a drag-and-drop area.",
  { tabId, ref, paths: z.array(z.string()).min(1).describe("Absolute paths of local files") },
  { prepare: loadFiles, timeout: () => 120000 },
);
tool("scroll", "Scroll the page by dy pixels (default 600; negative scrolls up), or scroll an element into view.", { tabId, dy: z.number().optional(), ref: ref.optional() });
tool(
  "wait_for",
  "Wait until text appears in the page (or a CSS selector matches), or with gone=true until it disappears.",
  {
    tabId,
    text: z.string().optional(),
    selector: z.string().optional(),
    gone: z.boolean().optional(),
    timeoutMs: z.number().int().optional().describe("Default 10000"),
  },
  { timeout: (a) => (a.timeoutMs ?? 10000) + 5000 },
);
tool(
  "handle_dialogs",
  "Make alert/confirm/prompt on a page answer themselves instead of blocking it, until the page navigates. Call before the action that opens a dialog.",
  { tabId, accept: z.boolean().optional().describe("Answer for confirm/prompt (default true)"), promptText: z.string().optional() },
);
tool(
  "read_console",
  "Read console messages, page errors and auto-answered dialogs for a tab. Console capture starts on the first call for a page; errors are captured from load.",
  { tabId, pattern, clear },
);
tool("read_network", "Read the network requests a tab made (status, method, type, URL), recorded while a Claude session is connected.", { tabId, pattern, clear });
tool(
  "run_js",
  "Run JavaScript in the page (content-script context; page globals are on window.wrappedJSObject). The value of the last expression is returned; it must be JSON-serializable.",
  { tabId, code: z.string() },
);

await server.connect(new StdioServerTransport());
