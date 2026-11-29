// Long-running browser session for testing the plugin against a live Euro-Office.
// Keeps Chromium logged in to Nextcloud with editors open, and takes commands over
// HTTP on 127.0.0.1 so each test step costs a second instead of a full editor load.
// Start and drive it with tools/e2e/eo (see README.md); don't run this file directly.
"use strict";
const http = require("http");
const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright-core");
const { load, chromePath, CACHE, PORT } = require("./lib/config");

const cfg = load();
const NC = cfg.EOAI_NC_URL;
const USER = cfg.EOAI_TEST_USER;
const AUTH = "Basic " + Buffer.from(USER + ":" + cfg.EOAI_TEST_PASSWORD).toString("base64");
const DAV = NC + "/remote.php/dav/files/" + encodeURIComponent(USER) + "/";
const EXT = { word: "docx", cell: "xlsx", slide: "pptx" };
const APP = { word: "DE", cell: "SSE", slide: "PE" };
const IDLE_MS = +(process.env.EOAI_E2E_IDLE_MIN || 60) * 60000;
// Nextcloud and the editor show a view-only UI to "HeadlessChrome".
const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
const PLUGIN_FRAME = /\/sdkjs-plugins\/ai-assistant\/.*index\.html/;
const EDITOR_FRAME = /\/(document|spreadsheet|presentation)editor\/main\/index/;

fs.mkdirSync(path.join(CACHE, "shots"), { recursive: true });
const t0 = Date.now();
const say = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

let browser, context;
const tabs = {};        // type -> { page, fileid, file, events: [] }
let current = null;     // type of the tab commands go to by default

// ---------- WebDAV: fresh copies of the blank fixtures ----------

async function dav(method, rel, headers = {}, body) {
  const res = await fetch(DAV + rel, { method, headers: Object.assign({ Authorization: AUTH }, headers), body });
  if (!res.ok && res.status !== 207) throw new Error(method + " " + rel + " -> HTTP " + res.status);
  return res.text();
}

async function freshCopy(type) {
  const ext = EXT[type];
  const rel = "e2e/runs/" + type + "-" + new Date().toISOString().replace(/[:.]/g, "-") + "." + ext;
  await dav("COPY", "e2e/blank." + ext, { Destination: DAV + rel, Overwrite: "F" });
  return rel;
}

async function fileId(rel) {
  const xml = await dav("PROPFIND", rel, { Depth: "0", "Content-Type": "application/xml" },
    '<?xml version="1.0"?><d:propfind xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns"><d:prop><oc:fileid/></d:prop></d:propfind>');
  const m = /<oc:fileid>(\d+)<\/oc:fileid>/.exec(xml);
  if (!m) throw new Error("No file id for " + rel);
  return m[1];
}

async function purgeRuns() {
  const xml = await dav("PROPFIND", "e2e/runs/", { Depth: "1" });
  const hrefs = [...xml.matchAll(/<d:href>([^<]+)<\/d:href>/g)].map((m) => decodeURIComponent(m[1])).filter((h) => !/\/runs\/$/.test(h));
  for (const h of hrefs) await dav("DELETE", "e2e/runs/" + h.split("/").pop()).catch(() => {});
  return hrefs.length;
}

// ---------- browser ----------

async function login() {
  const page = await context.newPage();
  await page.goto(NC + "/login");
  if (await page.$("#user")) {
    await page.fill("#user", USER);
    await page.fill("#password", cfg.EOAI_TEST_PASSWORD);
    await page.click("button[type=submit]");
    await page.waitForLoadState("networkidle");
  }
  if (/\/login/.test(page.url())) throw new Error("Nextcloud login failed for " + USER);
  await page.close();
}

function tab(type) {
  const t = tabs[type || current];
  if (!t) throw new Error(type || current ? "No open " + (type || current) + " tab: run `eo open " + (type || current) + "`." : "Nothing open: run `eo open word|cell|slide`.");
  return t;
}

