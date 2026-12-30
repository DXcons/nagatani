// ============================================================
// アプリ修正依頼（2026-12-31）
//   どの画面でも右端に「✏️ 修正依頼」のタブを出し、押すとパネルが右から出てくる。
//   修正してほしい内容・スクリーンショット（この画面を撮る／画像を選ぶ／Ctrl+V で貼り付け）を送れる。
//   これまでの依頼と、開発側からの返事も見られる。
//
//   見た目と動き（AppFeedback.mount）と、保存先（adapter）を分けてある。
//   ながたに（Supabase）の保存先はこのファイルの下の方。未来栄（Firebase）などでも adapter を差し替えれば使える。
//   adapter = {
//     getUser(): Promise<{ name }> | null（未ログインなら null → タブを出さない）
//     send({ message, page, pageTitle, pageUrl, images: [Blob] }): Promise<void>
//     list(): Promise<[{ created_at, user_name, page_title, message, status, reply, images: [url] }]>
//   }
// ============================================================
var AppFeedback = (function () {
  "use strict";

  var STATUS = { new: "受付", working: "対応中", done: "対応済み", hold: "保留" };
  var H2C_URL = "https://cdnjs.cloudflare.com/ajax/libs/html2canvas/1.4.1/html2canvas.min.js";
  var adapter = null, images = [], opened = false;

  var CSS = [
    "#fb-root { font-family: inherit; }",
    "#fb-tab { position: fixed; right: 0; top: 42%; z-index: 9000; writing-mode: vertical-rl; letter-spacing: .12em;",
    "  background: #f97316; color: #fff; border: none; border-radius: 10px 0 0 10px; padding: 14px 8px; font-size: 15px; font-weight: 700;",
    "  cursor: pointer; box-shadow: -2px 2px 10px rgba(0,0,0,.2); font-family: inherit; }",
    "#fb-tab:hover { background: #ea580c; padding-right: 11px; }",
    "#fb-panel { position: fixed; top: 0; right: 0; bottom: 0; z-index: 9001; width: 420px; max-width: 100vw; background: #fff;",
    "  box-shadow: -6px 0 24px rgba(15,23,42,.25); transform: translateX(105%); transition: transform .25s ease; display: flex; flex-direction: column; }",
    "#fb-panel.open { transform: translateX(0); }",
    "#fb-head { display: flex; justify-content: space-between; align-items: center; padding: 14px 16px; background: #fff7ed; border-bottom: 1px solid #fed7aa; }",
    "#fb-head b { font-size: 19px; color: #9a3412; }",
    "#fb-close { background: none; border: none; font-size: 26px; cursor: pointer; color: #9a3412; line-height: 1; font-family: inherit; }",
    "#fb-body { padding: 14px 16px; overflow-y: auto; flex: 1; }",
    "#fb-body .fb-page { font-size: 14px; color: #64748b; margin-bottom: 8px; }",
    "#fb-text { width: 100%; box-sizing: border-box; min-height: 130px; padding: 10px; border: 2px solid #fdba74; border-radius: 10px; font-size: 17px; font-family: inherit; resize: vertical; }",
    "#fb-text:focus { outline: none; border-color: #f97316; }",
    ".fb-btns { display: flex; gap: 8px; flex-wrap: wrap; margin: 10px 0 4px; }",
    ".fb-btns button, .fb-btns label { border: 1px solid #cbd5e1; background: #f8fafc; border-radius: 8px; padding: 7px 10px; font-size: 15px; cursor: pointer; font-family: inherit; color: #0f172a; }",
    ".fb-btns button:hover, .fb-btns label:hover { background: #eef2ff; }",
    ".fb-hint { font-size: 13px; color: #94a3b8; margin-bottom: 8px; }",
    "#fb-thumbs { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 10px; }",
    ".fb-thumb { position: relative; width: 110px; height: 72px; border: 1px solid #cbd5e1; border-radius: 6px; overflow: hidden; background: #f1f5f9; }",
    ".fb-thumb img { width: 100%; height: 100%; object-fit: cover; cursor: zoom-in; }",
    ".fb-thumb button { position: absolute; top: 2px; right: 2px; background: rgba(15,23,42,.75); color: #fff; border: none; border-radius: 50%; width: 22px; height: 22px; cursor: pointer; font-size: 13px; line-height: 22px; padding: 0; }",
    "#fb-send { width: 100%; background: #f97316; color: #fff; border: none; border-radius: 10px; padding: 12px; font-size: 18px; font-weight: 700; cursor: pointer; font-family: inherit; }",
    "#fb-send:disabled { background: #fdba74; cursor: wait; }",
    "#fb-msg { font-size: 15px; margin-top: 8px; min-height: 1.2em; }",
    "#fb-list h4 { font-size: 16px; margin: 20px 0 8px; color: #475569; border-top: 1px solid #e2e8f0; padding-top: 14px; }",
    ".fb-item { border: 1px solid #e2e8f0; border-radius: 10px; padding: 10px; margin-bottom: 8px; font-size: 15px; }",
    ".fb-item .meta { font-size: 13px; color: #64748b; margin-bottom: 4px; display: flex; justify-content: space-between; gap: 6px; }",
    ".fb-item .text { white-space: pre-wrap; word-break: break-word; }",
    ".fb-item .reply { margin-top: 6px; background: #f0fdf4; border-left: 3px solid #22c55e; padding: 6px 8px; border-radius: 4px; white-space: pre-wrap; }",
    ".fb-item .imgs { display: flex; gap: 6px; margin-top: 6px; flex-wrap: wrap; }",
    ".fb-item .imgs img { width: 72px; height: 48px; object-fit: cover; border: 1px solid #cbd5e1; border-radius: 4px; cursor: zoom-in; }",
    ".fb-st { font-weight: 700; border-radius: 999px; padding: 0 8px; white-space: nowrap; }",
    ".fb-st.new { background: #fef3c7; color: #92400e; } .fb-st.working { background: #dbeafe; color: #1e40af; }",
    ".fb-st.done { background: #dcfce7; color: #166534; } .fb-st.hold { background: #f1f5f9; color: #475569; }",
    "#fb-zoom { position: fixed; inset: 0; z-index: 9002; background: rgba(15,23,42,.8); display: flex; align-items: center; justify-content: center; cursor: zoom-out; }",
    "#fb-zoom img { max-width: 94vw; max-height: 94vh; box-shadow: 0 10px 40px rgba(0,0,0,.5); background: #fff; }",
    "@media print { #fb-root { display: none !important; } }"
  ].join("\n");

  function esc(s) { return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }
  function $(id) { return document.getElementById(id); }
  function pageName() { return (location.pathname.split("/").pop() || "index.html"); }
  function pageTitle() { return (document.title || "").split("｜")[0].trim(); }
  function fmt(ts) { var d = new Date(ts); return (d.getMonth() + 1) + "/" + d.getDate() + " " + String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0"); }

  async function mount(ad) {
    adapter = ad;
    var user = null;
    try { user = await adapter.getUser(); } catch (e) { user = null; }
    if (!user || $("fb-root")) return;
    var st = document.createElement("style"); st.textContent = CSS; document.head.appendChild(st);
    var root = document.createElement("div"); root.id = "fb-root";
    root.innerHTML =
      '<button type="button" id="fb-tab" title="この画面の直してほしいところを送れます">✏️ 修正依頼</button>' +
      '<div id="fb-panel" role="dialog" aria-label="アプリ修正依頼">' +
        '<div id="fb-head"><b>✏️ アプリ修正依頼</b><button type="button" id="fb-close" title="閉じる">×</button></div>' +
        '<div id="fb-body">' +
          '<div class="fb-page">この画面：<b>' + esc(pageTitle() || pageName()) + "</b>（" + esc(user.name || "") + " さん）</div>" +
          '<textarea id="fb-text" placeholder="直してほしいところ・こうなると便利、を書いてください。&#10;例：配車画面の「単価」の欄をもっと広くしてほしい"></textarea>' +
          '<div class="fb-btns">' +
            '<button type="button" id="fb-shot">📷 この画面を撮る</button>' +
            '<label>🖼 画像を選ぶ<input type="file" id="fb-file" accept="image/*" multiple style="display:none;"></label>' +
          "</div>" +
          '<div class="fb-hint">スクリーンショットは Ctrl+V で貼り付けることもできます（何枚でも）</div>' +
          '<div id="fb-thumbs"></div>' +
          '<button type="button" id="fb-send">送信する</button>' +
          '<div id="fb-msg"></div>' +
          '<div id="fb-list"></div>' +
        "</div>" +
      "</div>";
    document.body.appendChild(root);
    $("fb-tab").addEventListener("click", function () { toggle(true); });
    $("fb-close").addEventListener("click", function () { toggle(false); });
    $("fb-shot").addEventListener("click", shot);
    $("fb-file").addEventListener("change", function () { addFiles(this.files); this.value = ""; });
    $("fb-send").addEventListener("click", send);
    $("fb-thumbs").addEventListener("click", function (e) {
      var del = e.target.getAttribute("data-del");
      if (del !== null) { images.splice(Number(del), 1); renderThumbs(); return; }
      if (e.target.tagName === "IMG") zoom(e.target.src);
    });
    $("fb-list").addEventListener("click", function (e) { if (e.target.tagName === "IMG") zoom(e.target.src); });
    document.addEventListener("paste", function (e) {
      if (!opened || !e.clipboardData) return;
      var files = Array.prototype.filter.call(e.clipboardData.items || [], function (it) { return it.type.indexOf("image/") === 0; })
        .map(function (it) { return it.getAsFile(); }).filter(Boolean);
      if (files.length) { e.preventDefault(); addFiles(files); }
    });
    document.addEventListener("keydown", function (e) { if (e.key === "Escape" && opened) toggle(false); });
  }

  function toggle(open) {
    opened = open;
    $("fb-panel").classList.toggle("open", open);
    $("fb-tab").style.display = open ? "none" : "";
    if (open) { setTimeout(function () { $("fb-text").focus(); }, 260); loadList(); }
  }

  function addFiles(list) {
    Array.prototype.forEach.call(list || [], function (f) {
      if (f && f.type && f.type.indexOf("image/") === 0) images.push({ blob: f, url: URL.createObjectURL(f) });
    });
    renderThumbs();
  }
  function renderThumbs() {
    $("fb-thumbs").innerHTML = images.map(function (im, i) {
      return '<div class="fb-thumb"><img src="' + im.url + '" alt="スクリーンショット ' + (i + 1) + '"><button type="button" data-del="' + i + '" title="外す">✕</button></div>';
    }).join("");
  }
  function zoom(src) {
    var z = document.createElement("div"); z.id = "fb-zoom"; z.innerHTML = '<img src="' + src + '" alt="">';
    z.addEventListener("click", function () { z.remove(); });
    document.body.appendChild(z);
  }

  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      if (window.html2canvas) return resolve();
      var s = document.createElement("script"); s.src = src; s.onload = resolve; s.onerror = function () { reject(new Error("読み込めませんでした")); };
      document.head.appendChild(s);
    });
  }

  // 今見えている画面を撮る（パネルは写さない）
  async function shot() {
    var btn = $("fb-shot"); btn.disabled = true; btn.textContent = "撮影中…";
    var root = $("fb-root");
    try {
      await loadScript(H2C_URL);
      root.style.visibility = "hidden";
      var canvas = await window.html2canvas(document.body, {
        x: window.scrollX, y: window.scrollY, width: window.innerWidth, height: window.innerHeight,
        windowWidth: document.documentElement.clientWidth, scale: Math.min(window.devicePixelRatio || 1, 1.5),
        useCORS: true, logging: false, ignoreElements: function (el) { return el.id === "fb-root"; }
      });
      var blob = await new Promise(function (r) { canvas.toBlob(r, "image/png"); });
      if (blob) addFiles([new File([blob], "screen.png", { type: "image/png" })]);
    } catch (e) {
      alert("画面を撮れませんでした。Windows の「Win＋Shift＋S」で撮って、Ctrl+V で貼り付けてください。（" + e.message + "）");
    }
    root.style.visibility = ""; btn.disabled = false; btn.textContent = "📷 この画面を撮る";
  }

  async function send() {
    var text = $("fb-text").value.trim();
    if (!text) { alert("直してほしい内容を書いてください。"); $("fb-text").focus(); return; }
    var btn = $("fb-send"), msg = $("fb-msg");
    btn.disabled = true; btn.textContent = "送信中…"; msg.textContent = "";
    try {
      await adapter.send({ message: text, page: pageName(), pageTitle: pageTitle(), pageUrl: location.href, images: images.map(function (im) { return im.blob; }) });
      $("fb-text").value = ""; images = []; renderThumbs();
      msg.style.color = "#166534"; msg.textContent = "✅ 送信しました。ありがとうございます。対応したら、下の一覧に返事が出ます。";
      loadList();
    } catch (e) {
      msg.style.color = "#b91c1c"; msg.textContent = "送信できませんでした：" + e.message;
    }
    btn.disabled = false; btn.textContent = "送信する";
  }

  async function loadList() {
    var el = $("fb-list");
    try {
      var list = await adapter.list();
      if (!list.length) { el.innerHTML = ""; return; }
      el.innerHTML = "<h4>これまでの依頼</h4>" + list.map(function (f) {
        return '<div class="fb-item"><div class="meta"><span>' + esc(fmt(f.created_at)) + "　" + esc(f.user_name || "") + "　" + esc(f.page_title || "") + "</span>" +
          '<span class="fb-st ' + esc(f.status) + '">' + (STATUS[f.status] || f.status) + "</span></div>" +
          '<div class="text">' + esc(f.message) + "</div>" +
          (f.images && f.images.length ? '<div class="imgs">' + f.images.map(function (u) { return '<img src="' + esc(u) + '" alt="">'; }).join("") + "</div>" : "") +
          (f.reply ? '<div class="reply">💬 ' + esc(f.reply) + "</div>" : "") + "</div>";
      }).join("");
    } catch (e) {
      el.innerHTML = '<div class="fb-hint">これまでの依頼を読み込めませんでした（' + esc(e.message) + "）</div>";
    }
  }

  return { mount: mount };
})();

