// End-to-end smoke test: real MCP clients -> server.js -> extension in a throwaway Firefox profile -> local test page.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import webExt from "web-ext";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const PAGE = `<!doctype html><title>Test Page</title>
<form onsubmit="event.preventDefault(); out('sent:' + this.q.value)">
  <input name="q" placeholder="Search here"><button type="button" onclick="out('clicked'); console.log('hello-log', {a: 1})">Press me</button>
</form>
<p id="out">idle</p>
<button id="hov" onmouseover="out('hovered')">Hover target</button>
<button onclick="out(confirm('sure?') ? 'confirmed' : 'denied')">Ask</button>
<button onclick="fetch('/api/ping').then(r => r.text()).then(out)">Fetch</button>
<button onclick="setTimeout(() => document.body.insertAdjacentHTML('beforeend', '<p>ready now</p>'), 300)">Later</button>
<input type="file" id="file" style="display:none" onchange="out('file:' + this.files[0].name + ':' + this.files[0].size)">
<div id="drop" style="width:200px;height:60px;border:1px dashed" ondragover="event.preventDefault()"
  ondrop="event.preventDefault(); out('dropped:' + event.dataTransfer.files[0].name)">Drop files here</div>
<div style="height:3000px"></div>
<script>function out(t) { document.getElementById('out').textContent = t }</script>`;
const web = http.createServer((req, res) => res.end(req.url === "/api/ping" ? "pong" : PAGE));
await new Promise((r) => web.listen(0, "127.0.0.1", r));
const url = `http://127.0.0.1:${web.address().port}/`;
const upload = join(tmpdir(), "foxglove-upload.txt");
writeFileSync(upload, "hello upload");

// Use a copy of the extension on test-only ports, so an installed Foxglove in your real Firefox never joins in.
const TEST_PORT = 18765;
const extDir = join(tmpdir(), "foxglove-test-ext");
rmSync(extDir, { recursive: true, force: true });
cpSync("extension", extDir, { recursive: true });
const bg = join(extDir, "background.js");
writeFileSync(bg, readFileSync(bg, "utf8").replace(/^const BASE_PORT = \d+;/m, `const BASE_PORT = ${TEST_PORT};`));
assert.match(readFileSync(bg, "utf8"), new RegExp(`BASE_PORT = ${TEST_PORT}`));

const connect = async () => {
  const c = new Client({ name: "smoke-test", version: "0" });
  await c.connect(new StdioClientTransport({ command: process.execPath, args: ["server.js"], env: { ...process.env, FOXGLOVE_PORT: String(TEST_PORT) } }));
  return c;
};
const client = await connect();
const client2 = await connect(); // second Claude session: must get its own port
const firefox = await webExt.cmd.run({ sourceDir: extDir, noReload: true, noInput: true, startUrl: url }, { shouldExitProgram: false });

const call = async (name, args = {}, c = client) => {
  const r = await c.callTool({ name, arguments: args });
  if (r.isError) throw new Error(`${name}: ${r.content[0].text}`);
  return r.content[0];
};
const text = async (name, args, c) => (await call(name, args, c)).text;
const out = (tabId) => text("run_js", { tabId, code: "document.getElementById('out').textContent" });