function frame(t, name) {
  const page = t.page;
  if (name === "top") return page.mainFrame();
  const re = name === "plugin" ? PLUGIN_FRAME : name === "editor" ? EDITOR_FRAME : null;
  if (!re) throw new Error("Frame must be top, editor or plugin.");
  const f = page.frames().find((fr) => re.test(fr.url()));
  if (!f) throw new Error(name === "plugin" ? "The plugin isn't running: `eo plugin start`." : "No editor frame (yet).");
  return f;
}

/** Removes Nextcloud's first-run/what's-new dialogs, which cover the editor. */
async function clearOverlays(page) {
  await page.evaluate(() => document.querySelectorAll(".modal-mask, .modal-wrapper").forEach((e) => e.remove())).catch(() => {});
}

async function waitEditorReady(t, timeout = 90000) {
  const end = Date.now() + timeout;
  let ed = null;
  while (Date.now() < end) {
    ed = t.page.frames().find((fr) => EDITOR_FRAME.test(fr.url()));
    if (ed) {
      const ok = await ed.evaluate(() => {
        const app = window.DE || window.SSE || window.PE;
        const main = app && app.getController && app.getController("Main");
        return !!(main && main.appOptions && main.appOptions.isEdit !== undefined && document.querySelector('a[data-tab="plugins"]'));
      }).catch(() => false);
      if (ok) break;
    }
    await t.page.waitForTimeout(300);
  }
  if (!ed) throw new Error("The editor did not load within " + timeout / 1000 + "s.");
  await clearOverlays(t.page);
  return ed.evaluate(() => {
    const m = (window.DE || window.SSE || window.PE).getController("Main");
    return { isEdit: !!m.appOptions.isEdit };
  });
}

function record(t, kind, text) {
  t.events.push(((Date.now() - t0) / 1000).toFixed(1) + "s " + kind + " " + String(text).slice(0, 600));
  if (t.events.length > 300) t.events.shift();
}

async function open(type, file) {
  if (!EXT[type]) throw new Error("Type must be word, cell or slide.");
  const started = Date.now();
  if (tabs[type]) await tabs[type].page.close().catch(() => {});
  let rel = null, id = file;
  if (!file) { rel = await freshCopy(type); id = await fileId(rel); }
  else if (!/^\d+$/.test(file)) { rel = file; id = await fileId(file); }
  const page = await context.newPage();
  const t = tabs[type] = { page, fileid: id, file: rel, events: [], ai: [] };
  current = type;
  page.on("console", (m) => { if (m.type() === "error" || m.type() === "warning" || /eoai/i.test(m.text())) record(t, "console." + m.type(), m.text()); });
  page.on("pageerror", (e) => record(t, "PAGEERROR", e.message));
  page.on("response", (r) => { if (/\/ai-proxy/.test(r.url())) record(t, "ai-proxy", r.status()); });
  await page.goto(NC + "/apps/eurooffice/" + id);
  const mode = await waitEditorReady(t);
  if (!mode.isEdit) throw new Error("The editor opened read-only (check the test user's permissions on " + (rel || id) + ").");
  return { type, fileid: id, file: rel, ms: Date.now() - started };
}

/*
 * Captures /ai-proxy exchanges inside the page: Chrome doesn't keep the bodies
 * of streamed responses, so an init script (run in every frame, including the
 * plugin's) wraps fetch, reads a copy of the stream, and reports the request
 * and the full response text through an exposed binding.
 */
const AI_CAPTURE = `(() => {
  const orig = window.fetch;
  if (!orig || orig.__eoaiWrapped) return;
  const wrapped = function (input, init) {
    const url = typeof input === "string" ? input : (input && input.url) || "";
    const p = orig.apply(this, arguments);
    if (!/\\/ai-proxy/.test(url)) return p;
    const reqBody = init && typeof init.body === "string" ? init.body : null;
    return p.then((res) => {
      res.clone().text().then((text) => window.__eoaiRecord({ status: res.status, reqBody, text }), () => {});
      return res;
    });
  };
  wrapped.__eoaiWrapped = true;
  window.fetch = wrapped;
})();`;

