/*
 * Euro-Office AI Assistant: editor bridge.
 * Copyright (C) 2026 the eurooffice-plugin-ai-assistant contributors.
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Reads a compact description of the open document (to give the model
 * context) and runs model-written Document Builder scripts inside the editor.
 */
(function (window) {
  "use strict";

  var MAX_ROWS = 120;
  var MAX_COLS = 30;
  var MAX_TEXT = 15000;

  // Each reader is source text evaluated inside the editor, where the
  // global `Api` is the Document Builder API. It must return a JSON string.
  var READERS = {
    cell:
      "(function(){" +
      "var out={};" +
      "try{" +
      "var ws=Api.GetActiveSheet();out.activeSheet=ws.GetName();" +
      "out.sheets=Api.GetSheets().map(function(s){return s.GetName();});" +
      "try{var sel=Api.GetSelection();out.selection=sel?sel.GetAddress(false,false,'xlA1',false):null;}catch(e){}" +
      "var used=ws.GetUsedRange();out.usedRange=used.GetAddress(false,false,'xlA1',false);" +
      "var rows=used.GetRowsCount?used.GetRowsCount():0,cols=used.GetColumnsCount?used.GetColumnsCount():0;" +
      "out.size={rows:rows,cols:cols};" +
      "var r=Math.min(rows||1," + MAX_ROWS + "),c=Math.min(cols||1," + MAX_COLS + ");" +
      "var cells=[];" +
      "for(var i=0;i<r;i++){var line=[];for(var j=0;j<c;j++){" +
      "var cell=used.GetCells(i+1,j+1);var f='';try{f=cell.GetFormula();}catch(e){}" +
      "var v=cell.GetValue();line.push(f&&String(f).charAt(0)==='='?f:v);}" +
      "cells.push(line);}" +
      "out.cells=cells;out.truncated=(rows>r||cols>c);" +
      "}catch(e){out.error=String(e);}" +
      "return JSON.stringify(out);})()",

    word:
      "(function(){" +
      "var out={};" +
      "try{" +
      "var d=Api.GetDocument();var n=d.GetElementsCount();out.elements=n;" +
      "var parts=[],len=0;" +
      "for(var i=0;i<n&&len<" + MAX_TEXT + ";i++){var e=d.GetElement(i);var t='';" +
      "try{t=e.GetText?e.GetText():'['+(e.GetClassType?e.GetClassType():'element')+']';}catch(x){t='[element]';}" +
      "parts.push(i+': '+t);len+=t.length;}" +
      "out.text=parts.join('\\n');out.truncated=(len>=" + MAX_TEXT + ");" +
      "try{var r=d.GetRangeBySelect();out.selection=r?r.GetText():'';}catch(x){out.selection='';}" +
      "}catch(e){out.error=String(e);}" +
      "return JSON.stringify(out);})()",

    slide:
      "(function(){" +
      "var out={};" +
      "try{" +
      "var p=Api.GetPresentation();var n=p.GetSlidesCount();out.slideCount=n;" +
      "try{out.currentSlide=p.GetCurSlideIndex();}catch(e){}" +
      "try{out.size={width:p.GetWidth(),height:p.GetHeight()};}catch(e){}" +
      "var slides=[];" +
      "for(var i=0;i<n&&i<40;i++){var s=p.GetSlideByIndex(i);var texts=[];" +
      "var shapes=s.GetAllShapes?s.GetAllShapes():[];" +
      "for(var j=0;j<shapes.length;j++){try{var c=shapes[j].GetDocContent();if(!c)continue;var t=[];" +
      "for(var k=0;k<c.GetElementsCount();k++){var el=c.GetElement(k);if(el.GetText)t.push(el.GetText());}" +
      "texts.push(t.join(' / '));}catch(x){}}" +
      "slides.push({index:i,shapes:shapes.length,texts:texts});}" +
      "out.slides=slides;" +
      "}catch(e){out.error=String(e);}" +
      "return JSON.stringify(out);})()"
  };

  function runInEditor(code, recalculate) {
    return new Promise(function (resolve) {
      var plugin = window.Asc.plugin;
      plugin.info.recalculate = recalculate !== false;
      plugin.executeCommand("command", code, function (result) {
        resolve(result);
      });
    });
  }

  function parse(result) {
    if (typeof result !== "string") return { error: "No result returned by the editor" };
    try { return JSON.parse(result); } catch (e) { return { error: "Unparseable editor result" }; }
  }

  /** A compact JSON description of the open document. */
  function readContext(editorType) {
    var reader = READERS[editorType];
    if (!reader) return Promise.resolve({ error: "Unsupported editor: " + editorType });
    return runInEditor(reader, false).then(parse);
  }

  /**
   * Runs a model-written script body. Exceptions are caught inside the editor
   * and reported back so the model can correct itself.
   */
  function applyScript(script) {
    var wrapped =
      "(function(){try{" +
      "(function(){\n" + script + "\n})();" +
      "return JSON.stringify({ok:true});" +
      "}catch(e){return JSON.stringify({ok:false,error:String(e&&e.message||e),stack:String(e&&e.stack||'').split('\\n').slice(0,3).join(' | ')});}" +
      "})()";
    return runInEditor(wrapped, true).then(function (result) {
      if (result === undefined) {
        // The editor refused the script (syntax error, or a long action was running).
        return { ok: false, error: "The editor did not run the script (likely a JavaScript syntax error)." };
      }
      return parse(result);
    });
  }

  function callMethod(name, args) {
    return new Promise(function (resolve) {
      window.Asc.plugin.executeMethod(name, args, function (result) { resolve(result); });
    });
  }

  /*
   * Change groups (the editor's "GroupActions"): everything run between
   * beginChange() and commitChange() becomes ONE undo step, and
   * rollbackChange() undoes all of it. While a group is open the document is
   * locked against other edits; builder scripts still run inside it.
   */
  function beginChange() { return callMethod("StartAction", ["GroupActions"]); }
  function commitChange() { return callMethod("EndAction", ["GroupActions", "", ""]); }
  function rollbackChange() { return callMethod("EndAction", ["GroupActions", "", "cancel"]); }

  /** The editor's API object. The plugin frame is same-origin with the editor frame. */
  function editorApi() {
    try {
      var p = window.parent;
      var api = (p.Asc && p.Asc.editor) || (p.g_asc_plugins && p.g_asc_plugins.api);
      if (api && typeof (api.Undo || api.asc_Undo) === "function") return api;
    } catch (e) { /* cross-origin or isolated: no access */ }
    return null;
  }

  /*
   * Discards the open change. Cancelling the group (rollbackChange) reverts
   * the data, but the spreadsheet editor then skips its usual undo
   * bookkeeping: the grid isn't repainted (deleted rows look gone while their
   * cells still hold values) and co-editors aren't told. So end the group as
   * one undo step and run the editor's real Undo on it instead, which repaints
   * and syncs like the toolbar's Undo button. Opening a group always creates
   * its own history point, so this never undoes an earlier user edit.
   */
  function undoChange() {
    var api = editorApi();
    if (!api) return rollbackChange();
    return commitChange().then(function () {
      (api.Undo || api.asc_Undo).call(api);
    });
  }

  /*
   * Gives the right-hand plugin panel a comfortable width the first time.
   * The editor keeps the panel width the user last dragged to in
   * localStorage ("<sse|de|pe>-rightmenu-width"), which this same-origin frame
   * shares. If the user never chose one, store ours (used every time a plugin
   * panel opens from now on) and apply it now the way the editor does after
   * a drag. A width the user picked is never overridden.
   */
  var WIDTH_KEY_PREFIX = { cell: "sse", word: "de", slide: "pe" };
  var EDITOR_MAX_PANEL_WIDTH = 596;  // the editor's own limit for the right panel

  function widenPanel(editorType, width, applyNow) {
    var prefix = WIDTH_KEY_PREFIX[editorType];
    if (!prefix) return;
    var key = prefix + "-rightmenu-width";
    try {
      if (window.localStorage.getItem(key) !== null) return;
      var p = window.parent;
      var target = Math.min(width, Math.floor(p.innerWidth / 2), EDITOR_MAX_PANEL_WIDTH);
      if (target < 260) return;
      window.localStorage.setItem(key, String(target));
      if (applyNow === false) return;

      var menu = p.document.getElementById("right-menu");
      if (menu && menu.offsetWidth < target && p.Common && p.Common.NotificationCenter) {
        menu.style.width = target + "px";
        p.Common.NotificationCenter.trigger("layout:changed", "rightmenu");
        if (p.Asc && p.Asc.editor && p.Asc.editor.asc_Resize) p.Asc.editor.asc_Resize();
      }
    } catch (e) { /* storage or parent unavailable: keep the editor's default */ }
  }

  /*
   * Autostart (services.CoAuthoring.plugins.autostart) keeps the plugin's
   * button in the right toolbar but also opens the panel with every document.
   * startedByAutostart() tells whether this run is that automatic start: the
   * plugin is listed for autostart and this is its first start in this editor
   * page (a later start is the user reopening it after closing it).
   */
  var APP_GLOBAL = { cell: "SSE", word: "DE", slide: "PE" };

  function startedByAutostart(guid) {
    var p;
    try {
      p = window.parent;
      if (p.__eoaiStarted) return Promise.resolve(false);
      p.__eoaiStarted = true;
    } catch (e) { return Promise.resolve(false); }
    // The editor reads the same file: /<server-version>/plugins.json.
    if (typeof fetch !== "function") return Promise.resolve(false);
    return fetch(new URL("../../plugins.json", window.location.href).href, { cache: "no-store" })
      .then(function (res) { return res.json(); })
      .then(function (json) { return (json.autostart || []).indexOf(guid) !== -1; })
      .catch(function () { return false; });
  }

  /**
   * Collapses the plugin's right-hand panel exactly as clicking its toolbar
   * button does: the panel hides, the plugin keeps running, the button stays.
   */
  function collapsePanel(editorType, guid) {
    return new Promise(function (resolve) {
      var tries = 0;
      (function attempt() {
        var view = null, btn = null;
        try {
          var app = window.parent[APP_GLOBAL[editorType]];
          var ctrl = app && app.getController && app.getController("RightMenu");
          view = ctrl && ctrl.rightmenu;
          btn = view && view.getPluginButton && view.getPluginButton(guid)[0];
        } catch (e) { /* editor internals unavailable */ }
        if (btn && btn.pressed) {
          btn.toggle(false);
          view.fireEvent("button:click", [btn]);
          return resolve(true);
        }
        if (++tries >= 30) return resolve(false);  // the button may not be ready yet; give up after ~3 s
        setTimeout(attempt, 100);
      })();
    });
  }

  window.EOAI = window.EOAI || {};
  window.EOAI.editor = {
    widenPanel: widenPanel,
    startedByAutostart: startedByAutostart,
    collapsePanel: collapsePanel,
    readContext: readContext,
    applyScript: applyScript,
    beginChange: beginChange,
    commitChange: commitChange,
    rollbackChange: rollbackChange,
    undoChange: undoChange,
    _readers: READERS
  };
})(window);