try {
  let ready;
  for (let i = 0; i < 60 && !ready; i++) ready = await text("tabs_list").catch(() => new Promise((r) => setTimeout(r, 1000)));
  assert.ok(ready, "extension never connected");

  const tab = JSON.parse(await text("tab_create", { url }));
  assert.equal(tab.title, "Test Page");
  const tabId = tab.tabId;
  assert.match(await text("tabs_list", {}, client2), /Test Page/, "second session works");

  let page = await text("read_page", { tabId });
  const refOf = (re) => page.match(new RegExp(`\\[(\\d+)\\] ${re}`))[1];
  await text("read_console", { tabId }); // start console capture
  await text("click", { tabId, ref: refOf('button\\[button\\] "Press me"') });
  assert.equal(await out(tabId), "clicked");
  assert.match(await text("read_console", { tabId, pattern: "hello" }), /\[log\] hello-log \{"a":1\}/);

  await text("type", { tabId, ref: refOf('input\\[text\\] "Search here"'), text: "hello", submit: true });
  assert.equal(await out(tabId), "sent:hello");

  // press_key: Tab moves focus from the input to the next button; Enter on the input submits.
  const input = refOf('input\\[text\\] "Search here"');
  assert.match(await text("press_key", { tabId, key: "Tab", ref: input }), /focus on <button> Press me/);
  await text("type", { tabId, ref: input, text: "again" });
  await text("press_key", { tabId, key: "Enter", ref: input });
  assert.equal(await out(tabId), "sent:again");

  const found = await text("find", { tabId, query: "hover" });
  await text("hover", { tabId, ref: found.match(/\[(\d+)\]/)[1] });
  assert.equal(await out(tabId), "hovered");

  page = await text("read_page", { tabId });
  assert.match(page, /input\[file\] "file" \(hidden\)/);
  await text("upload_file", { tabId, ref: refOf('input\\[file\\] "file"'), paths: [upload] });
  assert.equal(await out(tabId), "file:foxglove-upload.txt:12");
  const drop = await text("run_js", { tabId, code: "document.getElementById('drop').setAttribute('data-mcp-ref', 'drop'); 1" });
  assert.equal(drop, "1");
  await text("upload_file", { tabId, ref: "drop", paths: [upload] });
  assert.equal(await out(tabId), "dropped:foxglove-upload.txt");

  await text("handle_dialogs", { tabId, accept: false });
  await text("click", { tabId, ref: refOf('button\\[submit\\] "Ask"') });
  assert.equal(await out(tabId), "denied");
  assert.match(await text("read_console", { tabId }), /\[dialog\] confirm: sure\? -> false/);

  await text("click", { tabId, ref: refOf('button\\[submit\\] "Fetch"') });
  await text("wait_for", { tabId, text: "pong" });
  assert.match(await text("read_network", { tabId, pattern: "ping" }), /^200 GET xmlhttprequest .*\/api\/ping/m);

  await text("click", { tabId, ref: refOf('button\\[submit\\] "Later"') });
  assert.match(await text("wait_for", { tabId, text: "ready now", timeoutMs: 3000 }), /^found/);
  await assert.rejects(call("wait_for", { tabId, text: "never appears", timeoutMs: 500 }), /Timed out/);

  assert.ok(Number((await text("scroll", { tabId, dy: 500 })).match(/^scrollY (\d+)/)[1]) >= 500);
  const shot = await call("screenshot", { tabId });
  const full = await call("screenshot", { tabId, fullPage: true });
  assert.equal(shot.type, "image");
  assert.ok(full.data.length > shot.data.length, "full-page shot is bigger than the viewport shot");

  assert.match(await text("resize_window", { tabId, width: 1000, height: 700 }), /"width": 1000/);
  assert.match(await text("navigate", { tabId, url: "reload" }), /Test Page/);
  await text("tab_close", { tabId });
  console.log("PASS: all tools work end to end");
} catch (e) {
  console.error("FAIL:", e);
  process.exitCode = 1;
} finally {
  await client.close();
  await client2.close();
  web.close();
  // web-ext only kills Firefox's Windows launcher stub; kill the real browser by its unique debugger port.
  const port = firefox.extensionRunners[0].runningInfo.debuggerPort;
  execFileSync("powershell", ["-NoProfile", "-Command",
    `Get-CimInstance Win32_Process -Filter "Name='firefox.exe'" | ? CommandLine -match 'start-debugger-server ${port} ' | % { taskkill /PID $_.ProcessId /T /F }`]);
  process.exit(); // web-ext leaves handles open
}