function recordAi(t, ev) {
  // The fixed instructions are long and known; keep their start and the file context (the part that varies).
  const shortSystem = (c) => { const i = c.indexOf("CURRENT FILE"); const ctx = i >= 0 ? c.slice(i) : "";
    return c.slice(0, 200) + " … (" + (c.length - ctx.length) + " chars of instructions) …\n" + ctx; };
  let sent = null;
  try {
    const outer = JSON.parse(ev.reqBody || "{}");
    const inner = typeof outer.data === "string" ? JSON.parse(outer.data) : outer.data || outer;
    sent = { model: inner.model, max_tokens: inner.max_tokens, messages: (inner.messages || []).map((m) => ({
      role: m.role, content: m.role === "system" ? shortSystem(String(m.content)) : m.content })) };
  } catch (e) { sent = { unparsed: true }; }
  const body = ev.text || "";
  let reply = "", reasoning = "", finish = null, usage = null;
  const other = {};  // any other delta fields (tool calls and the like)
  if (/^data:/m.test(body)) {
    for (const line of body.split("\n")) {
      const m = /^data:\s*(.*)$/.exec(line.trim());
      if (!m || m[1] === "[DONE]") continue;
      try {
        const j = JSON.parse(m[1]);
        const c = j.choices && j.choices[0];
        if (c && c.delta) {
          reply += c.delta.content || ""; reasoning += c.delta.reasoning || c.delta.reasoning_content || "";
          for (const k of Object.keys(c.delta)) if (!["content", "reasoning", "reasoning_content", "role"].includes(k) && c.delta[k] != null) other[k] = (other[k] || "") + (typeof c.delta[k] === "string" ? c.delta[k] : JSON.stringify(c.delta[k]));
        }
        if (c && c.finish_reason) finish = c.finish_reason;
        if (j.usage) usage = j.usage;
      } catch (e) { /* keep-alive or partial line */ }
    }
  } else {
    try { const j = JSON.parse(body); const c = j.choices[0]; reply = c.message.content; finish = c.finish_reason; usage = j.usage; } catch (e) { reply = body.slice(0, 4000); }
  }
  t.ai.push({ at: ((Date.now() - t0) / 1000).toFixed(1) + "s", status: ev.status, sent, reply, reasoningChars: reasoning.length, otherDeltaFields: Object.keys(other).length ? other : undefined, finish, usage, raw: body });
  if (t.ai.length > 20) t.ai.shift();
}

/** Real mouse click on an element, wherever its frame is. */
async function clickEl(t, frameName, selector) {
  const f = frame(t, frameName);
  const h = await f.waitForSelector(selector, { timeout: 5000, state: "visible" });
  const b = await h.boundingBox();
  if (!b) throw new Error("Not visible: " + selector);
  const x = b.x + b.width / 2, y = b.y + b.height / 2;
  await t.page.mouse.click(x, y);
  return { x: Math.round(x), y: Math.round(y) };
}

async function frameOffset(f) {
  if (!f.parentFrame()) return { x: 0, y: 0 };
  const b = await (await f.frameElement()).boundingBox();
  return { x: b.x, y: b.y };
}

async function pluginState(t) {
  const f = t.page.frames().find((fr) => PLUGIN_FRAME.test(fr.url()));
  if (!f) return null;
  return f.evaluate(() => {
    const $ = (id) => document.getElementById(id);
    if (!$("input")) return { loading: true };
    return {
      status: $("status") && $("status").textContent,
      busy: /stop/i.test($("send").textContent),
      input: $("input").value,
      inputDisabled: $("input").disabled,
      focused: document.hasFocus() ? (document.activeElement.id || document.activeElement.tagName) : null,
      messages: [...document.querySelectorAll("#messages .msg")].slice(-4).map((m) => ({
        role: m.className.replace(/^msg\s*/, ""), text: m.innerText.trim().slice(0, 1200) })),
    };
  }).catch((e) => ({ error: e.message }));
}

