/*
 * Euro-Office AI Assistant: model client.
 * Copyright (C) 2026 the eurooffice-plugin-ai-assistant contributors.
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * All model calls go through the document server's built-in AI proxy
 * (POST /ai-proxy). The proxy verifies the editor session token, checks the
 * target against the configured providers and adds the provider key, so no
 * credential ever reaches the browser. Provider/model come from the server's
 * `aiSettings` (see deploy/local-production-linux.json.example).
 *
 * Replies are streamed (OpenAI server-sent events). Servers that ignore
 * `stream: true` and answer with plain JSON are handled too.
 */
(function (window) {
  "use strict";

  var ACTION_KEY = "eoaiAssistant";
  var cfg = null;

  function configure(settingsJson, jwt) {
    var settings = settingsJson;
    if (typeof settings === "string") {
      try { settings = JSON.parse(settings); } catch (e) { settings = null; }
    }
    if (!settings) throw new Error("The server has no AI settings. Ask your administrator to configure aiSettings.");
    if (!jwt) throw new Error("No editor session token. Token security (JWT) must be enabled on the document server.");

    var actions = settings.actions || {};
    var modelId = (actions[ACTION_KEY] && actions[ACTION_KEY].model) || null;
    if (!modelId) {
      for (var k in actions) {
        if (actions.hasOwnProperty(k) && actions[k] && actions[k].model) { modelId = actions[k].model; break; }
      }
    }
    if (!modelId) throw new Error("No model configured in aiSettings.actions.");

    var models = settings.models || [];
    var model = null;
    for (var i = 0; i < models.length; i++) {
      if (models[i].id === modelId) { model = models[i]; break; }
    }
    var providers = settings.providers || {};
    var providerName = (model && model.provider) || Object.keys(providers)[0];
    var provider = providers[providerName];
    if (!provider || !provider.url) throw new Error("Provider '" + providerName + "' is not configured in aiSettings.providers.");

    var proxy = settings.proxy ? new URL(settings.proxy, window.location.href).href
                               : new URL("/ai-proxy", window.location.href).href;

    cfg = {
      proxy: proxy,
      jwt: jwt,
      target: provider.url.replace(/\/+$/, "") + "/chat/completions",
      model: modelId,
      modelName: (model && model.name) || modelId,
      // Optional, for reasoning models: "low" | "medium" | "high". Sent only when set.
      reasoningEffort: (model && model.reasoningEffort) || null
    };
    return { model: cfg.model, modelName: cfg.modelName };
  }

  function errorMessage(status, json, text) {
    var err = json && (json.error || json.detail);
    var msg = (err && (err.message || err)) || (text || "").slice(0, 300) || ("HTTP " + status);
    return "AI request failed (" + status + "): " + (typeof msg === "string" ? msg : JSON.stringify(msg));
  }

  /** Plain JSON answer: an error, or a server that does not stream. */
  function readJson(res, handlers) {
    return res.text().then(function (text) {
      var json = null;
      try { json = JSON.parse(text); } catch (e) { /* not JSON */ }
      if (!res.ok || !json || json.error || !json.choices) throw new Error(errorMessage(res.status, json, text));
      var choice = json.choices[0] || {};
      var content = (choice.message && choice.message.content) || "";
      if (handlers.onContent) handlers.onContent(content);
      return { content: content, finishReason: choice.finish_reason, usage: json.usage || null };
    });
  }

  /** OpenAI-style server-sent events: `data: {chunk}` lines, ending with `data: [DONE]`. */
  function readStream(res, handlers, started) {
    var reader = res.body.getReader();
    var decoder = new TextDecoder();
    var buffer = "", content = "", reasoningChars = 0, finishReason = null, usage = null;

    function handleLine(line) {
      line = line.trim();
      if (line.indexOf("data:") !== 0) return;
      var data = line.slice(5).trim();
      if (!data || data === "[DONE]") return;
      var chunk;
      try { chunk = JSON.parse(data); } catch (e) { return; }
      if (chunk.error) throw new Error(errorMessage(res.status, chunk, data));
      if (chunk.usage) usage = chunk.usage;
      var choice = chunk.choices && chunk.choices[0];
      if (!choice) return;
      var delta = choice.delta || {};
      var thinking = delta.reasoning || delta.reasoning_content;
      if (thinking) {
        reasoningChars += thinking.length;
        if (handlers.onReasoning) handlers.onReasoning(reasoningChars);
      }
      if (delta.content) {
        content += delta.content;
        if (handlers.onContent) handlers.onContent(content);
      }
      if (choice.finish_reason) finishReason = choice.finish_reason;
    }

    // A stream cut off midway rejects with a browser-specific message
    // ("Error in input stream", "network error"); say what happened instead.
    function cutOff(err) {
      if (err && err.name === "AbortError") throw err;
      var s = Math.round((Date.now() - started) / 1000);
      var after = s >= 90 ? Math.round(s / 60) + " minutes" : s + " seconds";
      throw new Error("The connection to the AI service was cut off after " + after +
        (content ? ", before the reply was complete" : "") +
        ". Try again" + (s >= 240 ? ", or split the request into smaller steps" : "") + ".");
    }

    function pump() {
      return reader.read().catch(cutOff).then(function (r) {
        if (r.done) {
          buffer += decoder.decode();
          if (buffer) handleLine(buffer);
          return { content: content, finishReason: finishReason, usage: usage };
        }
        buffer += decoder.decode(r.value, { stream: true });
        var lines = buffer.split(/\r?\n/);
        buffer = lines.pop();
        for (var i = 0; i < lines.length; i++) handleLine(lines[i]);
        return pump();
      });
    }
    return pump();
  }

  /**
   * Sends a chat completion. handlers: { onReasoning(chars), onContent(fullText), signal }.
   * Resolves to { content, finishReason, usage }.
   */
  function chat(messages, handlers) {
    if (!cfg) return Promise.reject(new Error("AI is not configured."));
    handlers = handlers || {};
    var started = Date.now();
    var payload = {
      model: cfg.model,
      messages: messages,
      temperature: 0.2,
      // Reasoning models spend part of this budget thinking before the script.
      max_tokens: 16000,
      stream: true
    };
    if (cfg.reasoningEffort) payload.reasoning_effort = cfg.reasoningEffort;
    return fetch(cfg.proxy, {
      method: "POST",
      signal: handlers.signal,
      headers: { "Authorization": "Bearer " + cfg.jwt, "Content-Type": "application/json" },
      body: JSON.stringify({
        target: cfg.target,
        method: "POST",
        headers: { "Content-Type": "application/json", "Accept": "text/event-stream" },
        data: JSON.stringify(payload)
      })
    }).then(function (res) {
      var type = res.headers.get("content-type") || "";
      if (res.ok && res.body && type.indexOf("text/event-stream") !== -1) return readStream(res, handlers, started);
      return readJson(res, handlers);
    });
  }

  window.EOAI = window.EOAI || {};
  window.EOAI.llm = { configure: configure, chat: chat };
})(window);
