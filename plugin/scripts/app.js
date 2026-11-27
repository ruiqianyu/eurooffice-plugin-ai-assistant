/*
 * Euro-Office AI Assistant: chat panel.
 * Copyright (C) 2026 the eurooffice-plugin-ai-assistant contributors.
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
(function (window, document) {
  "use strict";

  var MAX_HISTORY = 12;   // messages kept for follow-ups
  var MAX_FIXES = 2;      // automatic retries when a script fails

  var EOAI = window.EOAI;
  var plugin = window.Asc.plugin;
  var state = { editorType: null, history: [], busy: false, ready: false };
  var el = {};

  function $(id) { return document.getElementById(id); }

  function setStatus(text) { el.status.textContent = text || ""; }

  function setBusy(busy) {
    state.busy = busy;
    el.send.disabled = busy || !state.ready;
    el.input.disabled = busy;
  }

  function scrollDown() { el.messages.scrollTop = el.messages.scrollHeight; }

  /** Renders model text safely: prose as text, fenced code as <pre>. */
  function addMessage(role, text, code) {
    var div = document.createElement("div");
    div.className = "msg " + role;
    var prose = document.createElement("div");
    prose.textContent = text;
    div.appendChild(prose);
    if (code) {
      var pre = document.createElement("pre");
      pre.textContent = code;
      div.appendChild(pre);
    }
    el.messages.appendChild(div);
    scrollDown();
    return div;
  }

  function splitReply(reply) {
    var m = /```(?:javascript|js)?[ \t]*\r?\n([\s\S]*?)```/i.exec(reply);
    if (!m) return { text: reply.trim(), code: null };
    var text = (reply.slice(0, m.index) + reply.slice(m.index + m[0].length)).trim();
    return { text: text, code: m[1].trim() };
  }

  function askApproval(container) {
    return new Promise(function (resolve) {
      var bar = document.createElement("div");
      bar.className = "actions";
      var ok = document.createElement("button");
      ok.className = "btn-text-default submit primary";
      ok.textContent = "Apply";
      var no = document.createElement("button");
      no.className = "btn-text-default";
      no.textContent = "Discard";
      ok.onclick = function () { bar.remove(); resolve(true); };
      no.onclick = function () { bar.remove(); resolve(false); };
      bar.appendChild(ok);
      bar.appendChild(no);
      container.appendChild(bar);
      scrollDown();
    });
  }

  function remember(role, content) {
    state.history.push({ role: role, content: content });
    if (state.history.length > MAX_HISTORY) state.history = state.history.slice(-MAX_HISTORY);
  }

  function ask() {
    return EOAI.editor.readContext(state.editorType).then(function (context) {
      setStatus("Thinking…");
      var messages = [{ role: "system", content: EOAI.prompts.systemPrompt(state.editorType, context) }]
        .concat(state.history);
      return EOAI.llm.chat(messages);
    });
  }

  function handleReply(reply, attempt) {
    if (reply.finishReason === "length") {
      if (attempt >= MAX_FIXES) {
        addMessage("error", "The reply was too long and got cut off. Try splitting the request into smaller steps.");
        return Promise.resolve();
      }
      // Don't keep the truncated reply; ask for a compact complete script instead.
      remember("assistant", "(My previous reply was cut off before the script was complete.)");
      remember("user", "Send the complete script again in one code block, written more compactly: " +
               "use arrays and loops for repeated cells or slides, and keep comments short.");
      setStatus("Reply was too long, asking for a shorter version…");
      return ask().then(function (r) { return handleReply(r, attempt + 1); });
    }

    remember("assistant", reply.content);
    var parts = splitReply(reply.content);
    var review = el.review.checked;
    var bubble = addMessage("assistant", parts.text || (parts.code ? "Here is the change:" : "(empty reply)"),
                            review ? parts.code : null);
    if (!parts.code) return Promise.resolve();

    var approved = review ? askApproval(bubble) : Promise.resolve(true);
    return approved.then(function (yes) {
      if (!yes) {
        remember("user", "(I discarded that change.)");
        addMessage("applied", "Discarded.");
        return;
      }
      setStatus("Applying…");
      return EOAI.editor.applyScript(parts.code).then(function (result) {
        if (result && result.ok) {
          addMessage("applied", "✓ Applied. Press Ctrl+Z to undo.");
          return;
        }
        var error = (result && (result.error + (result.stack ? " (" + result.stack + ")" : ""))) || "unknown error";
        if (attempt >= MAX_FIXES) {
          addMessage("error", "The change could not be applied: " + error);
          return;
        }
        addMessage("applied", "That didn't work (" + (result && result.error) + "). Fixing…");
        remember("user", "The script failed inside the editor with this error:\n" + error +
                 "\nNothing from the failing statement onwards was applied, but earlier statements may have run." +
                 " Check the CURRENT FILE, then send a corrected full script.");
        setStatus("Fixing…");
        return ask().then(function (r) { return handleReply(r, attempt + 1); });
      });
    });
  }

  function send() {
    var text = el.input.value.trim();
    if (!text || state.busy || !state.ready) return;
    el.input.value = "";
    addMessage("user", text);
    remember("user", text);
    setBusy(true);
    setStatus("Reading the file…");
    ask()
      .then(function (reply) { return handleReply(reply, 0); })
      .catch(function (err) { addMessage("error", String(err && err.message || err)); })
      .then(function () { setStatus(""); setBusy(false); el.input.focus(); });
  }

  plugin.init = function () {
    el = {
      messages: $("messages"), input: $("input"), send: $("send"),
      clear: $("clear"), review: $("review"), status: $("status")
    };
    state.editorType = plugin.info.editorType;

    try {
      var model = EOAI.llm.configure(plugin.info.aiPluginSettings, plugin.info.jwt);
      state.ready = true;
      setStatus("Model: " + model.modelName);
    } catch (e) {
      addMessage("error", e.message);
    }
    setBusy(false);

    el.send.onclick = send;
    el.input.onkeydown = function (e) {
      if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); }
    };
    el.clear.onclick = function () {
      state.history = [];
      var nodes = el.messages.querySelectorAll(".msg:not(#welcome)");
      for (var i = 0; i < nodes.length; i++) nodes[i].remove();
      setStatus("");
    };
    el.input.focus();
  };

  // A panel with no buttons still receives "close" (-1) when the user closes it.
  plugin.button = function () { plugin.executeCommand("close", ""); };
})(window, document);
