/*
 * Euro-Office AI Assistant: chat panel.
 * Copyright (C) 2026 the eurooffice-plugin-ai-assistant contributors.
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
(function (window, document) {
  "use strict";

  var MAX_HISTORY = 12;   // messages kept for follow-ups
  var MAX_FIXES = 2;      // automatic retries when a script fails or a reply is cut off

  var EOAI = window.EOAI;
  var plugin = window.Asc.plugin;
  var state = { editorType: null, history: [], busy: false, ready: false, controller: null, modelLabel: "" };
  var el = {};

  function $(id) { return document.getElementById(id); }

  function setStatus(text) { el.status.textContent = text || ""; }

  function setBusy(busy) {
    state.busy = busy;
    el.send.textContent = busy ? "Stop" : "Send";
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
    return b;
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
      if (parts.code === null) return bubble.set(parts.text, null, null);
      if (parts.closed) return bubble.set(parts.text, el.review.checked ? parts.code : null, null);
      var lines = parts.code.split("\n").length;
      bubble.set(parts.text, el.review.checked ? parts.code : null,
                 "Writing the script… " + lines + (lines === 1 ? " line" : " lines"));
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

  function askApproval(bubble) {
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
      bubble.el.appendChild(bar);
      scrollDown();
    });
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
    var review = el.review.checked;
    var code = parts.closed || parts.code ? (parts.code || "").trim() : null;
    bubble.set(parts.text || (code ? "Here is the change:" : "(empty reply)"), review ? code : null, null);
    if (!code) return Promise.resolve();

    var approved = review ? askApproval(bubble) : Promise.resolve(true);
    return approved.then(function (yes) {
      if (!yes) {
        remember("user", "(I discarded that change.)");
        addMessage("applied", "Discarded.");
        return;
      }
      setStatus("Applying…");
      return EOAI.editor.applyScript(code).then(function (res) {
        setStatus(state.modelLabel);
        if (res && res.ok) {
          addMessage("applied", "✓ Applied. Press Ctrl+Z to undo.");
          return;
        }
        var error = (res && (res.error + (res.stack ? " (" + res.stack + ")" : ""))) || "unknown error";
        if (attempt >= MAX_FIXES) {
          addMessage("error", "The change could not be applied: " + error);
          return;
        }
        addMessage("applied", "That didn't work (" + (res && res.error) + "). Fixing…");
        remember("user", "The script failed inside the editor with this error:\n" + error +
                 "\nNothing from the failing statement onwards was applied, but earlier statements may have run." +
                 " Check the CURRENT FILE, then send a corrected full script.");
        return ask().then(function (r) { return handleReply(r, attempt + 1); });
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

  plugin.init = function () {
    el = {
      messages: $("messages"), input: $("input"), send: $("send"),
      clear: $("clear"), review: $("review"), status: $("status")
    };
    state.editorType = plugin.info.editorType;

    try {
      var model = EOAI.llm.configure(plugin.info.aiPluginSettings, plugin.info.jwt);
      state.ready = true;
      state.modelLabel = "Model: " + model.modelName;
      setStatus(state.modelLabel);
    } catch (e) {
      addMessage("error", e.message);
    }
    setBusy(false);

    el.send.onclick = send;
    el.input.onkeydown = function (e) {
      if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); }
    };
    el.clear.onclick = function () {
      if (state.busy) return;
      state.history = [];
      var nodes = el.messages.querySelectorAll(".msg:not(#welcome)");
      for (var i = 0; i < nodes.length; i++) nodes[i].remove();
      setStatus(state.modelLabel);
    };
    el.input.focus();
  };

  // A panel with no buttons still receives "close" (-1) when the user closes it.
  plugin.button = function () { plugin.executeCommand("close", ""); };
})(window, document);
