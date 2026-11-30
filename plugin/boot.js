/*
 * Euro-Office AI Assistant: loader.
 * Copyright (C) 2026 the eurooffice-plugin-ai-assistant contributors.
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * index.html loads this file fresh on every open (at most a minute old) from
 * the unversioned plugin path. It loads the current release's files with a
 * ?v= query, so browsers and CDNs can cache them but never serve a stale copy.
 */
(function () {
  "use strict";

  var VERSION = "0.5.4";  // set by tools/bump-version.sh
  var base = window.EOAI_BASE || "";
  var q = "?v=" + VERSION;

  document.write('<link rel="stylesheet" href="' + base + "styles.css" + q + '">');

  // Our scripts first: they don't touch Asc.plugin while loading. The SDK
  // (vendor/plugins.js) then creates Asc.plugin, and attach() runs right
  // after it, before the editor's init message can arrive.
  ["scripts/prompts.js", "scripts/editor.js", "scripts/llm.js", "scripts/app.js", "vendor/plugins.js"]
    .forEach(function (file) {
      document.write('<script src="' + base + file + q + '"><\/script>');
    });
  document.write("<script>window.EOAI.attach();<\/script>");
})();
