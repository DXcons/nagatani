// ============================================================
// データ（元の表）のバックアップ
//   Supabase の各テーブルを CSV にして、1つの ZIP でダウンロードする。
//   無料プランには自動バックアップがないため、事務が定期的に保存しておく。
//   必要なもの：JSZip（docs.html で読み込み済み）
// ============================================================
var DataBackup = (function () {
  "use strict";

  // [テーブル名, ZIP内のファイル名]。マスタ → 配車 → 請求 の順
  var TABLES = [
    ["company_settings", "01_自社情報"],
    ["customers", "02_荷主"],
    ["destinations", "03_配送先（着地）"],
    ["box_types", "04_品名"],
    ["drivers", "05_運転手"],
    ["profiles", "06_ログインアカウント"],
    ["rate_items", "07_単価"],
    ["memo_sheets", "10_配車メモ_表"],
    ["memo_sheet_columns", "11_配車メモ_列（着地と運転手）"],
    ["dispatch_memo_items", "12_配車メモ_個数"],
    ["memo_sheet_rates", "13_配車メモ_単価"],
    ["memo_sheet_blocks", "14_配車メモ_備考欄"],
    ["report_days", "20_配車日報"],
    ["report_rows", "21_配車日報_明細"],
    ["invoices", "30_請求書"],
    ["invoice_lines", "31_請求書_明細"],
    ["documents", "40_書類の保管記録"]
  ];
  var LAST_KEY = "nagatani_last_data_backup";

  function pad(n) { return String(n).padStart(2, "0"); }
  function stamp() {
    var d = new Date();
    return d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + "_" + pad(d.getHours()) + pad(d.getMinutes());
  }

  async function fetchTable(name) {
    var out = [];
    for (var from = 0; ; from += 1000) {
      var res = await supabaseClient.from(name).select("*").order("id").range(from, from + 999);
      if (res.error) throw res.error;
      out = out.concat(res.data || []);
      if (!res.data || res.data.length < 1000) break;
    }
    return out;
  }

  function cell(v) {
    if (v === null || v === undefined) return "";
    if (typeof v === "object") v = JSON.stringify(v);
    v = String(v);
    return /[",\r\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
  }

  // Excel で文字化けしないよう、先頭に BOM を付けた UTF-8・改行 CRLF
  function toCsv(rows) {
    var cols = [];
    rows.forEach(function (r) { Object.keys(r).forEach(function (k) { if (cols.indexOf(k) === -1) cols.push(k); }); });
    var lines = [cols.map(cell).join(",")];
    rows.forEach(function (r) { lines.push(cols.map(function (c) { return cell(r[c]); }).join(",")); });
    return "﻿" + lines.join("\r\n") + "\r\n";
  }

  function saveBlob(blob, fileName) {
    var a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  }

  async function download(progress) {
    progress = progress || function () {};
    var zip = new JSZip();
    var summary = [], errors = [];
    for (var i = 0; i < TABLES.length; i++) {
      var t = TABLES[i];
      progress("データを読み込み中…（" + (i + 1) + "/" + TABLES.length + "）" + t[1]);
      try {
        var rows = await fetchTable(t[0]);
        zip.file(t[1] + ".csv", toCsv(rows));
        summary.push(t[1] + "（" + t[0] + "）: " + rows.length + " 件");
      } catch (e) {
        errors.push(t[1] + "（" + t[0] + "）: 読み込めませんでした - " + (e && e.message));
      }
    }
    var now = new Date();
    zip.file("はじめにお読みください.txt", [
      "株式会社ながたに 配車・請求アプリ　データのバックアップ",
      "作成日時：" + now.toLocaleString("ja-JP"),
      "",
      "■ 中身",
      "アプリのデータベースの表を、1つの表ごとに CSV ファイルにしたものです（Excel で開けます）。"
    ].concat(summary.map(function (s) { return "・" + s; })).concat(
      errors.length ? ["", "■ 読み込めなかった表"].concat(errors.map(function (s) { return "・" + s; })) : []
    ).concat([
      "",
      "■ 注意",
      "・ログインのパスワードは含まれません（安全のため保存されていません）。",
      "・id や ○○_id の列は、表どうしをつなぐための番号です。消したり書き換えたりしないでください。",
      "・データが消えたときは、このファイルを使って Supabase の表に戻せます（作業は開発担当に依頼してください）。",
      "・配車メモや請求書の「見た目どおりの書類」は、書類のZIPバックアップの方に入っています。"
    ]).join("\r\n"));

    progress("ZIPファイルを作成中…");
    var blob = await zip.generateAsync({ type: "blob", compression: "DEFLATE" });
    var fileName = "ながたに_データバックアップ_" + stamp() + ".zip";
    saveBlob(blob, fileName);
    try { localStorage.setItem(LAST_KEY, now.toISOString()); } catch (e) { /* 保存できなくても続行 */ }
    return { fileName: fileName, bytes: blob.size, tables: summary.length, errors: errors };
  }

  function lastBackupAt() {
    try { var v = localStorage.getItem(LAST_KEY); return v ? new Date(v) : null; } catch (e) { return null; }
  }

  return { download: download, lastBackupAt: lastBackupAt };
})();