// ---------------- ながたに（Supabase）の保存先 ----------------
(function () {
  if (typeof supabaseClient === "undefined") return;
  var BUCKET = "app-feedback";
  var adapter = {
    getUser: async function () {
      var p = typeof getMyProfile === "function" ? await getMyProfile() : null;
      return p ? { id: p.id, name: p.name } : null;
    },
    send: async function (d) {
      var me = await adapter.getUser();
      var paths = [];
      for (var i = 0; i < d.images.length; i++) {
        var now = new Date();
        var path = now.getFullYear() + "/" + String(now.getMonth() + 1).padStart(2, "0") + "/" + crypto.randomUUID() + ".png";
        var up = await supabaseClient.storage.from(BUCKET).upload(path, d.images[i], { contentType: d.images[i].type || "image/png" });
        if (up.error) throw up.error;
        paths.push(path);
      }
      var r = await supabaseClient.from("app_feedback").insert({
        created_by: me.id, user_name: me.name, page: d.page, page_title: d.pageTitle, page_url: d.pageUrl, message: d.message, screenshots: paths
      });
      if (r.error) throw r.error;
    },
    list: async function () {
      var r = await supabaseClient.from("app_feedback").select("*").order("created_at", { ascending: false }).limit(30);
      if (r.error) throw r.error;
      var rows = r.data || [];
      var all = [];
      rows.forEach(function (f) { (f.screenshots || []).forEach(function (p) { all.push(p); }); });
      var urls = {};
      if (all.length) {
        var s = await supabaseClient.storage.from(BUCKET).createSignedUrls(all, 3600);
        (s.data || []).forEach(function (x) { if (x.signedUrl) urls[x.path] = x.signedUrl; });
      }
      return rows.map(function (f) { return Object.assign({}, f, { images: (f.screenshots || []).map(function (p) { return urls[p]; }).filter(Boolean) }); });
    }
  };
  function start() { AppFeedback.mount(adapter); }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start); else start();
})();
