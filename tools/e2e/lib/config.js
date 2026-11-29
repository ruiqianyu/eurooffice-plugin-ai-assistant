// Reads the local test config (outside the repo) and finds the browser.
"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");

const CONFIG = process.env.EOAI_E2E_CONFIG || path.join(os.homedir(), ".config/eoai-e2e/config.env");
const CACHE = path.join(os.homedir(), ".cache/eoai-e2e");

function load() {
  if (!fs.existsSync(CONFIG)) throw new Error("No config at " + CONFIG + ": run tools/e2e/setup-server.sh first.");
  const cfg = {};
  for (const line of fs.readFileSync(CONFIG, "utf8").split("\n")) {
    const m = /^\s*([A-Z0-9_]+)=(.*)$/.exec(line);
    if (m) cfg[m[1]] = m[2].trim().replace(/^(['"])(.*)\1$/, "$2");
  }
  for (const k of ["EOAI_NC_URL", "EOAI_TEST_USER", "EOAI_TEST_PASSWORD"]) {
    if (!cfg[k]) throw new Error(k + " is empty in " + CONFIG + ": run tools/e2e/setup-server.sh.");
  }
  cfg.EOAI_NC_URL = cfg.EOAI_NC_URL.replace(/\/+$/, "");
  return cfg;
}

/** The newest Playwright Chromium build in the cache, or EOAI_CHROME. */
function chromePath() {
  if (process.env.EOAI_CHROME) return process.env.EOAI_CHROME;
  const base = path.join(os.homedir(), ".cache/ms-playwright");
  const builds = fs.existsSync(base) ? fs.readdirSync(base).filter((d) => /^chromium-\d+$/.test(d)) : [];
  builds.sort((a, b) => +b.split("-")[1] - +a.split("-")[1]);
  for (const b of builds) {
    const exe = path.join(base, b, "chrome-linux64/chrome");
    if (fs.existsSync(exe)) return exe;
  }
  throw new Error("No Chromium found: run `npx playwright-core install chromium` in tools/e2e, or set EOAI_CHROME.");
}

module.exports = { load, chromePath, CACHE, PORT: +(process.env.EOAI_E2E_PORT || 9339) };
