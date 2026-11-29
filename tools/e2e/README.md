# Browser test harness

Drives the plugin in a real Euro-Office editor (through Nextcloud) from the command line.
A background Chromium stays logged in with editors open, so each step takes about a second
instead of a fresh login and editor load.

## One-time setup

```sh
cd tools/e2e && npm install
npx playwright-core install chromium   # skip if ~/.cache/ms-playwright already has a chromium build
./setup-server.sh                      # first run creates ~/.config/eoai-e2e/config.env: fill it in, run again
```

`setup-server.sh` creates a dedicated Nextcloud test user with a generated password, and
blank `docx`/`xlsx`/`pptx` fixtures in its `e2e/` folder, copied from the document server's own
templates. Server details and the password stay in `~/.config/eoai-e2e/config.env`, outside
the repo. The script is idempotent: rerun it after rebuilding the server.

## Use

```sh
./eo start                  # background browser; quits by itself after 60 idle minutes
./eo open slide             # fresh copy of blank.pptx in its own tab (also: word, cell)
./eo plugin start
./eo send "Add a title slide called Quarterly review"
./eo state                  # panel status, last messages, right-menu pane, focus
./eo click plugin 'button:has-text("Keep")'
./eo doc                    # the file's contents as the plugin reads them
./eo ai                     # what the model returned: reply text, finish reason, token usage
./eo shot after-keep        # screenshot (prints the path)
./eo logs                   # console errors and /ai-proxy statuses since the last call
./eo stop
```

Run `./eo help` for every command. Commands go to the most recently opened tab. Pass `--tab word|cell|slide`
for another tab, or switch the default with `./eo use`.

- **Frames** are `top` (Nextcloud), `editor` (the editor UI and its globals: `DE`/`SSE`/`PE`,
  `Asc.editor`) and `plugin` (the panel: `EOAI`, `Asc.plugin`).
  `./eo eval editor 'return PE.getController("RightMenu").rightmenu.GetActivePane()'`
- **Clicks are real mouse clicks** at the element's position. They go through overlays and focus
  handling like a user's would, which matters for focus bugs. `click` takes CSS or Playwright
  selectors; `mouse` takes frame coordinates.
- **New plugin code:** after deploying, `./eo plugin restart` loads it into the open tab, or
  `./eo open <type>` for a clean editor. `state` shows the running version.
- **Test files** go to `e2e/runs/` of the test user and are deleted when the session starts
  (`./eo purge` deletes them on demand).
- **Headless limits:** a headless browser has no real window focus, so some focus behaviour differs
  from a desktop browser. With Xvfb installed, `HEADED=1 xvfb-run ./eo start` runs a real browser
  window off-screen.

Files: `session.js` (the background browser and its HTTP API on 127.0.0.1:9339), `eo` (client),
`lib/config.js` (config and browser lookup), `setup-server.sh`. The session log is
`~/.cache/eoai-e2e/session.log`, and screenshots go to `~/.cache/eoai-e2e/shots/`.

## Editor source

`../fetch-editor-src.sh` copies the document server's editor bundles (web-apps `app.js` and sdkjs
`sdk-all.js` for each editor) to `~/.cache/eurooffice-src/<build>/` and pretty-prints them, so a
search takes milliseconds instead of scanning multi-megabyte minified lines. `current` links to the
latest build. Rerun it after upgrading the document server.