async function state(t) {
  const ed = t.page.frames().find((fr) => EDITOR_FRAME.test(fr.url()));
  const editor = ed ? await ed.evaluate(() => {
    const app = window.DE || window.SSE || window.PE;
    const out = {};
    try {
      const ctrl = app.getController("RightMenu"), rm = ctrl.rightmenu;
      const btn = rm.getPluginButton && rm.getPluginButton("asc.{07354CA4-28FF-44B2-AC70-8E040074A0DE}")[0];
      out.rightMenu = { pane: rm.GetActivePane && rm.GetActivePane(), pluginPane: rm.GetActivePluginPane && rm.GetActivePluginPane(),
        minimized: !!rm.minimizedMode, pluginButton: btn ? (btn.pressed ? "pressed" : "shown") : "none", priority: ctrl._priorityArr };
    } catch (e) { out.rightMenu = "unavailable: " + e.message; }
    const a = document.activeElement;
    out.editorFocus = a && (a.id || a.tagName);
    out.hasFocus = document.hasFocus();
    return out;
  }).catch((e) => ({ error: e.message })) : null;
  return { type: current, fileid: t.fileid, file: t.file, editor, plugin: await pluginState(t) };
}

async function pluginStart(t) {
  if ((await pluginState(t)) && !(await pluginState(t)).loading) return pluginState(t);
  const ed = frame(t, "editor");
  await clickEl(t, "editor", 'a[data-tab="plugins"]');
  const pick = () => [...document.querySelectorAll("#plugins-panel button")].find((b) => b.offsetParent && /AI\s*Assistant/i.test(b.textContent));
  const h = await ed.waitForFunction(pick, null, { timeout: 15000 }).catch(() => null);
  const el = h && h.asElement();
  if (!el) throw new Error("No AI Assistant button in the Plugins tab (is the plugin installed?).");
  const b = await el.boundingBox();
  await t.page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
  const end = Date.now() + 20000;
  while (Date.now() < end) {
    const s = await pluginState(t);
    if (s && !s.loading && s.status) return s;
    await t.page.waitForTimeout(200);
  }
  throw new Error("The plugin panel did not open within 20s.");
}

async function pluginStop(t) {
  const f = t.page.frames().find((fr) => PLUGIN_FRAME.test(fr.url()));
  if (!f) return { stopped: false, note: "not running" };
  await f.evaluate(() => window.Asc.plugin.executeCommand("close", "")).catch(() => {});
  const end = Date.now() + 10000;
  while (Date.now() < end && t.page.frames().some((fr) => PLUGIN_FRAME.test(fr.url()))) await t.page.waitForTimeout(150);
  return { stopped: true };
}

// Closes the editor's "New feature" tips: they can cover the panel and swallow clicks.
async function dismissTips(t) {
  const f = await frame(t, "editor");
  await f.evaluate(() => document.querySelectorAll(".asc-synchronizetip .btn-div").forEach((b) => {
    if (b.offsetParent && /Got it/i.test(b.textContent)) b.click();
  })).catch(() => {});
}

async function send(t, prompt, timeoutS) {
  if (!(await pluginState(t)) || (await pluginState(t)).loading) await pluginStart(t);
  const started = Date.now();
  await dismissTips(t);
  await clickEl(t, "plugin", "#input");
  await t.page.keyboard.press("Control+A");
  await t.page.keyboard.press("Delete");
  await t.page.keyboard.insertText(prompt);
  await t.page.keyboard.press("Enter");
  const end = Date.now() + (timeoutS || 180) * 1000;
  let s;
  await t.page.waitForTimeout(500);
  while (Date.now() < end) {
    s = await pluginState(t);
    if (s && !s.busy) break;
    await t.page.waitForTimeout(300);
  }
  const keep = s && s.messages.some((m) => /Keep this change\?/.test(m.text));
  return Object.assign({ ms: Date.now() - started, timedOut: !!(s && s.busy), awaitingKeepUndo: keep }, s);
}

// ---------- commands ----------

