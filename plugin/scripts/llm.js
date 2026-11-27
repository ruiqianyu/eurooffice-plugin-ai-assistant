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
      modelName: (model && model.name) || modelId
    };
    return { model: cfg.model, modelName: cfg.modelName };
  }

  function chat(messages, options) {
    if (!cfg) return Promise.reject(new Error("AI is not configured."));
    options = options || {};
    var payload = {
      model: cfg.model,
      messages: messages,
      temperature: options.temperature === undefined ? 0.2 : options.temperature,
      // Reasoning models spend part of this budget thinking before the script.
      max_tokens: options.maxTokens || 16000,
      stream: false
    };
    return fetch(cfg.proxy, {
      method: "POST",
      headers: { "Authorization": "Bearer " + cfg.jwt, "Content-Type": "application/json" },
      body: JSON.stringify({
        target: cfg.target,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        data: JSON.stringify(payload)
      })
    }).then(function (res) {
      return res.text().then(function (text) {
        var json = null;
        try { json = JSON.parse(text); } catch (e) { /* not JSON */ }
        if (!res.ok || !json || json.error || !json.choices) {
          var msg = (json && json.error && (json.error.message || json.error)) || text.slice(0, 300) || res.statusText;
          throw new Error("AI request failed (" + res.status + "): " + msg);
        }
        var choice = json.choices[0] || {};
        return {
          content: (choice.message && choice.message.content) || "",
          finishReason: choice.finish_reason,
          usage: json.usage || null
        };
      });
    });
  }

  window.EOAI = window.EOAI || {};
  window.EOAI.llm = { configure: configure, chat: chat };
})(window);
