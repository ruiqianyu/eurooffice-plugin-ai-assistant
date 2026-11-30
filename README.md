# AI Assistant plugin for Euro-Office

A chat panel for the [Euro-Office](https://github.com/euro-office) spreadsheet, document and
presentation editors. You describe what you want ("create a monthly budget with a chart",
"turn this outline into five slides", "add a total row and format as currency"), and the
assistant writes and runs a Document Builder script that makes the change in the open file.
Every change is a normal edit you can undo with Ctrl+Z.

> Status: proof of concept (v0.1). Not yet production-ready.

## How it works

```
Assistant panel (this plugin, in the browser)
   │  POST /ai-proxy, authenticated with the editor session token (JWT)
   ▼
Euro-Office document server: built-in AI proxy
   │  checks the session token, allows only configured providers, adds the provider key
   ▼
Any OpenAI-compatible endpoint: POST {url}/chat/completions
   (a model server such as vLLM or Ollama, a hosted API, or an LLM gateway in front of them)
```

The plugin speaks only the OpenAI chat-completions protocol and has no dependency on any
particular provider or gateway. To get per-customer keys, budgets, usage tracking or provider
failover, put a gateway such as [Otari](https://github.com/mozilla-ai/otari) or LiteLLM between
the document server and your models. The plugin needs no changes for that.

1. The plugin reads a compact description of the open file: cells and formulas, paragraphs, or slide texts.
2. It sends that, your request and recent conversation to the model through the document server's AI proxy.
3. The model answers with a short explanation and a JavaScript snippet that uses the Document Builder API (`Api`).
4. The plugin runs the snippet inside the editor as one grouped change. If it fails, the partial
   change is rolled back and the error goes back to the model, which corrects it (up to two retries).
5. With **Ask before keeping changes** (on by default), the change appears in the file and the panel
   asks **Keep** or **Undo**. Undo rolls the whole change back; a kept change is a single undo step
   (Ctrl+Z). With it off, changes are kept immediately.

Replies stream into the panel as they're generated: a timer while the model is thinking, the
explanation as it's written, then progress while the change is prepared. **Stop** cancels a request.

No API key ever reaches the browser. The plugin talks only to the document server, which
holds the provider credentials in its `aiSettings`.

## Requirements

- Euro-Office Document Server 9.2 or newer, with token security (JWT) enabled. This is the default with the Nextcloud connector.
- An OpenAI-compatible chat-completions endpoint. Models that write JavaScript well give the best results.
  Replies are streamed (`stream: true`, server-sent events); servers that ignore streaming and
  return plain JSON work too. Reverse proxies in front of the document server must not buffer
  `text/event-stream` responses, or the reply will appear all at once at the end.

## Install

### 1. Plugin

Mount the `plugin/` folder into the document server's plugin directory, for example with Docker Compose:

```yaml
  eurooffice:
    volumes:
      - ./eurooffice-plugin-ai-assistant/plugin:/var/www/euro-office/documentserver/sdkjs-plugins/ai-assistant:ro
```

The document server lists every folder in `sdkjs-plugins` that contains a `config.json`.
The assistant then appears under the **Plugins** tab in the editors and opens in the right-hand panel.

### 2. Document server AI settings

Copy [`deploy/local-production-linux.json.example`](deploy/local-production-linux.json.example)
to `local-production-linux.json` and fill in:

- `providers.llm.url`: the base URL of your OpenAI-compatible endpoint, up to and including the
  version path (for example `https://api.openai.com/v1`, `http://vllm:8000/v1`, or a gateway URL).
  The plugin appends `/chat/completions`.
- `providers.llm.key`: the API key for that endpoint. The document server sends it as a Bearer token.
- the model name, in both `models[].id` and `actions.eoaiAssistant.model`.
- optionally `models[].reasoningEffort` (`"low"`, `"medium"` or `"high"`) for a reasoning model.
  The plugin then sends it as `reasoning_effort`. Some models think for thousands of tokens by default,
  which makes large requests slow or exhausts the reply budget. `"low"` is usually enough for writing
  editor scripts. Leave it out for models that don't support it.
- `timeout`: how long the document server waits for a reply. Slow models can stream for several
  minutes on a large request. When the timeout cuts a reply off, Euro-Office 9.3.7 also restarts its
  document service, so allow plenty of time (the example uses 15 minutes).

The document server only forwards requests whose target starts with a configured provider URL.
If the endpoint is on a private network (for example another container), the document server
needs `ALLOW_PRIVATE_IP_ADDRESS=true`.

Mount the file read-only:

```yaml
  eurooffice:
    volumes:
      - ./local-production-linux.json:/etc/euro-office/documentserver/local-production-linux.json:ro
```

The document server loads this file on top of its default configuration. Recreate the container
(or restart its `docservice` process) to apply it. The plugin uses the model in
`aiSettings.actions.eoaiAssistant`.

Users open the assistant from the **Plugins** tab. While it runs, its button also sits in the
right toolbar to collapse and expand the panel. Don't list the plugin in
`services.CoAuthoring.plugins.autostart`: starting it with the document can leave a right-toolbar
button with no panel behind it, and clicking that button crashes the editor (Euro-Office 9.3.7).

The first time the panel opens it widens itself to 420 px (at most half the window), unless the
user has already dragged the panel to a width of their own, which the editor remembers.

### 3. Reverse proxy (recommended)

The document server marks everything under `sdkjs-plugins/` as `Cache-Control: immutable` for a
year, so browsers never fetch a newer version of the plugin. If you update the plugin, serve its
folder with `no-cache` from your reverse proxy, and don't buffer `/ai-proxy` so replies stream.
For nginx in front of the document server:

```nginx
location ~ ^(/[\d]+\.[\d]+\.[\d]+[.-][\w]+)?/sdkjs-plugins/ai-assistant/ {
    proxy_pass http://documentserver;
    proxy_hide_header Cache-Control;
    add_header Cache-Control "no-cache" always;
}

location ~ ^(/[\d]+\.[\d]+\.[\d]+[.-][\w]+)?/ai-proxy {
    proxy_pass http://documentserver;
    proxy_buffering off;
    proxy_read_timeout 300s;
}
```

Browsers that already cached an older version have to clear their cache for the office site once.

## Development

The plugin is plain JavaScript with no build step. Edit the files in `plugin/`, then reload the
editor. The document server caches `plugins.json` for a few minutes.

**Releasing:** run `tools/bump-version.sh X.Y.Z` (sets the version in `plugin/config.json` and
`plugin/boot.js`). Reloading the editor is enough to pick up a release; the panel's status line
shows the running version.

**Why the loader:** the document server's service worker (`document_editor_service_worker.js`)
caches everything under `/<server-version>/sdkjs-plugins/` cache-first until the document server
itself is upgraded, so a changed `index.html` never reaches browsers that already have it. The
plugin's `index.html` is therefore a tiny, never-changing shell that loads `boot.js` from the
unversioned path (`/sdkjs-plugins/...`, which the worker ignores) with a per-minute query, and
`boot.js` loads the current release with `?v=<version>`. Keep `index.html` unchanged; put markup
in `scripts/app.js`.

**Testing:** [`tools/e2e/`](tools/e2e/README.md) drives the plugin in a live editor from the
command line (open a fresh file, send a prompt, inspect the panel, the file and the model's raw
reply). `tools/fetch-editor-src.sh` keeps a searchable, pretty-printed copy of the editor code.

- `plugin/scripts/editor.js` reads document context and runs scripts in the editor.
- `plugin/scripts/prompts.js` holds the system prompts and the per-editor API cheat sheets.
- `plugin/scripts/llm.js` is the chat-completions client that goes through `/ai-proxy`.
- `plugin/scripts/app.js` is the chat panel UI and the apply/fix loop.

## License

AGPL-3.0-or-later; see [LICENSE](LICENSE). `plugin/vendor/plugins.js` is the editor plugin SDK,
licensed under Apache-2.0; see [NOTICE](NOTICE).

This project is independent and is not affiliated with or endorsed by Euro-Office, Nextcloud,
IONOS, Open-Xchange or Ascensio System SIA (ONLYOFFICE).
