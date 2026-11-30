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
  var MAX_SHAPE_TEXT = 300;

  /**
   * Presentation reader. Runs inside the editor (it is sent as source text, so
   * it can only use its argument and the editor's globals). Lists every object
   * on each slide in GetAllDrawings() order with its position and size in EMU,
   * colours and text, plus what the user has selected, so the model can find
   * the object meant and keep or change its look.
   */
  function readSlides(maxShapeText) {
    function hex(rgba) {
      return rgba ? "#" + [rgba.R, rgba.G, rgba.B].map(function (v) { return (256 | v).toString(16).slice(1); }).join("") : null;
    }
    // A fill as "#rrggbb" or {gradient: [...]}; theme colours are resolved
    // with `theme` ({theme, map}) when given (shape fills come back resolved).
    function fillColor(uni, theme) {
      var f = uni && uni.fill;
      if (!f) return null;
      try { if (theme) uni.check(theme.theme, theme.map); } catch (e) {}
      if (f.color) return hex(f.color.RGBA);
      if (f.colors) return { gradient: f.colors.map(function (g) { return hex(g.color && g.color.RGBA); }) };
      return null;
    }
    function apiFill(apiFill, drawing) {
      if (!apiFill) return null;
      var type = apiFill.GetType();
      if (type === "nofill") return "none";
      return fillColor(apiFill.UniFill, drawing) || type;
    }
    // Look of the first run with text: the colour as shown (inherited theme
    // colours included), size in points, bold.
    function textLook(content, theme) {
      for (var k = 0; k < content.GetElementsCount(); k++) {
        var para = content.GetElement(k);
        if (!para.GetElementsCount) continue;
        for (var r = 0; r < para.GetElementsCount(); r++) {
          var run = para.GetElement(r);
          if (!run.GetText || !run.GetText() || !run.Run) continue;
          var pr = run.Run.Get_CompiledPr(false), look = { size: pr.FontSize };
          if (pr.Bold) look.bold = true;
          var c = pr.Unifill ? fillColor(pr.Unifill, theme) : null;
          if (!c && pr.Color) c = hex({ R: pr.Color.r, G: pr.Color.g, B: pr.Color.b });
          if (c) look.color = c;
          return look;
        }
      }
      return null;
    }

    var out = {};
    try {
      var p = Api.GetPresentation(), n = p.GetSlidesCount();
      out.slideCount = n;
      try { out.currentSlide = p.GetCurSlideIndex(); } catch (e) {}
      try { out.size = { width: p.GetWidth(), height: p.GetHeight() }; } catch (e) {}
      var ids = {}, slides = [];
      for (var i = 0; i < n && i < 40; i++) {
        var s = p.GetSlideByIndex(i), objs = [], slide = { index: i };
        var ds = s.GetAllDrawings ? s.GetAllDrawings() : [];
        for (var j = 0; j < ds.length; j++) {
          var d = ds[j], o = { i: j }, theme = null, raw = d.Drawing;
          try { theme = { theme: d.Drawing.Get_Theme(), map: d.Drawing.Get_ColorMap() }; } catch (x) {}
          try { o.type = d.GetClassType(); } catch (x) {}
          try { o.name = d.GetName(); } catch (x) {}
          try { o.x = d.GetPosX(); o.y = d.GetPosY(); o.w = d.GetWidth(); o.h = d.GetHeight(); } catch (x) {}
          // Preset shape (rect, roundRect, ellipse...) and a roundRect's corner radius.
          try {
            var geom = d.GetGeometry && d.GetGeometry();
            var preset = geom && geom.GetPreset();
            if (preset) o.geometry = preset;
            // As a length in EMU (the adjust value is a share of the shorter side).
            if (preset === "roundRect") {
              o.cornerRadius = Math.round(Math.min(d.GetWidth(), d.GetHeight()) * geom.GetAdjValue("adj") / 100000);
            }
          } catch (x) {}
          try { if (d.GetFill) o.fill = apiFill(d.GetFill()); } catch (x) {}
          // Vertical text alignment (the editor's "Vertical align"), from the
          // body properties as shown, inherited layout values included.
          try {
            var bodyPr = d.GetDocContent && raw && raw.getBodyPr && raw.getBodyPr();
            var anchor = bodyPr && { 0: "bottom", 1: "center", 2: "distributed", 3: "justified", 4: "top" }[bodyPr.anchor];
            if (anchor) o.valign = anchor;
          } catch (x) {}
          try {
            var line = d.GetLine && d.GetLine();
            var lineFill = line && apiFill(line.GetFill());
            if (lineFill && lineFill !== "none" && line.Ln && line.Ln.w) o.line = { color: lineFill, width: line.Ln.w };
            else if (d.GetLine) o.line = "none";
          } catch (x) {}
          try {
            var c = d.GetDocContent && d.GetDocContent();
            if (c) {
              var t = [];
              for (var k = 0; k < c.GetElementsCount(); k++) {
                var el = c.GetElement(k);
                if (el.GetText) t.push(String(el.GetText()).trim());
              }
              o.text = t.join(" / ").slice(0, maxShapeText);
              var look = textLook(c, theme);
              if (look) o.textStyle = look;
            }
          } catch (x) {}
          try { ids[d.GetInternalId()] = { slide: i, i: j }; } catch (x) {}
          objs.push(o);
        }
        try {
          var bg = s.Slide.cSld.Bg;
          var bgFill = bg && bg.bgPr && fillColor(bg.bgPr.Fill, { theme: s.Slide.getTheme(), map: s.Slide.getColorMap() });
          if (bgFill) slide.background = bgFill;
        } catch (x) {}
        slide.objects = objs;
        slides.push(slide);
      }
      out.slides = slides;
      // What the user has selected: objects on the slide, or slides in the thumbnails.
      try {
        var sel = Api.GetSelection(), st = sel.GetType();
        out.selection = { type: st };
        if (st === "shapes" || st === "text") {
          out.selection.objects = sel.GetShapes().map(function (d) { return ids[d.GetInternalId()] || { name: d.GetName() }; });
        } else if (st === "slides") {
          out.selection.slides = sel.GetSlides().map(function (s) { return s.GetSlideIndex(); });
        }
      } catch (e) {}
    } catch (e) { out.error = String(e); }
    return JSON.stringify(out);
  }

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

    slide: "(" + readSlides.toString() + ")(" + MAX_SHAPE_TEXT + ")"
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

  /*
   * Fix-ups for Document Builder quirks (Euro-Office 9.3.7), installed before
   * each script. Sent as source text: runs inside the editor, where scripts
   * see a stand-in `window`, so it uses AscBuilder rather than window.AscBuilder.
   */
  function builderFixes() {
    if (typeof AscBuilder === "undefined") return;

    // New text (a shape, table cell or blank document) always holds one empty
    // paragraph, and RemoveAllElements() leaves one too. Push() appends after
    // it, so pushed text started on the second line. When the content is just
    // that empty paragraph, the first Push() replaces it.
    function replaceBlankOnPush(proto) {
      // Own property: ApiDocument inherits ApiDocumentContent's marker.
      if (!proto || !proto.Push || Object.prototype.hasOwnProperty.call(proto, "__eoaiPush")) return;
      var push = proto.Push;
      proto.Push = function (element) {
        var blank = false;
        try {
          var first = this.GetElementsCount() === 1 && this.GetElement(0);
          blank = !!first && first.GetClassType() === "paragraph" && first.private_GetImpl().IsEmpty();
        } catch (e) {}
        var added = push.call(this, element);
        if (added && blank) { try { this.RemoveElement(0); } catch (e) {} }
        return added;
      };
      proto.__eoaiPush = true;
    }
    replaceBlankOnPush(AscBuilder.ApiDocumentContent && AscBuilder.ApiDocumentContent.prototype);
    // The document editor's ApiDocument has its own copy of Push.
    if (Api.GetDocument) { try { replaceBlankOnPush(Object.getPrototypeOf(Api.GetDocument())); } catch (e) {} }

    // Presentations: ApiDrawing.SetPosition only writes a position the object
    // stores itself, so on a placeholder that still inherits its position from
    // the layout (an unmoved title or subtitle) it did nothing. SetSize first
    // makes the object store its own geometry; with the current size it
    // changes nothing else.
    var D = Api.GetPresentation && AscBuilder.ApiDrawing && AscBuilder.ApiDrawing.prototype;
    if (D && !D.__eoaiSetPosition) {
      var setPosition = D.SetPosition;
      D.SetPosition = function (x, y) {
        try {
          var d = this.Drawing;
          if (d && !(d.spPr && d.spPr.xfrm)) this.SetSize(this.GetWidth(), this.GetHeight());
        } catch (e) {}
        return setPosition.call(this, x, y);
      };
      D.__eoaiSetPosition = true;
    }
  }
  var BUILDER_FIXES = "try{(" + builderFixes.toString() + ")();}catch(e){}";

  /**
   * Runs a model-written script body. Exceptions are caught inside the editor
   * and reported back so the model can correct itself.
   */
  function applyScript(script) {
    var wrapped =
      "(function(){" + BUILDER_FIXES + "try{" +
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

  function widenPanel(editorType, width) {
    var prefix = WIDTH_KEY_PREFIX[editorType];
    if (!prefix) return;
    var key = prefix + "-rightmenu-width";
    try {
      if (window.localStorage.getItem(key) !== null) return;
      var p = window.parent;
      var target = Math.min(width, Math.floor(p.innerWidth / 2), EDITOR_MAX_PANEL_WIDTH);
      if (target < 260) return;
      window.localStorage.setItem(key, String(target));

      var menu = p.document.getElementById("right-menu");
      if (menu && menu.offsetWidth < target && p.Common && p.Common.NotificationCenter) {
        menu.style.width = target + "px";
        p.Common.NotificationCenter.trigger("layout:changed", "rightmenu");
        if (p.Asc && p.Asc.editor && p.Asc.editor.asc_Resize) p.Asc.editor.asc_Resize();
      }
    } catch (e) { /* storage or parent unavailable: keep the editor's default */ }
  }

  /*
   * Keeps the assistant showing while the user is working in it.
   * Once the user has opened a settings panel with its right-toolbar button
   * (shape settings, say), the editor prefers that panel and switches to it
   * on every selection or document update while such an object is selected,
   * even when a plugin panel is showing. Our own edits cause such updates, so
   * the panel would jump away the moment the user sends a request.
   *
   * Which panel shows follows the user's last action. If it was in the
   * assistant (typing, Send, Keep/Undo) and the editor then switches away by
   * itself, switch back. If it was in the editor (clicking an object, typing
   * in the document, another right-toolbar button), the editor's choice stands.
   * Returns a function that removes the hooks.
   */
  // pointerdown: the slide canvas cancels it, so no mousedown follows a click there.
  // Listened for on the windows in the capture phase, ahead of the editor's own handlers.
  var USER_INPUT_EVENTS = ["pointerdown", "mousedown", "keydown", "touchstart"];

  function keepPanelInFront(guid) {
    var p, rm, btn;
    try {
      p = window.parent;
      var app = p.DE || p.SSE || p.PE;
      var ctrl = app && app.getController && app.getController("RightMenu");
      rm = ctrl && ctrl.rightmenu;
      btn = rm && rm.getPluginButton && rm.getPluginButton(guid)[0];
    } catch (e) { return function () {}; }
    if (!btn || !rm.el) return function () {};

    // Opening the assistant, or clicking its right-toolbar button, counts as choosing it.
    var lastActionInPanel = true;
    function inPanel() { lastActionInPanel = true; }
    function inEditor(e) {
      var own = btn.cmpEl && btn.cmpEl[0];
      lastActionInPanel = !!(own && e.target && own.contains(e.target));
    }
    function restore() {
      try {
        if (!lastActionInPanel || btn.pressed || rm.minimizedMode || !rm.GetActivePane()) return;
        rm.openPlugin(guid);
      } catch (e) { /* editor internals changed: leave the panel as it is */ }
    }
    function onToggle(b, pressed) {
      if (!pressed && lastActionInPanel) setTimeout(restore, 0);
    }

    btn.on("toggle", onToggle);
    // The editor may already have switched away while the panel was loading.
    setTimeout(restore, 0);
    USER_INPUT_EVENTS.forEach(function (type) {
      window.addEventListener(type, inPanel, true);  // this panel's own frame
      p.addEventListener(type, inEditor, true);      // the editor (events in our frame don't reach it)
    });
    var removed = false;
    return function remove() {
      if (removed) return;
      removed = true;
      try {
        btn.off("toggle", onToggle);
        USER_INPUT_EVENTS.forEach(function (type) {
          window.removeEventListener(type, inPanel, true);
          p.removeEventListener(type, inEditor, true);
        });
      } catch (e) { /* the editor is already gone */ }
    };
  }

  window.EOAI = window.EOAI || {};
  window.EOAI.editor = {
    keepPanelInFront: keepPanelInFront,
    widenPanel: widenPanel,
    readContext: readContext,
    applyScript: applyScript,
    beginChange: beginChange,
    commitChange: commitChange,
    rollbackChange: rollbackChange,
    undoChange: undoChange,
    _readers: READERS
  };
})(window);
