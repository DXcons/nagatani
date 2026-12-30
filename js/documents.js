// ============================================================
// 書類の記録・バックアップ（2026-12-02）
//   - 配車メモ（荷主ごとの表）と請求書（発行済み）を、印刷できるHTMLファイルとして
//     Supabase Storage（バケット documents）に保存し、documents テーブルで管理する
//   - バックアップ（ZIPダウンロード）済みで、日付から7年を過ぎた書類はファイルを自動削除する
//   ※ supabase.js の後に読み込むこと
// ============================================================
var DocArchive = (function () {
  "use strict";

  var BUCKET = "documents";
  var COMPANY_BLOCK = "img/company_block.png";   // 請求書右上の、会社のゴム印（住所・銀行・登録番号）の画像
  var RETENTION_YEARS = 7;       // この年数を過ぎ、バックアップ済みならファイルを削除（帳簿書類の法定保存期間）
  var CHANGE_CHECK_DAYS = 62;    // この日数以内の書類は、内容が変わっていれば記録し直す
  var QUOTA_MB = 1024;           // Supabase 無料枠のファイル保存容量
  var TABS = ["200円", "250円", "280円", "380円", "その他"];
  var TYPE_LABEL = { memo: "配車メモ", invoice: "請求書", report: "配車日報" };

  // ---------------- 小物 ----------------
  function esc(s) {
    return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }
  function num(n) { return Number(n || 0).toLocaleString("ja-JP"); }
  function numOrBlank(n) { return n === null || n === undefined || n === "" ? "" : Number(n).toLocaleString("ja-JP"); }
  function ymd(d) {
    return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  }
  function today() { return ymd(new Date()); }
  function addYears(dateStr, n) {
    var p = dateStr.split("-").map(Number);
    var d = new Date(p[0] + n, p[1] - 1, p[2]);
    if (d.getMonth() !== p[1] - 1) d = new Date(p[0] + n, p[1], 0);   // 2/29 → 2/28
    return ymd(d);
  }
  function addDays(dateStr, n) {
    var p = dateStr.split("-").map(Number);
    return ymd(new Date(p[0], p[1] - 1, p[2] + n));
  }
  function dateLabel(dateStr) {
    return new Date(dateStr + "T00:00:00").toLocaleDateString("ja-JP", { year: "numeric", month: "long", day: "numeric", weekday: "short" });
  }
  function slash(dateStr) { return dateStr ? dateStr.replace(/-/g, "/") : ""; }
  function warekiDate(s) {
    var d = new Date(s + "T00:00:00");
    try {
      return new Intl.DateTimeFormat("ja-JP-u-ca-japanese", { era: "long", year: "numeric", month: "long", day: "numeric" }).format(d);
    } catch (e) {
      return d.getFullYear() + "年" + (d.getMonth() + 1) + "月" + d.getDate() + "日";
    }
  }
  function md(s) {
    if (!s) return "";
    var p = s.split("-");
    return Number(p[1]) + "月" + Number(p[2]) + "日";
  }
  function chunk(arr, n) {
    var out = [];
    for (var i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
    return out;
  }
  // 1000件の上限を超えても全部取ってくる（build は毎回新しいクエリを返す関数）
  async function fetchAll(build) {
    var out = [];
    for (var from = 0; ; from += 1000) {
      var res = await build().range(from, from + 999);
      if (res.error) throw res.error;
      out = out.concat(res.data || []);
      if (!res.data || res.data.length < 1000) break;
    }
    return out;
  }
  async function sha256(text) {
    var buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return Array.from(new Uint8Array(buf)).map(function (b) { return b.toString(16).padStart(2, "0"); }).join("");
  }
  function safeName(s) { return String(s || "").replace(/[\\\/:*?"<>|\r\n]/g, "_").trim(); }

  // 自動削除される日（この日以降、バックアップ済みなら削除）
  function deleteDateOf(docDate) { return addYears(docDate, RETENTION_YEARS); }
  function isExpired(docDate) { return deleteDateOf(docDate) <= today(); }

  // ============================================================
  // 請求書の見た目（invoice_print.html と共通）
  // ============================================================
  var INVOICE_CSS = [
    "@page { size: A4 landscape; margin: 0; }",
    "* { box-sizing: border-box; }",
    "body { margin: 0; background: #e5e7eb; color: #000; font-family: \"Yu Gothic\", \"YuGothic\", \"Hiragino Sans\", \"Meiryo\", sans-serif; -webkit-print-color-adjust: exact; print-color-adjust: exact; }",
    ".page { width: 297mm; height: 210mm; padding: 9mm 12mm 8mm; margin: 12px auto; background: #fff; box-shadow: 0 2px 8px rgba(0,0,0,.15); position: relative; overflow: hidden; page-break-after: always; break-after: page; }",
    ".page:last-child { page-break-after: auto; break-after: auto; }",
    ".title { text-align: center; font-size: 22pt; letter-spacing: .6em; font-weight: 600; margin: 2mm 0 0; padding-left: .6em; }",
    ".head { display: flex; justify-content: space-between; align-items: flex-start; margin-top: 2mm; }",
    ".to { width: 120mm; margin-top: 10mm; }",
    ".to .name { font-size: 15pt; border-bottom: 1px solid #000; padding: 0 0 1mm 8mm; }",
    ".to .greet { font-size: 9pt; margin-top: 1.5mm; line-height: 1.5; }",
    ".from { display: flex; gap: 6mm; align-items: flex-start; }",
    ".from .stamp { width: 16mm; height: 16mm; margin-top: 12mm; object-fit: contain; }",
    ".from .issue { font-size: 10pt; margin-right: 8mm; margin-top: -1mm; white-space: nowrap; }",
    ".from .co { font-size: 9.5pt; line-height: 1.45; width: 92mm; }",
    ".from .co .cname { font-size: 13pt; font-weight: 700; letter-spacing: .15em; text-align: center; margin: .5mm 0; }",
    ".from .co .row2 { display: flex; justify-content: space-between; }",
    ".from .co .bank { white-space: pre-line; }",
    ".from .co-img .issue { display: block; margin: 0 0 1mm; }",
    ".from .co-img img { display: block; width: 84mm; height: auto; }",
    "table.summary { border-collapse: collapse; margin: 3mm 0 3mm 22mm; font-size: 10pt; }",
    "table.summary th, table.summary td { border: 1px solid #000; width: 37mm; text-align: center; padding: .6mm 2mm; font-weight: normal; }",
    "table.summary td.strong { font-weight: 700; }",
    "table.lines { width: 100%; border-collapse: collapse; font-size: 9.5pt; table-layout: fixed; }",
    "table.lines th, table.lines td { border: 1px solid #000; height: 4.75mm; padding: 0 1.5mm; white-space: nowrap; overflow: hidden; line-height: 1; }",
    "table.lines th { font-weight: normal; font-size: 11pt; letter-spacing: .4em; text-align: center; }",
    "table.lines td.r { text-align: right; font-variant-numeric: tabular-nums; }",
    "table.lines td.c { text-align: center; }",
    "table.lines tr.totals td { font-size: 9.5pt; }",
    "table.lines tr.foot td:first-child { letter-spacing: 1.2em; font-size: 11pt; }",
    ".page-head { display: flex; justify-content: space-between; align-items: flex-end; margin: 3mm 0 1mm; }",
    ".page-head .name { font-size: 14pt; padding-left: 8mm; }",
    ".page-head .right { display: flex; gap: 20mm; align-items: flex-end; font-size: 9pt; }",
    ".page-head .co { font-size: 12pt; font-weight: 700; letter-spacing: .1em; }",
    ".msg { text-align: center; padding: 60px; color: #6b7280; }",
    "@media print { body { background: #fff; } .page { margin: 0; box-shadow: none; } }"
  ].join("\n");

  var FIRST_PAGE_ROWS = 21;   // 1ページ目の明細行数
  var OTHER_PAGE_ROWS = 33;   // 2ページ目以降の明細行数

  function invoiceCustomerName(inv) {
    return inv.customers ? (inv.customers.invoice_name || inv.customers.name) : "";
  }

  // 請求書のページ部分のHTML。stampSrc が null なら社印を出さない
  // blockSrc：会社の住所・銀行・登録番号のゴム印の画像（img/company_block.png）。
  //           あればそれを右上に出し、読み込めないときは自社情報の文字で出す
  function renderInvoicePages(inv, lines, co, stampSrc, blockSrc) {
    co = co || {};
    lines = (lines || []).slice().sort(function (a, b) {
      var da = a.line_date || "9999-99-99", db = b.line_date || "9999-99-99";
      if (da !== db) return da < db ? -1 : 1;
      return (a.seq || 0) - (b.seq || 0);
    });
    var customerName = invoiceCustomerName(inv);
    var subtotal = lines.reduce(function (s, l) { return s + Number(l.quantity || 0) * Number(l.unit_price || 0); }, 0);
    var tax = Math.floor(subtotal * Number(inv.tax_rate) / 100);
    var currentTotal = subtotal + tax;
    var prevBalance = Number(inv.prev_billed || 0) - Number(inv.paid || 0);
    var grand = prevBalance + currentTotal;

    var pages = [];
    pages.push(lines.slice(0, FIRST_PAGE_ROWS));
    for (var i = FIRST_PAGE_ROWS; i < lines.length; i += OTHER_PAGE_ROWS) pages.push(lines.slice(i, i + OTHER_PAGE_ROWS));

    var colgroup =
      '<colgroup><col style="width:24mm"><col style="width:20mm"><col style="width:33mm"><col style="width:35mm">' +
      '<col style="width:17mm"><col style="width:15mm"><col style="width:30mm"><col style="width:43mm"><col></colgroup>';
    var headRow = "<tr><th>月日</th><th>発地</th><th>着地</th><th>品名</th><th>数量</th><th>単位</th><th>単価</th><th>金額</th><th>備考</th></tr>";
    var stampImg = stampSrc ? '<img class="stamp" src="' + esc(stampSrc) + '" alt="" onerror="this.style.visibility=\'hidden\'">' : "";

    return pages.map(function (pageLines, pi) {
      var pageTotal = pageLines.reduce(function (s, l) { return s + Number(l.quantity || 0) * Number(l.unit_price || 0); }, 0);
      var prevDate = null;
      var body = pageLines.map(function (l, li) {
        var showDate = li === 0 || l.line_date !== prevDate;
        prevDate = l.line_date;
        var amount = Number(l.quantity || 0) * Number(l.unit_price || 0);
        return (
          "<tr>" +
            '<td class="r">' + (showDate ? md(l.line_date) : "") + "</td>" +
            '<td class="c">' + esc(l.origin) + "</td>" +
            '<td class="c">' + esc(l.destination) + "</td>" +
            '<td class="c">' + esc(l.item_name) + "</td>" +
            '<td class="r">' + numOrBlank(l.quantity) + "</td>" +
            '<td class="c">' + esc(l.unit) + "</td>" +
            '<td class="r">' + numOrBlank(l.unit_price) + "</td>" +
            '<td class="r">' + num(amount) + "</td>" +
            "<td>" + esc(l.note) + "</td>" +
          "</tr>"
        );
      }).join("");
      var foot = '<tr class="foot"><td>合計</td><td colspan="6"></td><td class="r">' + num(pageTotal) + "</td><td></td></tr>";

      var header;
      var totalsRow = "";
      if (pi === 0) {
        header =
          '<div class="title">請求書</div>' +
          '<div class="head">' +
            '<div class="to">' +
              '<div class="name">' + esc(customerName) + "　様</div>" +
              '<div class="greet">いつもお世話になっています。下記の通り請求申し上げます。<br>今後共宜しくお願い致します。</div>' +
            "</div>" +
            '<div class="from">' + stampImg +
              "<div>" +
                (blockSrc
                  ? '<div class="co-img"><span class="issue">' + warekiDate(inv.issue_date) + "</span>" +
                    '<img src="' + esc(blockSrc) + '" alt="' + esc(co.company_name) + '"' +
                    " onerror=\"this.parentNode.style.display='none';this.parentNode.nextSibling.style.display='block';\"></div>"
                  : "") +
                '<div class="co"' + (blockSrc ? ' style="display:none;"' : "") + ">" +
                  '<div class="row2"><span class="issue">' + warekiDate(inv.issue_date) + "</span><span>〒" + esc(co.postal_code) + "</span></div>" +
                  "<div>" + esc(co.address) + "</div>" +
                  '<div class="cname">' + esc(co.company_name) + "</div>" +
                  '<div class="row2"><span>TEL' + esc(co.tel) + "</span><span>FAX" + esc(co.fax) + "</span></div>" +
                  '<div class="bank">' + esc(co.bank_info) + "</div>" +
                  "<div>登録番号　" + esc(co.registration_no) + "</div>" +
                "</div>" +
              "</div>" +
            "</div>" +
          "</div>" +
          '<table class="summary">' +
            "<tr><th>前回御請求金額</th><th>御入金額</th><th>前回分残額</th><th>当月分請求金額</th><th>今回御請求金額</th></tr>" +
            "<tr><td>" + num(inv.prev_billed) + "</td><td>" + num(inv.paid) + "</td><td>" + num(prevBalance) + "</td><td>" + num(currentTotal) + '</td><td class="strong">¥' + num(grand) + "</td></tr>" +
          "</table>";
        totalsRow =
          '<tr class="totals">' +
            '<td colspan="2">合計請求金額</td>' +
            '<td colspan="2" class="r">¥' + num(currentTotal) + "</td>" +
            '<td colspan="2"></td>' +
            "<td>合計金額</td>" +
            '<td class="r">¥' + num(subtotal) + "</td>" +
            '<td><span>消費税（' + num(inv.tax_rate) + '%）</span><span style="float:right;">' + num(tax) + "</span></td>" +
          "</tr>";
      } else {
        header =
          '<div class="page-head">' +
            '<div class="name">' + esc(customerName) + "　様</div>" +
            '<div class="right"><span class="co">' + esc(co.company_name) + "</span><span>NO." + (pi + 1) + "</span></div>" +
          "</div>";
      }
      return '<div class="page">' + header +
        '<table class="lines">' + colgroup + "<thead>" + totalsRow + headRow + "</thead><tbody>" + body + foot + "</tbody></table>" +
        "</div>";
    }).join("");
  }

  function invoiceDocument(inv, lines, co, stampSrc, blockSrc) {
    var title = "請求書_" + invoiceCustomerName(inv) + "_" + inv.period_end;
    return "<!DOCTYPE html>\n<html lang=\"ja\"><head><meta charset=\"UTF-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1.0\">" +
      "<title>" + esc(title) + "</title><style>" + INVOICE_CSS + "</style></head><body>" +
      renderInvoicePages(inv, lines, co, stampSrc, blockSrc) + "</body></html>";
  }

  // ============================================================
  // 配車メモの見た目（haisya.html の印刷と同じ内容）
  // ============================================================
  var MEMO_CSS = [
    "@page { size: A4 landscape; margin: 10mm; }",
    "* { box-sizing: border-box; -webkit-print-color-adjust: exact; print-color-adjust: exact; }",
    "body { margin: 0; color: #000; background: #e5e7eb; font-family: \"Yu Gothic\", \"YuGothic\", \"Hiragino Sans\", \"Meiryo\", sans-serif; }",
    ".sheet { width: 297mm; min-height: 210mm; margin: 12px auto; padding: 10mm; background: #fff; box-shadow: 0 2px 8px rgba(0,0,0,.15); }",
    ".p-title { font-size: 16pt; font-weight: 700; margin: 0 0 2mm; }",
    ".p-sub { font-size: 10pt; margin: 0 0 4mm; }",
    ".p-block { margin-bottom: 5mm; page-break-inside: avoid; break-inside: avoid; }",
    ".p-group { font-size: 12pt; font-weight: 700; margin: 0 0 1.5mm; }",
    "table { width: 100%; border-collapse: collapse; font-size: 9pt; }",
    "th, td { border: 1px solid #000; padding: 1mm 1.5mm; text-align: center; }",
    "th:first-child, td:first-child { text-align: left; white-space: nowrap; }",
    "thead th { background: #e5e7eb; }",
    "tr.p-driver td { background: #fef9c3; }",
    "tr.p-total td { font-weight: 700; }",
    "td.p-note { text-align: left; }",
    "@media print { body { background: #fff; } .sheet { width: auto; min-height: 0; margin: 0; padding: 0; box-shadow: none; } }"
  ].join("\n");

  // d = { sheet, customerName, columns, items, rates, blocks, destinations, boxTypes, drivers }
  // 数量がひとつも入っていなければ null
  // 配車メモの控えの「大口」の表（haisya.html の bulkPrintBlock と同じ内容）
  function memoBulkBlock(list, driverName) {
    function n(v) { return v === null || v === undefined || v === "" ? null : Number(v); }
    list = list.filter(function (b) { return n(b.bulk_price) != null || n(b.box_count) || n(b.frac_qty); });
    if (!list.length) return "";
    var total = 0;
    var rowsHtml = list.map(function (b) {
      var bq = n(b.bulk_qty) == null ? 1 : n(b.bulk_qty), bp = n(b.bulk_price), fq = n(b.frac_qty), fp = n(b.frac_price);
      var amt = (bp == null ? 0 : bq * bp) + (fq && fp != null ? fq * fp : 0);
      total += amt;
      return "<tr><td>" + esc(b.destination || "") + "</td><td>" + esc(b.item_name || "") + "</td>" +
        "<td>" + (bp == null ? "" : bq + " " + esc(b.bulk_unit || "") + " × ¥" + num(bp)) + "</td>" +
        "<td>" + (n(b.box_count) == null ? "" : n(b.box_count)) + "</td>" +
        "<td>" + (fq ? fq + "個 × " + (fp == null ? "?" : "¥" + num(fp)) : "") + "</td>" +
        "<td>" + esc(driverName[b.driver_id] || "未定") + (b.subcontractor ? "<br>→ 孫請け：" + esc(b.subcontractor) : "") + "</td>" +
        "<td>" + esc(b.note || "") + "</td><td>¥" + num(amt) + "</td></tr>";
    }).join("");
    return '<div class="p-block"><div class="p-group">大口</div><table><thead><tr><th>着地</th><th>品名</th><th>大口</th><th>積んだ個数</th><th>端数（小口）</th><th>運転手</th><th>備考</th><th>金額</th></tr></thead><tbody>' +
      rowsHtml + '<tr class="p-total"><td>合計</td><td></td><td></td><td></td><td></td><td></td><td></td><td>¥' + num(total) + "</td></tr></tbody></table></div>";
  }

  function memoDocument(d) {
    var destGroup = {};
    (d.destinations || []).forEach(function (x) { destGroup[x.name] = x.rate_group; });
    function groupOf(name) { var g = destGroup[name]; return TABS.indexOf(g) !== -1 ? g : "その他"; }
    var driverName = {};
    (d.drivers || []).forEach(function (x) { driverName[x.id] = x.name + (x.vehicle_no ? "（" + x.vehicle_no + "）" : ""); });
    var defaults = (d.boxTypes || []).filter(function (b) { return b.is_default; }).map(function (b) { return b.name; });
    var cols = (d.columns || []).slice().sort(function (a, b) { return (a.sort_order || 0) - (b.sort_order || 0); });
    function findItem(name, dest) { return (d.items || []).find(function (it) { return it.item_name === name && it.destination === dest; }); }
    function findRate(tab, name) { return (d.rates || []).find(function (r) { return r.rate_group === tab && r.item_name === name; }); }
    function priceOf(tab, name) { var r = findRate(tab, name); return r && r.unit_price != null ? Number(r.unit_price) : null; }

    var blocks = TABS.map(function (tab) {
      var rowNames = defaults.slice();
      (d.items || []).forEach(function (it) {
        if (it.item_name && rowNames.indexOf(it.item_name) === -1 && groupOf(it.destination) === tab) rowNames.push(it.item_name);
      });
      // 個数が入っている着地だけ（空の列まで出すとA4の幅からはみ出すため）
      var tcols = cols.filter(function (c) {
        return groupOf(c.destination) === tab && rowNames.some(function (name) {
          var it = findItem(name, c.destination);
          return it && it.quantity != null && it.quantity !== "";
        });
      });
      if (tcols.length === 0) return "";
      var rows = rowNames.map(function (name) {
        var rowSum = 0, hasQty = false;
        var cells = tcols.map(function (c) {
          var it = findItem(name, c.destination);
          if (it && it.quantity != null) { rowSum += Number(it.quantity); hasQty = true; return "<td>" + Number(it.quantity) + "</td>"; }
          return "<td></td>";
        }).join("");
        if (!hasQty) return null;
        var price = priceOf(tab, name);
        return "<tr><td>" + esc(name) + "</td><td>" + (price == null ? "" : price) + "</td>" + cells +
          "<td>" + rowSum + "</td><td>¥" + num((price || 0) * rowSum) + "</td></tr>";
      }).filter(Boolean);
      if (rows.length === 0) return "";

      var driverRow = '<tr class="p-driver"><td>運転手</td><td></td>' +
        tcols.map(function (c) { return "<td>" + esc(driverName[c.driver_id] || "未定") + "</td>"; }).join("") + "<td></td><td></td></tr>";
      var grandQty = 0, grandAmount = 0;
      var colSums = tcols.map(function (c) {
        var sum = 0;
        rowNames.forEach(function (name) {
          var it = findItem(name, c.destination);
          if (it && it.quantity != null) {
            sum += Number(it.quantity);
            grandAmount += (priceOf(tab, name) || 0) * Number(it.quantity);
          }
        });
        grandQty += sum;
        return "<td>" + sum + "</td>";
      }).join("");
      var totalRow = '<tr class="p-total"><td>個数縦合計</td><td></td>' + colSums + "<td>" + grandQty + "</td><td>¥" + num(grandAmount) + "</td></tr>";
      var block = (d.blocks || []).find(function (b) { return b.rate_group === tab; });
      var note = block && block.note ? block.note : "";
      var noteRow = note ? '<tr><td>備考欄</td><td class="p-note" colspan="' + (tcols.length + 3) + '">' + esc(note) + "</td></tr>" : "";

      return '<div class="p-block"><div class="p-group">単価グループ：' + esc(tab) + "</div>" +
        "<table><thead><tr><th>品名＼着地</th><th>単価</th>" +
        tcols.map(function (c) { return "<th>" + esc(c.destination) + "</th>"; }).join("") +
        "<th>個数横合計</th><th>合計金額</th></tr></thead><tbody>" +
        driverRow + rows.join("") + totalRow + noteRow + "</tbody></table></div>";
    }).join("");

    blocks = memoBulkBlock(d.bulk || [], driverName) + blocks;   // 大口は先頭に（haisya.html の印刷と同じ）
    if (!blocks) return null;
    var title = "配車メモ_" + d.customerName + "_" + d.sheet.memo_date;
    return "<!DOCTYPE html>\n<html lang=\"ja\"><head><meta charset=\"UTF-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1.0\">" +
      "<title>" + esc(title) + "</title><style>" + MEMO_CSS + "</style></head><body><div class=\"sheet\">" +
      '<div class="p-title">配車メモ　' + esc(d.customerName) + "</div>" +
      '<div class="p-sub">対象日：' + esc(dateLabel(d.sheet.memo_date)) + "</div>" + blocks +
      "</div></body></html>";
  }

  // ============================================================
  // 保存（Storage + documents テーブル）
  // ============================================================
  // ============================================================
  // 配車日報の見た目（daily_report.html の印刷と、書類の控えで共通。2026-12-11）
  //   lines は MemoBilling の明細（記入完了分）。運転手ごとに A4横・18行
  // ============================================================
  var DAILY_ROWS = 18;
  var DAILY_CSS = [
    "@page { size: A4 landscape; margin: 0; }",
    "* { box-sizing: border-box; }",
    "body { margin: 0; background: #e5e7eb; color: #000; font-family: \"Yu Gothic\", \"YuGothic\", \"Hiragino Sans\", \"Meiryo\", sans-serif; -webkit-print-color-adjust: exact; print-color-adjust: exact; }",
    ".page { width: 297mm; height: 210mm; padding: 10mm 14mm 8mm; margin: 12px auto; background: #fff; box-shadow: 0 2px 8px rgba(0,0,0,.15); position: relative; overflow: hidden; page-break-after: always; break-after: page; }",
    ".page:last-child { page-break-after: auto; break-after: auto; }",
    ".title { text-align: center; font-size: 22pt; font-weight: 700; letter-spacing: .2em; margin: 0 0 2mm; }",
    ".head { display: flex; align-items: flex-end; justify-content: space-between; margin-bottom: 2mm; }",
    ".who { width: 125mm; border-bottom: 1.5px solid #000; display: flex; align-items: flex-end; gap: 14mm; padding-bottom: 1mm; }",
    ".who .k { font-size: 9pt; }",
    ".who .v { font-size: 15pt; font-weight: 700; letter-spacing: .1em; }",
    ".date { font-size: 11pt; margin-right: 88mm; border-top: 1.5px solid #000; padding-top: 1mm; letter-spacing: .1em; white-space: nowrap; min-width: 62mm; }",
    ".page-no { position: absolute; right: 14mm; top: 12mm; font-size: 9pt; }",
    "table { width: 100%; border-collapse: collapse; table-layout: fixed; font-size: 10.5pt; border: 2px solid #000; }",
    "th, td { border: 1px solid #000; height: 8.6mm; padding: 0 2mm; white-space: nowrap; overflow: hidden; }",
    "th { font-weight: 700; text-align: center; font-size: 11pt; padding: 0 1mm; }",
    "td.c { text-align: center; }",
    "td.r { text-align: right; font-variant-numeric: tabular-nums; }",
    "th.sep, td.sep { border-left: 2px solid #000; }",
    "tr.foot td { border: none; border-top: 2px solid #000; text-align: right; font-size: 10.5pt; }",
    ".msg { text-align: center; padding: 60px; color: #6b7280; }",
    "@media print { body { background: #fff; } .page { margin: 0; box-shadow: none; } }"
  ].join("\n");

  function dailyDriverKey(l) { return (l.driver_name || "") + "|" + (l.vehicle_no || ""); }
  function dailyDriverLabel(l) { return l.driver_name ? (l.vehicle_no ? l.vehicle_no + "　" : "") + l.driver_name : "運転手未定"; }
  // 運転手の一覧（名前順、未定は最後）[{ key, label }]
  function dailyDrivers(lines) {
    var drivers = [];
    (lines || []).forEach(function (l) {
      var k = dailyDriverKey(l);
      if (!drivers.some(function (d) { return d.key === k; })) drivers.push({ key: k, label: dailyDriverLabel(l), named: !!l.driver_name });
    });
    return drivers.sort(function (a, b) { return a.named !== b.named ? (a.named ? -1 : 1) : a.label.localeCompare(b.label, "ja"); });
  }
  function warekiFull(s) {
    var d = new Date(s + "T00:00:00");
    var y = d.getFullYear();
    var era = y >= 2019 ? "令和" + (y - 2018 === 1 ? "元" : y - 2018) : "平成" + (y - 1988);
    return era + "年　" + (d.getMonth() + 1) + "月　" + d.getDate() + "日　" + "日月火水木金土"[d.getDay()] + "曜日";
  }
  // 備考：大口で孫請けがあれば「(清水荷役) 912」（現行の配車日報と同じ書き方）
  function dailyNote(l) {
    if (l.bulk && l.subcontractor && l.unit !== "個") return "(" + l.subcontractor + ") " + (l.boxes || "");
    if (l.bulk && l.subcontractor) return "(" + l.subcontractor + ") " + (l.note || "");
    return l.note || "";
  }

  // 欄に収まらない長い文字は、見切れないように文字を小さくする（mm：欄の幅）
  function fitText(text, mm) {
    text = String(text == null ? "" : text);
    if (!text) return "";
    var w = 0;   // 文字の幅（全角1・半角0.55）を数える
    for (var i = 0; i < text.length; i++) w += text.charCodeAt(i) > 0xff ? 1 : 0.55;
    var room = (mm - 4) / 3.7;   // 10.5pt の全角1文字 ≒ 3.7mm
    if (w <= room) return esc(text);
    var pt = Math.max(6, Math.floor(10.5 * room / w * 10) / 10);
    return '<span style="font-size:' + pt + 'pt;letter-spacing:-.02em;">' + esc(text) + "</span>";
  }

  // keys：出す運転手のキー（省略で全員）
  function renderDailyPages(date, lines, keys) {
    lines = lines || [];
    if (!keys) keys = dailyDrivers(lines).map(function (d) { return d.key; });
    var html = "";
    keys.forEach(function (key) {
      var mine = lines.filter(function (l) { return dailyDriverKey(l) === key; });
      if (!mine.length) return;
      // 荷主ごとにまとめる（荷主・発地は変わったときだけ書く）
      var order = [];
      mine.forEach(function (l) { if (order.indexOf(l.customer_name) === -1) order.push(l.customer_name); });
      mine = mine.slice().sort(function (a, b) { return order.indexOf(a.customer_name) - order.indexOf(b.customer_name); });
      var label = dailyDriverLabel(mine[0]);
      var pages = [];
      for (var i = 0; i < mine.length; i += DAILY_ROWS) pages.push(mine.slice(i, i + DAILY_ROWS));
      var totalQty = 0, totalAmt = 0;
      mine.forEach(function (l) { totalQty += Number(l.quantity || 0); totalAmt += Number(l.amount || 0); });
      pages.forEach(function (pl, pi) {
        var prevCust = null, prevOrigin = null;
        var body = pl.map(function (l) {
          var showCust = l.customer_name !== prevCust;
          var showOrigin = showCust || l.origin !== prevOrigin;
          prevCust = l.customer_name; prevOrigin = l.origin;
          return "<tr>" +
            '<td class="c">' + (showCust ? fitText(l.customer_name, 26) : "") + "</td>" +
            '<td class="c">' + (showOrigin ? fitText(l.origin, 17) : "") + "</td>" +
            '<td class="c">' + fitText(l.destination, 40) + "</td>" +
            '<td class="c">' + fitText(l.item_name, 30) + "</td>" +
            '<td class="r">' + numOrBlank(l.quantity) + "</td>" +
            '<td class="r">' + numOrBlank(l.unit_price) + "</td>" +
            '<td class="r">' + numOrBlank(l.amount) + "</td>" +
            '<td class="r sep"></td><td class="r">0</td>' +
            '<td class="r sep">' + numOrBlank(l.amount) + "</td>" +
            '<td class="sep">' + fitText(dailyNote(l), 46) + "</td>" +
          "</tr>";
        }).join("");
        for (var k = pl.length; k < DAILY_ROWS; k++) {
          body += '<tr><td></td><td></td><td></td><td></td><td></td><td></td><td class="r">0</td><td class="sep"></td><td class="r">0</td><td class="r sep">0</td><td class="sep"></td></tr>';
        }
        var last = pi === pages.length - 1;
        html +=
          '<div class="page">' +
            '<div class="title">配車日報</div>' +
            (pages.length > 1 ? '<div class="page-no">' + (pi + 1) + " / " + pages.length + "</div>" : "") +
            '<div class="head"><div class="who"><span class="k">（車番・運転手）</span><span class="v">' + esc(label) + "</span></div>" +
              '<div class="date">' + esc(warekiFull(date)) + "</div></div>" +
            "<table><colgroup>" +
              '<col style="width:26mm"><col style="width:17mm"><col style="width:40mm"><col style="width:30mm"><col style="width:15mm">' +
              '<col style="width:19mm"><col style="width:21mm"><col style="width:19mm"><col style="width:15mm"><col style="width:21mm"><col>' +
            "</colgroup>" +
            "<thead><tr><th>荷主</th><th>発地</th><th>着地</th><th>品名</th><th>数量</th><th>請求単価</th><th>金額</th>" +
              '<th class="sep">支払単価</th><th>金額</th><th class="sep">合計</th><th class="sep">備考</th></tr></thead>' +
            "<tbody>" + body + "</tbody>" +
            (last ? '<tbody><tr class="foot"><td colspan="4"></td><td>' + num(totalQty) + "</td><td></td><td>" + num(totalAmt) + "</td><td></td><td></td><td>" + num(totalAmt) + "</td><td></td></tr></tbody>" : "") +
            "</table>" +
          "</div>";
      });
    });
    return html;
  }

  function dailyDocument(date, lines) {
    var pages = renderDailyPages(date, lines);
    if (!pages) return null;
    return "<!DOCTYPE html>\n<html lang=\"ja\"><head><meta charset=\"UTF-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1.0\">" +
      "<title>" + esc("配車日報_" + date) + "</title><style>" + DAILY_CSS + "</style></head><body>" + pages + "</body></html>";
  }

  // 配車日報は「1日分」で1つの書類。documents.source_id（uuid）は日付から決まる値にする
  function reportSourceId(date) { return "da11e000-0000-4000-8000-" + date.replace(/-/g, "").padStart(12, "0"); }

  // 記入完了した配車メモのある日の配車日報を記録（直近2か月は変わったら記録し直す）
  async function syncReports(docMap, result, progress) {
    if (typeof MemoBilling === "undefined") return;   // memo_billing.js を読み込んでいない画面では何もしない
    var recentFrom = addDays(today(), -CHANGE_CHECK_DAYS);
    var sheets = await fetchAll(function () {
      return supabaseClient.from("memo_sheets").select("*").order("id");
    });
    var dates = {};
    sheets.forEach(function (s) { if (!("completed_at" in s) || s.completed_at) dates[s.memo_date] = true; });
    var targets = Object.keys(dates).filter(function (d) { return needsCheck(docMap["report:" + reportSourceId(d)], d, recentFrom); }).sort();
    for (var i = 0; i < targets.length; i++) {
      var date = targets[i];
      if (progress) progress("配車日報を確認中… " + (i + 1) + " / " + targets.length);
      try {
        var lines = await MemoBilling.load({ from: date, to: date });
        var html = dailyDocument(date, lines);
        if (!html) continue;
        var r = await saveDoc({
          doc_type: "report", source_id: reportSourceId(date), doc_date: date, customer_id: null,
          customer_name: null, title: "配車日報 " + slash(date) + "（" + dailyDrivers(lines).length + "人）"
        }, html, docMap["report:" + reportSourceId(date)]);
        if (r !== "same") result[r]++;
      } catch (e) { result.errors.push("配車日報 " + date + "：" + e.message); }
    }
  }

  // 書類の控えは単体のHTMLにするので、画像は data URL にして埋め込む
  var imageCache = {};   // パス → data URL（なければ null）
  async function loadImage(path) {
    if (path in imageCache) return imageCache[path];
    var out = null;
    try {
      var res = await fetch(path, { cache: "no-store" });
      if (res.ok) {
        var blob = await res.blob();
        out = await new Promise(function (resolve) {
          var r = new FileReader();
          r.onload = function () { resolve(r.result); };
          r.onerror = function () { resolve(null); };
          r.readAsDataURL(blob);
        });
      }
    } catch (e) { out = null; }
    imageCache[path] = out;
    return out;
  }
  // 社印（丸い印鑑）は当面使わない（2026-12-11 ユーザー指示）。使うときは img/stamp.png を置き、ここを loadImage("img/stamp.png") に
  async function loadStamp() { return null; }
  function loadBlock() { return loadImage(COMPANY_BLOCK); }

  async function listDocs() {
    return fetchAll(function () {
      return supabaseClient.from("documents").select("*").order("doc_date", { ascending: false }).order("id");
    });
  }

  // 内容が前回と同じなら何もしない。変わっていればファイルを上書きし、バックアップ済みの印を外す
  // 戻り値: "created" / "updated" / "same"
  async function saveDoc(meta, html, existing) {
    var hash = await sha256(html);
    if (existing && !existing.deleted_at && existing.content_hash === hash) return "same";
    var path = meta.doc_type + "/" + meta.doc_date.slice(0, 4) + "/" + meta.doc_date + "_" + meta.source_id + ".html";
    var blob = new Blob([html], { type: "text/html;charset=utf-8" });
    var up = await supabaseClient.storage.from(BUCKET).upload(path, blob, { upsert: true, contentType: "text/html;charset=utf-8" });
    if (up.error) throw up.error;
    var row = {
      doc_type: meta.doc_type, source_id: meta.source_id, doc_date: meta.doc_date,
      customer_id: meta.customer_id || null, customer_name: meta.customer_name || "", title: meta.title,
      storage_path: path, size_bytes: blob.size, content_hash: hash,
      recorded_at: new Date().toISOString(), backed_up_at: null, deleted_at: null
    };
    var res = await supabaseClient.from("documents").upsert(row, { onConflict: "doc_type,source_id" });
    if (res.error) throw res.error;
    if (existing && existing.storage_path && existing.storage_path !== path) {
      await supabaseClient.storage.from(BUCKET).remove([existing.storage_path]);
    }
    return existing ? "updated" : "created";
  }

  // 記録する対象か：削除済みは作り直さない／期限切れの古いものは新規に作らない／直近は内容の変化を確認
  function needsCheck(existing, docDate, recentFrom) {
    if (existing && existing.deleted_at) return false;
    if (isExpired(docDate)) return false;
    if (!existing) return true;
    return docDate >= recentFrom;
  }

  async function syncMemos(docMap, result, progress) {
    var recentFrom = addDays(today(), -CHANGE_CHECK_DAYS);
    var sheets = await fetchAll(function () {
      return supabaseClient.from("memo_sheets").select("*, customers(name)").order("id");
    });
    // 記入完了の表だけを控えとして記録する（completed_at の列がないデータベースでは全部）
    sheets = sheets.filter(function (s) { return !("completed_at" in s) || s.completed_at; });
    var targets = sheets.filter(function (s) { return needsCheck(docMap["memo:" + s.id], s.memo_date, recentFrom); });
    if (targets.length === 0) return;

    var masters = await Promise.all([
      supabaseClient.from("destinations").select("name, rate_group"),
      supabaseClient.from("box_types").select("name, is_default, sort_order").order("sort_order").order("name"),
      supabaseClient.from("drivers").select("id, name, vehicle_no")
    ]);
    masters.forEach(function (m) { if (m.error) throw m.error; });
    var destinations = masters[0].data || [], boxTypes = masters[1].data || [], drivers = masters[2].data || [];

    var done = 0;
    for (var group of chunk(targets, 20)) {
      var ids = group.map(function (s) { return s.id; });
      var data = await Promise.all([
        fetchAll(function () { return supabaseClient.from("memo_sheet_columns").select("*").in("sheet_id", ids).order("id"); }),
        fetchAll(function () { return supabaseClient.from("dispatch_memo_items").select("*").in("memo_sheet_id", ids).order("id"); }),
        fetchAll(function () { return supabaseClient.from("memo_sheet_rates").select("*").in("sheet_id", ids).order("id"); }),
        fetchAll(function () { return supabaseClient.from("memo_sheet_blocks").select("*").in("sheet_id", ids).order("id"); }),
        // 大口（表がまだないデータベースでは空）
        fetchAll(function () { return supabaseClient.from("memo_bulk_items").select("*").in("sheet_id", ids).order("sort_order").order("id"); }).catch(function () { return []; })
      ]);
      for (var s of group) {
        done++;
        if (progress) progress("配車メモを確認中… " + done + " / " + targets.length);
        var customerName = s.customers ? s.customers.name : "(荷主未設定)";
        var html = memoDocument({
          sheet: s, customerName: customerName,
          columns: data[0].filter(function (x) { return x.sheet_id === s.id; }),
          items: data[1].filter(function (x) { return x.memo_sheet_id === s.id; }),
          rates: data[2].filter(function (x) { return x.sheet_id === s.id; }),
          blocks: data[3].filter(function (x) { return x.sheet_id === s.id; }),
          bulk: data[4].filter(function (x) { return x.sheet_id === s.id; }),
          destinations: destinations, boxTypes: boxTypes, drivers: drivers
        });
        if (!html) continue;   // 数量が入っていない表は記録しない
        try {
          var r = await saveDoc({
            doc_type: "memo", source_id: s.id, doc_date: s.memo_date, customer_id: s.customer_id,
            customer_name: customerName, title: "配車メモ " + customerName
          }, html, docMap["memo:" + s.id]);
          if (r !== "same") result[r]++;
        } catch (e) { result.errors.push("配車メモ " + s.memo_date + " " + customerName + "：" + e.message); }
      }
    }
  }

  async function recordInvoiceRow(inv, existing, co, stamp, block) {
    var res = await supabaseClient.from("invoice_lines").select("*").eq("invoice_id", inv.id);
    if (res.error) throw res.error;
    var name = invoiceCustomerName(inv) || (inv.customers ? inv.customers.name : "");
    var shortName = inv.customers ? inv.customers.name : name;
    var html = invoiceDocument(inv, res.data || [], co, stamp, block);
    return saveDoc({
      doc_type: "invoice", source_id: inv.id, doc_date: inv.issue_date, customer_id: inv.customer_id,
      customer_name: shortName,
      title: "請求書 " + shortName + "（" + slash(inv.period_start).slice(5) + "〜" + slash(inv.period_end).slice(5) + "）"
    }, html, existing);
  }

  async function loadCompany() {
    var res = await supabaseClient.from("company_settings").select("*").eq("id", 1).maybeSingle();
    if (res.error) throw res.error;
    return res.data || {};
  }

  async function syncInvoices(docMap, result, progress) {
    var recentFrom = addDays(today(), -CHANGE_CHECK_DAYS);
    var invs = await fetchAll(function () {
      return supabaseClient.from("invoices").select("*, customers(name, invoice_name)").eq("status", "issued").order("id");
    });
    var targets = invs.filter(function (inv) { return needsCheck(docMap["invoice:" + inv.id], inv.issue_date, recentFrom); });
    if (targets.length === 0) return;
    var co = await loadCompany();
    var stamp = await loadStamp();
    var block = await loadBlock();
    for (var i = 0; i < targets.length; i++) {
      if (progress) progress("請求書を確認中… " + (i + 1) + " / " + targets.length);
      try {
        var r = await recordInvoiceRow(targets[i], docMap["invoice:" + targets[i].id], co, stamp, block);
        if (r !== "same") result[r]++;
      } catch (e) { result.errors.push("請求書 " + targets[i].issue_date + "：" + e.message); }
    }
  }

  // 請求書1件をすぐ記録（発行済みにしたとき）
  async function recordInvoice(invoiceId) {
    var res = await supabaseClient.from("invoices").select("*, customers(name, invoice_name)").eq("id", invoiceId).single();
    if (res.error) throw res.error;
    if (res.data.status !== "issued") return "same";
    var ex = await supabaseClient.from("documents").select("*").eq("doc_type", "invoice").eq("source_id", invoiceId).maybeSingle();
    if (ex.error) throw ex.error;
    return recordInvoiceRow(res.data, ex.data, await loadCompany(), await loadStamp(), await loadBlock());
  }

  // バックアップ済みで保存期間（7年）を過ぎた書類のファイルを削除（一覧には「削除済み」として残す）
  async function purgeExpired(docs, result) {
    var targets = docs.filter(function (d) { return !d.deleted_at && d.backed_up_at && isExpired(d.doc_date); });
    for (var group of chunk(targets, 100)) {
      var rm = await supabaseClient.storage.from(BUCKET).remove(group.map(function (d) { return d.storage_path; }));
      if (rm.error) { result.errors.push("古い書類の削除：" + rm.error.message); continue; }
      var up = await supabaseClient.from("documents").update({ deleted_at: new Date().toISOString() })
        .in("id", group.map(function (d) { return d.id; }));
      if (up.error) { result.errors.push("古い書類の削除：" + up.error.message); continue; }
      result.purged += group.length;
    }
  }

  // 事務画面を開いたときなどに呼ぶ：記録の追加・更新と、期限切れの削除
  var running = null;
  function autoSync(progress) {
    if (running) return running;
    running = (async function () {
      var result = { created: 0, updated: 0, purged: 0, errors: [] };
      var docs = await listDocs();
      var docMap = {};
      docs.forEach(function (d) { docMap[d.doc_type + ":" + d.source_id] = d; });
      await syncMemos(docMap, result, progress);
      await syncInvoices(docMap, result, progress);
      await syncReports(docMap, result, progress);
      await purgeExpired(docs, result);
      return result;
    })();
    var p = running;
    p.then(function () { running = null; }, function () { running = null; });
    return p;
  }

  // ============================================================
  // 表示・ZIPバックアップ
  // ============================================================
  async function fetchDocText(doc) {
    var res = await supabaseClient.storage.from(BUCKET).download(doc.storage_path);
    if (res.error) throw res.error;
    return res.data.text();
  }

  // ポップアップがブロックされないよう、クリック直後に窓を開いてから中身を書き込む
  async function openDoc(doc) {
    var w = window.open("", "_blank");
    if (w) w.document.write('<p style="font-family:sans-serif;padding:20px;">読み込み中...</p>');
    try {
      var html = await fetchDocText(doc);
      if (!w) { alert("新しいタブを開けませんでした。ポップアップのブロックを解除してください。"); return; }
      w.document.open(); w.document.write(html); w.document.close();
    } catch (e) {
      if (w) w.close();
      alert("書類を開けませんでした: " + e.message);
    }
  }

  function zipPathOf(doc) {
    var name = safeName(doc.customer_name) || "荷主未設定";
    if (doc.doc_type === "memo") {
      return "配車メモ/" + doc.doc_date.slice(0, 7) + "/" + doc.doc_date + "_" + name + ".html";
    }
    if (doc.doc_type === "report") {
      return "配車日報/" + doc.doc_date.slice(0, 7) + "/" + doc.doc_date + "_配車日報.html";
    }
    return "請求書/" + doc.doc_date.slice(0, 4) + "/" + doc.doc_date + "発行_" + safeName(doc.title.replace(/^請求書\s*/, "")).replace(/\s+/g, "") + ".html";
  }

  // docs をZIPにまとめてダウンロードし、バックアップ済みの印を付ける
  async function downloadZip(docs, zipName, progress) {
    if (typeof JSZip === "undefined") throw new Error("ZIPの部品が読み込まれていません。ページを再読み込みしてください。");
    var live = docs.filter(function (d) { return !d.deleted_at; });
    if (live.length === 0) throw new Error("ダウンロードできる書類がありません。");
    var zip = new JSZip();
    var used = {};
    var csv = [["種類", "日付", "荷主", "書類名", "ZIP内のファイル", "記録日時"]];
    for (var i = 0; i < live.length; i++) {
      if (progress) progress("ZIPを作成中… " + (i + 1) + " / " + live.length);
      var d = live[i];
      var p = zipPathOf(d);
      if (used[p]) { var n = 2; while (used[p.replace(/\.html$/, "_" + n + ".html")]) n++; p = p.replace(/\.html$/, "_" + n + ".html"); }
      used[p] = true;
      zip.file(p, await fetchDocText(d));
      csv.push([TYPE_LABEL[d.doc_type] || d.doc_type, d.doc_date, d.customer_name || "", d.title, p, new Date(d.recorded_at).toLocaleString("ja-JP")]);
    }
    var csvText = "﻿" + csv.map(function (r) {
      return r.map(function (v) { return '"' + String(v).replace(/"/g, '""') + '"'; }).join(",");
    }).join("\r\n");
    zip.file("一覧.csv", csvText);
    if (progress) progress("ZIPを圧縮中…");
    var blob = await zip.generateAsync({ type: "blob", compression: "DEFLATE" });
    var a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = zipName;
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 60000);

    var now = new Date().toISOString();
    for (var group of chunk(live.map(function (d) { return d.id; }), 100)) {
      var up = await supabaseClient.from("documents").update({ backed_up_at: now }).in("id", group);
      if (up.error) throw up.error;
    }
    return { count: live.length, bytes: blob.size };
  }

  return {
    QUOTA_MB: QUOTA_MB, RETENTION_YEARS: RETENTION_YEARS, TYPE_LABEL: TYPE_LABEL,
    INVOICE_CSS: INVOICE_CSS, renderInvoicePages: renderInvoicePages, invoiceDocument: invoiceDocument,
    memoDocument: memoDocument,
    DAILY_CSS: DAILY_CSS, renderDailyPages: renderDailyPages, dailyDrivers: dailyDrivers,
    listDocs: listDocs, autoSync: autoSync, recordInvoice: recordInvoice,
    openDoc: openDoc, downloadZip: downloadZip,
    deleteDateOf: deleteDateOf, isExpired: isExpired, today: today, slash: slash
  };
})();
