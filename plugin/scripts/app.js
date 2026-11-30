/*
 * Euro-Office AI Assistant: chat panel.
 * Copyright (C) 2026 the eurooffice-plugin-ai-assistant contributors.
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
(function (window, document) {
  "use strict";

  var MAX_HISTORY = 12;   // messages kept for follow-ups
  var MAX_FIXES = 2;      // automatic retries when a script fails or a reply is cut off
  var MAX_SAVED_LINES = 200;  // transcript lines kept in the saved chat
  var MAX_SAVED_CHATS = 20;   // files with a saved chat in this browser; the oldest go first
  var CHAT_PREFIX = "eoai.chat.";

  // The release version, taken from this script's own "?v=" cache-busting query.
  var VERSION = (function () {
    var s = document.querySelector('script[src*="scripts/app.js"]');
    var m = s && /[?&]v=([^&]+)/.exec(s.getAttribute("src"));
    return m ? m[1] : "";
  })();

  var EOAI = window.EOAI;
  var plugin = null;  // window.Asc.plugin, set by attach() once the SDK has loaded
  var state = { editorType: null, history: [], transcript: [], chatKey: null, busy: false, ready: false, controller: null, modelLabel: "" };
  var el = {};

  function $(id) { return document.getElementById(id); }

  function setStatus(text) { el.status.textContent = text || ""; }

  // Small inline icons (stroke follows the button's text colour).
  var ICON = {
    send: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 2 11 13"/><path d="M22 2 15 22l-4-9-9-4z"/></svg>',
    stop: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>',
    plus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
    check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>',
    undo: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 14 4 9l5-5"/><path d="M4 9h11a5 5 0 0 1 0 10h-3"/></svg>'
  };

  function buttonHtml(icon, label) { return ICON[icon] + "<span>" + label + "</span>"; }

  function setBusy(busy) {
    state.busy = busy;
    el.send.innerHTML = busy ? buttonHtml("stop", "Stop") : buttonHtml("send", "Send");
    el.send.disabled = !state.ready;
    el.input.disabled = busy;
  }

  function nearBottom() {
    return el.messages.scrollHeight - el.messages.scrollTop - el.messages.clientHeight < 40;
  }

  function scrollDown() { el.messages.scrollTop = el.messages.scrollHeight; }

  /** A message bubble whose prose, code and note can be updated while streaming. */
  function addBubble(role) {
    var div = document.createElement("div");
    div.className = "msg " + role;
    var prose = document.createElement("div");
    var pre = document.createElement("pre");
    pre.hidden = true;
    var note = document.createElement("div");
    note.className = "note";
    note.hidden = true;
    div.appendChild(prose);
    div.appendChild(pre);
    div.appendChild(note);
    el.messages.appendChild(div);
    scrollDown();
    return {
      el: div,
      set: function (text, code, noteText) {
        var stick = nearBottom();
        prose.textContent = text || "";
        prose.hidden = !text;
        pre.hidden = !code;
        if (code) pre.textContent = code;
        note.hidden = !noteText;
        note.textContent = noteText || "";
        if (stick) scrollDown();
      }
    };
  }

  function addMessage(role, text) {
    var b = addBubble(role);
    b.set(text);
    logLine(role, text);
    return b;
  }

  /*
   * The current chat is saved in this browser (localStorage), one per file and
   * user, so it survives a page reload. "New chat" deletes it. Saved: what the
   * panel shows (transcript) and what the model is sent as follow-up context
   * (history).
   */

  // A stable id for the open file. The document key changes whenever the file
  // is saved, so prefer the file id in the Nextcloud connector's callback URL.
  function chatKey() {
    var info = plugin.info, file = null;
    try {
      var token = new URL(info.documentCallbackUrl).searchParams.get("doc");
      var claims = JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
      if (claims.fileId) file = "file:" + claims.fileId;
    } catch (e) { /* not the Nextcloud connector */ }
    if (!file && info.documentId) file = "doc:" + info.documentId;
    return file ? CHAT_PREFIX + (info.userId || "") + "|" + file : null;
  }

  function logLine(role, text) {
    state.transcript.push({ role: role, text: text });
    if (state.transcript.length > MAX_SAVED_LINES) state.transcript = state.transcript.slice(-MAX_SAVED_LINES);
    saveChat();
  }

  function saveChat() {
    if (!state.chatKey) return;
    try {
      var ls = window.localStorage;
      if (!state.transcript.length) return ls.removeItem(state.chatKey);
      ls.setItem(state.chatKey, JSON.stringify({ savedAt: Date.now(), history: state.history, transcript: state.transcript }));
      // Keep saved chats for the most recent files only.
      var saved = [];
      for (var i = 0; i < ls.length; i++) {
        var k = ls.key(i);
        if (k && k.indexOf(CHAT_PREFIX) === 0) {
          var at = 0;
          try { at = JSON.parse(ls.getItem(k)).savedAt || 0; } catch (e) {}
          saved.push({ key: k, at: at });
        }
      }
      saved.sort(function (a, b) { return b.at - a.at; });
      saved.slice(MAX_SAVED_CHATS).forEach(function (c) { ls.removeItem(c.key); });
    } catch (e) { /* storage full or blocked: the chat just isn't kept */ }
  }

  function restoreChat() {
    var saved = null;
    try { saved = state.chatKey && JSON.parse(window.localStorage.getItem(state.chatKey)); } catch (e) {}
    if (!saved || !saved.transcript) return;
    state.history = (saved.history || []).slice(-MAX_HISTORY);
    state.transcript = saved.transcript.slice(-MAX_SAVED_LINES);
    state.transcript.forEach(function (line) { addBubble(line.role).set(line.text); });
  }

  /**
   * Splits a (possibly incomplete) reply into prose and the first code block.
   * `closed` tells whether the code block's closing fence has arrived yet.
   */
  function splitReply(reply) {
    var open = /```(?:javascript|js)?[ \t]*\r?\n/i.exec(reply);
    if (!open) {
      // Hide a fence that is still arriving ("``" or "```java") from the prose.
      return { text: reply.replace(/`{1,3}[a-z]*$/i, "").trim(), code: null, closed: false };
    }
    var start = open.index + open[0].length;
    var end = reply.indexOf("```", start);
    var before = reply.slice(0, open.index);
    if (end === -1) return { text: before.trim(), code: reply.slice(start), closed: false };
    return { text: (before + reply.slice(end + 3)).trim(), code: reply.slice(start, end).trim(), closed: true };
  }

  function remember(role, content) {
    state.history.push({ role: role, content: content });
    if (state.history.length > MAX_HISTORY) state.history = state.history.slice(-MAX_HISTORY);
    saveChat();
  }

  /** Reads the file, asks the model and streams the reply into a new bubble. */
  function ask() {
    var bubble = addBubble("assistant");
    var started = Date.now();
    var phase = "reading";
    var timer = setInterval(render, 1000);
    var latest = "";

    function seconds() { return Math.round((Date.now() - started) / 1000) + "s"; }

    function render() {
      if (phase === "reading") return bubble.set("", null, "Reading the file…");
      if (phase === "thinking") return bubble.set("", null, "Thinking… " + seconds());
      var parts = splitReply(latest);
      if (parts.code === null || parts.closed) return bubble.set(parts.text, null, null);
      var lines = parts.code.split("\n").length;
      bubble.set(parts.text, null, "Preparing the change… " + lines + (lines === 1 ? " line" : " lines"));
    }

    render();
    return EOAI.editor.readContext(state.editorType).then(function (context) {
      phase = "thinking";
      render();
      var messages = [{ role: "system", content: EOAI.prompts.systemPrompt(state.editorType, context) }]
        .concat(state.history);
      return EOAI.llm.chat(messages, {
        signal: state.controller.signal,
        onReasoning: function () { /* the timer shows progress */ },
        onContent: function (text) { latest = text; phase = "writing"; render(); }
      });
    }).then(function (reply) {
      clearInterval(timer);
      return { reply: reply, bubble: bubble };
    }, function (err) {
      clearInterval(timer);
      bubble.el.remove();
      throw err;
    });
  }

  /** Shows Keep / Undo under a reply whose change is already visible in the file. */
  function askKeep(bubble) {
    return new Promise(function (resolve) {
      var bar = document.createElement("div");
      bar.className = "actions";
      var hint = document.createElement("span");
      hint.className = "hint";
      hint.textContent = "Keep this change?";
      var keep = document.createElement("button");
      keep.className = "eo-btn eo-btn-primary";
      keep.innerHTML = buttonHtml("check", "Keep");
      var undo = document.createElement("button");
      undo.className = "eo-btn eo-btn-secondary";
      undo.innerHTML = buttonHtml("undo", "Undo");
      function choose(value) { bar.remove(); state.decide = null; el.send.disabled = !state.ready; resolve(value); }
      keep.onclick = function () { choose(true); };
      undo.onclick = function () { choose(false); };
      // Lets the panel resolve a pending decision (e.g. when it is closed).
      state.decide = choose;
      el.send.disabled = true;
      el.send.innerHTML = buttonHtml("send", "Send");  // nothing to stop while waiting for a decision
      bar.appendChild(hint);
      bar.appendChild(keep);
      bar.appendChild(undo);
      bubble.el.appendChild(bar);
      scrollDown();
      keep.focus();
    });
  }

  // Each ends the open change group at most once (closing the panel can race a decision).
  function commit() {
    if (!state.pendingChange) return Promise.resolve();
    state.pendingChange = false;
    return EOAI.editor.commitChange();
  }

  function rollback() {
    if (!state.pendingChange) return Promise.resolve();
    state.pendingChange = false;
    return EOAI.editor.undoChange();
  }

  function retryAfterError(res, attempt) {
    var error = (res && (res.error + (res.stack ? " (" + res.stack + ")" : ""))) || "unknown error";
    if (attempt >= MAX_FIXES) {
      addMessage("error", "The change could not be made: " + error);
      return Promise.resolve();
    }
    addMessage("applied", "That didn't work (" + ((res && res.error) || "unknown error") + "). Fixing…");
    remember("user", "The script failed inside the editor with this error:\n" + error +
             "\nAll of its changes were rolled back, so the file is exactly as described in CURRENT FILE." +
             " Send a corrected full script.");
    return ask().then(function (r) { return handleReply(r, attempt + 1); });
  }

  function handleReply(result, attempt) {
    var reply = result.reply, bubble = result.bubble;

    if (reply.finishReason === "length") {
      if (attempt >= MAX_FIXES) {
        bubble.set("", null, null);
        bubble.el.remove();
        addMessage("error", "The reply was too long and got cut off. Try splitting the request into smaller steps.");
        return Promise.resolve();
      }
      bubble.set("", null, "The reply was too long. Asking for a shorter version…");
      // Don't keep the truncated reply; ask for a compact complete script instead.
      remember("assistant", "(My previous reply was cut off before the script was complete.)");
      remember("user", "Send the complete script again in one code block, written more compactly: " +
               "use arrays and loops for repeated cells or slides, and keep comments short.");
      return ask().then(function (r) { return handleReply(r, attempt + 1); });
    }

    remember("assistant", reply.content);
    var parts = splitReply(reply.content);
    var code = parts.code ? parts.code.trim() : "";
    var shown = parts.text || (code ? "Making the change…" : "(empty reply)");
    bubble.set(shown, null, null);
    logLine("assistant", shown);
    if (!code) return Promise.resolve();

    // Run the script inside a change group: one undo step if kept, a full rollback otherwise.
    setStatus("Applying…");
    state.pendingChange = true;
    return EOAI.editor.beginChange()
      .then(function () { return EOAI.editor.applyScript(code); })
      .then(function (res) {
        setStatus(state.modelLabel);
        if (!(res && res.ok)) {
          return rollback().then(function () { return retryAfterError(res, attempt); });
        }
        if (!el.confirm.checked) {
          return commit().then(function () {
            addMessage("applied", "✓ Applied. Press Ctrl+Z to undo it in one step.");
          });
        }
        return askKeep(bubble).then(function (keep) {
          if (keep) {
            return commit().then(function () { addMessage("applied", "✓ Kept."); });
          }
          remember("user", "(I undid that change, so it is no longer in the file.)");
          return rollback().then(function () { addMessage("applied", "Undone."); });
        });
      });
  }

  function send() {
    if (state.busy) {
      if (state.controller) state.controller.abort();
      return;
    }
    var text = el.input.value.trim();
    if (!text || !state.ready) return;
    el.input.value = "";
    addMessage("user", text);
    remember("user", text);
    state.controller = new AbortController();
    setBusy(true);
    ask()
      .then(function (result) { return handleReply(result, 0); })
      .catch(function (err) {
        rollback();  // never leave a half-made change (or a locked document) behind
        if (err && err.name === "AbortError") {
          remember("assistant", "(Stopped by the user before finishing.)");
          addMessage("applied", "Stopped.");
        } else {
          addMessage("error", String(err && err.message || err));
        }
      })
      .then(function () {
        state.controller = null;
        setStatus(state.modelLabel);
        setBusy(false);
        el.input.focus();
      });
  }

  // The panel's markup lives here rather than in index.html, which browsers may
  // keep indefinitely (see the comment in index.html).
  var PANEL_HTML =
    '<div id="app">' +
      '<div id="messages" aria-live="polite">' +
        '<div class="msg system" id="welcome">' +
          'Ask me to create or change things in this file, e.g. ' +
          '<em>"Create a monthly budget with a chart"</em> or ' +
          '<em>"Add a total row and format the numbers as currency"</em>.' +
        '</div>' +
      '</div>' +
      '<div id="composer">' +
        '<textarea id="input" rows="3" placeholder="Ask the AI…"></textarea>' +
        '<div id="controls">' +
          '<label class="toggle" title="Show each change in the file first, then choose Keep or Undo">' +
            '<input type="checkbox" id="confirm" checked> Ask before keeping changes' +
          '</label>' +
          '<button id="clear" class="eo-btn eo-btn-secondary" title="Start a new conversation">' + ICON.plus + '<span>New chat</span></button>' +
          '<button id="send" class="eo-btn eo-btn-primary"></button>' +
        '</div>' +
        '<div id="status"></div>' +
      '</div>' +
    '</div>';

  function init() {
    if (!$("app")) document.body.insertAdjacentHTML("afterbegin", PANEL_HTML);
    el = {
      messages: $("messages"), input: $("input"), send: $("send"),
      clear: $("clear"), confirm: $("confirm"), status: $("status")
    };
    // "Ask before keeping changes" starts checked every time the panel opens.
    try { window.localStorage.removeItem("eoai.confirm"); } catch (e) { /* older versions remembered it */ }
    state.editorType = plugin.info.editorType;
    state.chatKey = chatKey();
    restoreChat();
    EOAI.editor.widenPanel(state.editorType, 420);

    try {
      var model = EOAI.llm.configure(plugin.info.aiPluginSettings, plugin.info.jwt);
      state.ready = true;
      state.modelLabel = "Model: " + model.modelName + (VERSION ? " · v" + VERSION : "");
      setStatus(state.modelLabel);
    } catch (e) {
      addBubble("error").set(e.message);  // not saved: it is shown again on every load
    }
    setBusy(false);

    el.send.onclick = send;
    el.input.onkeydown = function (e) {
      if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); }
    };
    el.clear.onclick = function () {
      if (state.busy) return;
      state.history = [];
      state.transcript = [];
      saveChat();  // an empty chat deletes the saved one
      var nodes = el.messages.querySelectorAll(".msg:not(#welcome)");
      for (var i = 0; i < nodes.length; i++) nodes[i].remove();
      setStatus(state.modelLabel);
    };
    keepClickFocus();
    var unpin = EOAI.editor.keepPanelInFront(plugin.info.guid);
    window.addEventListener("pagehide", unpin);
    el.input.focus();
  };

  /*
   * The editor pulls keyboard focus back to the document when its hidden text
   * field loses focus, which can swallow the first click into the input (seen
   * in the presentation editor with a text box selected). If focus doesn't end
   * up in the input right after the user clicked it, put it there, once per
   * click so this never fights the editor.
   */
  function keepClickFocus() {
    var pending = false;
    function refocus() {
      if (!pending) return;
      pending = false;
      if (el.input.disabled) return;
      if (!document.hasFocus() || document.activeElement !== el.input) el.input.focus();
    }
    el.input.addEventListener("mousedown", function () { pending = true; });
    el.input.addEventListener("mouseup", function () { setTimeout(refocus, 0); });
    window.addEventListener("blur", function () { if (pending) setTimeout(refocus, 0); });
  }

  // A panel with no buttons still receives "close" (-1) when the user closes it.
  // A change still awaiting Keep/Undo is kept, so the file stays as the user saw it
  // and the document is not left locked.
  function onButton() {
    if (!state.pendingChange) return plugin.executeCommand("close", "");
    var done = commit();                  // ends the group now; the decision below then no-ops
    if (state.decide) state.decide(true);
    done.then(function () { plugin.executeCommand("close", ""); });
  }

  /** Follows the editor theme: its accent colour for primary buttons, its focus colour for focus rings. */
  function onThemeChanged(theme) {
    if (plugin.onThemeChangedBase) plugin.onThemeChangedBase(theme);
    var root = document.documentElement.style;
    var set = function (name, value) { if (value) root.setProperty(name, value); };
    set("--eo-accent", theme && theme["background-accent-button"]);
    set("--eo-on-accent", theme && theme["text-contrast-background"]);
    set("--eo-focus", theme && theme["border-control-focus"]);
  }

  /** Hooks the panel into the plugin SDK. boot.js calls it right after the SDK loads. */
  EOAI.attach = function () {
    plugin = window.Asc.plugin;
    plugin.init = init;
    plugin.button = onButton;
    plugin.onThemeChanged = onThemeChanged;
  };
})(window, document);
