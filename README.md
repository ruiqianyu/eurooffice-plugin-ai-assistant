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
LLM gateway (Otari, optional but recommended): keys per customer, budgets, usage, routing
   ▼
Model provider: a hosted API or your own OpenAI-compatible model server
```

1. The plugin reads a compact description of the open file: cells and formulas, paragraphs, or slide texts.
2. It sends that, your request and recent conversation to the model through the document server's AI proxy.
3. The model answers with a short explanation and a JavaScript snippet that uses the Document Builder API (`Api`).
4. The plugin runs the snippet inside the editor. If it fails, the error goes back to the model, which corrects it (up to two retries).
5. Turn on **Review before applying** to see each script and approve it before it runs.

No API key ever reaches the browser. The plugin talks only to the document server, which
holds the provider credentials in its `aiSettings`.

## Requirements

- Euro-Office Document Server 9.2 or newer, with token security (JWT) enabled. This is the default with the Nextcloud connector.
- An OpenAI-compatible chat-completions endpoint. Models that write JavaScript well give the best results.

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

### 2. Gateway (Otari)

See [`deploy/otari/`](deploy/otari/): a Compose file running [Otari](https://github.com/mozilla-ai/otari)
with PostgreSQL. Copy `.env.example` to `.env`, fill in the secrets and the provider key, then run
`docker compose up -d`. The model is exposed as the stable alias `office-assistant`, so switching
providers, for example from a hosted API to your own model server, only changes the Otari config.

### 3. Document server AI settings

Copy [`deploy/eurooffice/local-production-linux.json.example`](deploy/eurooffice/local-production-linux.json.example)
to `local-production-linux.json`, set the gateway key, and mount it read-only:

```yaml
  eurooffice:
    volumes:
      - ./local-production-linux.json:/etc/euro-office/documentserver/local-production-linux.json:ro
```

The document server loads this file on top of its default configuration. Recreate the container
to apply it. The plugin uses the model in `aiSettings.actions.eoaiAssistant`.

## Development

The plugin is plain JavaScript with no build step. Edit the files in `plugin/`, then reload the
editor. The document server caches `plugins.json` for a few minutes.

- `plugin/scripts/editor.js` reads document context and runs scripts in the editor.
- `plugin/scripts/prompts.js` holds the system prompts and the per-editor API cheat sheets.
- `plugin/scripts/llm.js` is the chat-completions client that goes through `/ai-proxy`.
- `plugin/scripts/app.js` is the chat panel UI and the apply/fix loop.

## License

AGPL-3.0-or-later; see [LICENSE](LICENSE). `plugin/vendor/plugins.js` is the editor plugin SDK,
licensed under Apache-2.0; see [NOTICE](NOTICE).

This project is independent and is not affiliated with or endorsed by Euro-Office, Nextcloud,
IONOS, Open-Xchange, Ascensio System SIA (ONLYOFFICE) or Mozilla.