const COMMANDS = {
  async open(a) { return open(a.type, a.file); },
  async use(a) { tab(a.type); current = a.type; return { current }; },
  async tabs() { return Object.fromEntries(Object.entries(tabs).map(([k, v]) => [k, { fileid: v.fileid, file: v.file }])); },
  async reload(a) { const t = tab(a.tab); await t.page.reload(); return waitEditorReady(t); },
  async plugin(a) {
    const t = tab(a.tab);
    if (a.action === "start") return pluginStart(t);
    if (a.action === "stop") return pluginStop(t);
    if (a.action === "restart") { await pluginStop(t); return pluginStart(t); }
    throw new Error("plugin start|stop|restart");
  },
  async eval(a) {
    const t = tab(a.tab);
    return frame(t, a.frame).evaluate("(async () => {\n" + a.code + "\n})()");
  },
  async click(a) { const t = tab(a.tab); await clearOverlays(t.page); return clickEl(t, a.frame, a.selector); },
  async mouse(a) {
    const t = tab(a.tab);
    const o = await frameOffset(frame(t, a.frame));
    const x = o.x + +a.x, y = o.y + +a.y;
    await t.page.mouse.click(x, y, { clickCount: +(a.count || 1) });
    return { x: Math.round(x), y: Math.round(y) };
  },
  async type(a) { const t = tab(a.tab); await t.page.keyboard.type(a.text); return {}; },
  async press(a) { const t = tab(a.tab); await t.page.keyboard.press(a.key); return {}; },
  async wait(a) { const t = tab(a.tab); await t.page.waitForTimeout(+a.ms); return {}; },
  async send(a) { return send(tab(a.tab), a.prompt, a.timeout); },
  async state(a) { return state(tab(a.tab)); },
  async shot(a) {
    const t = tab(a.tab);
    const file = path.join(CACHE, "shots", (a.name || current + "-" + Date.now()).replace(/[^\w.-]/g, "_") + ".png");
    await t.page.screenshot({ path: file });
    return { file };
  },
  async logs(a) { const t = tab(a.tab); const e = t.events.slice(); if (!a.keep) t.events.length = 0; return e; },
  async ai(a) { const t = tab(a.tab); return t.ai.slice(-(+a.n || 1)).map((x) => a.full ? x : Object.assign({}, x, { raw: undefined, sent: x.sent && { model: x.sent.model, max_tokens: x.sent.max_tokens, lastUser: (x.sent.messages || []).filter((m) => m.role === "user").pop() } })); },
  async purge() { return { deleted: await purgeRuns() }; },
  async health() { return { up: true, pid: process.pid, uptimeS: Math.round((Date.now() - t0) / 1000), current, tabs: Object.keys(tabs) }; },
  async quit() { setTimeout(shutdown, 50); return { bye: true }; },
};

let queue = Promise.resolve();
let idleTimer = null;
function touch() { clearTimeout(idleTimer); idleTimer = setTimeout(() => { say("idle, quitting"); shutdown(); }, IDLE_MS); }

async function shutdown() {
  try { await browser.close(); } catch (e) { /* already gone */ }
  try { fs.unlinkSync(path.join(CACHE, "session.pid")); } catch (e) { /* fine */ }
  process.exit(0);
}

async function main() {
  browser = await chromium.launch({ executablePath: chromePath(), headless: !process.env.HEADED });
  context = await browser.newContext({ userAgent: UA, viewport: { width: +(process.env.VW || 1500), height: +(process.env.VH || 900) } });
  await context.exposeBinding("__eoaiRecord", (src, ev) => {
    const t = Object.values(tabs).find((x) => x.page === src.page);
    if (t) recordAi(t, ev);
  });
  await context.addInitScript(AI_CAPTURE);
  await login();
  const n = await purgeRuns().catch((e) => { say("purge failed:", e.message); return 0; });
  say("logged in as", USER, "- removed", n, "old run files");

  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      touch();
      let a;
      try { a = body ? JSON.parse(body) : { cmd: "health" }; } catch (e) { a = { cmd: "?" }; }
      const fn = COMMANDS[a.cmd];
      const job = queue.then(async () => {
        if (!fn) throw new Error("Unknown command: " + a.cmd);
        return fn(a);
      });
      queue = job.catch(() => {});
      job.then((result) => ({ ok: true, result }), (e) => ({ ok: false, error: String(e && e.message || e).split("\n")[0] }))
        .then((out) => {
          say(a.cmd, out.ok ? "ok" : "ERROR " + out.error);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(out));
        });
    });
  });
  server.listen(PORT, "127.0.0.1", () => {
    fs.writeFileSync(path.join(CACHE, "session.pid"), String(process.pid));
    say("listening on 127.0.0.1:" + PORT);
    touch();
  });
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
main().catch((e) => { say("FATAL", e.message); shutdown(); });
