// ============================================================
// 配車メモ → 請求明細（事務画面・請求書で共通）
//   運転手の割り当て（配車日報への変換）を使わない運用のため、
//   配車メモに入力された個数を、そのまま事務画面と請求書に出す。
//   ・すでに割り当て済み（assigned = true）の個数は配車日報側に入っているので除く（二重計上を防ぐ）
//   ・着地・品名は、配送先リスト／品名リストの「請求書用の名前」に置き換える
//   ・単価は、配車メモのその表の「運賃」（単価グループ×品名）→ なければ単価マスタ（荷主×着地×品名）
//   ・大口（memo_bulk_items、2026-12-11）：1便 = 大口の行（数量×単位×単価）＋ 端数の行（小口：個数×単価）
//   ・記入完了（memo_sheets.completed_at）の表だけ。未完了の表は pending に返す
// ============================================================
var MemoBilling = (function () {
  "use strict";

  var TABS = ["200円", "250円", "280円", "380円", "その他"];

  // opts: { from, to, customerId（省略可） }
  // 戻り値: [{ date, customer_id, customer_name, origin, destination, item_name, quantity, unit, unit_price, amount,
  //            note, driver_name, vehicle_no, boxes（個数の合計用）, bulk（大口の行か）, memo_destination, memo_item_name, sheet_id }]
  async function load(opts) {
    return (await loadWithPending(opts)).lines;
  }

  // 戻り値: { lines, pending: [{ date, customer_name, sheet_id }] }
  // （completed_at の列がまだないデータベースでは、従来どおり全部を完了扱い）
  async function loadWithPending(opts) {
    // 期間内の表（荷主×日付）
    var sq = supabaseClient.from("memo_sheets").select("*, customers(name)")
      .gte("memo_date", opts.from).lte("memo_date", opts.to).limit(10000);
    if (opts.customerId) sq = sq.eq("customer_id", opts.customerId);
    var { data: sheetRows, error: se } = await sq;
    if (se) throw se;
    sheetRows = sheetRows || [];
    if (!sheetRows.length) return { lines: [], pending: [] };
    var allSheetIds = sheetRows.map(function (s) { return s.id; });
    var sheetById = {};
    sheetRows.forEach(function (s) { sheetById[s.id] = s; });

    // 小口の個数と、大口の便
    var { data: items, error } = await supabaseClient.from("dispatch_memo_items")
      .select("id, memo_date, customer_id, memo_sheet_id, origin, destination, item_name, quantity, note, assigned, created_at")
      .in("memo_sheet_id", allSheetIds).eq("assigned", false).limit(10000);
    if (error) throw error;
    items = (items || []).filter(function (it) { return it.quantity != null && Number(it.quantity) !== 0; });
    var bulks = [];
    var br = await supabaseClient.from("memo_bulk_items").select("*").in("sheet_id", allSheetIds).limit(10000);
    if (!br.error) bulks = (br.data || []).filter(hasBulkContent);   // 大口の表がまだないデータベースでは大口なし

    // 記入完了の確認（中身のある表だけ）
    var used = {};
    items.forEach(function (it) { used[it.memo_sheet_id] = true; });
    bulks.forEach(function (b) { used[b.sheet_id] = true; });
    var hasCol = sheetRows.some(function (s) { return "completed_at" in s; });
    var done = {}, pending = [];
    sheetRows.forEach(function (s) {
      if (!used[s.id]) return;
      if (!hasCol || s.completed_at) done[s.id] = true;
      else pending.push({ date: s.memo_date, customer_name: s.customers ? s.customers.name : "", sheet_id: s.id });
    });
    pending.sort(function (a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : 0; });
    items = items.filter(function (it) { return done[it.memo_sheet_id]; });
    bulks = bulks.filter(function (b) { return done[b.sheet_id]; });
    if (!items.length && !bulks.length) return { lines: [], pending: pending };

    var sheetIds = allSheetIds.filter(function (id) { return done[id]; });
    var res = await Promise.all([
      supabaseClient.from("memo_sheet_rates").select("sheet_id, rate_group, item_name, unit_price").in("sheet_id", sheetIds).limit(10000),
      supabaseClient.from("memo_sheet_columns").select("sheet_id, destination, driver_id, sort_order").in("sheet_id", sheetIds).limit(10000),
      // select("*")：請求書用の名前（invoice_name）の列がまだないデータベースでも読めるように
      supabaseClient.from("destinations").select("*"),
      supabaseClient.from("box_types").select("*"),
      supabaseClient.from("rate_items").select("customer_id, destination, item_name, unit_price"),
      supabaseClient.from("drivers").select("id, name, vehicle_no")
    ]);
    for (var i = 0; i < res.length; i++) if (res[i].error) throw res[i].error;
    var rates = res[0].data || [], cols = res[1].data || [], dests = res[2].data || [], boxes = res[3].data || [];
    var rateItems = res[4].data || [], drivers = res[5].data || [];

    var destGroup = {}, destInv = {}, boxInv = {}, driverById = {};
    dests.forEach(function (d) { destGroup[d.name] = d.rate_group; if (d.invoice_name) destInv[d.name] = d.invoice_name; });
    boxes.forEach(function (b) { if (b.invoice_name) boxInv[b.name] = b.invoice_name; });
    drivers.forEach(function (d) { driverById[d.id] = d; });
    function groupOf(dest) { var g = destGroup[dest]; return TABS.indexOf(g) !== -1 ? g : "その他"; }

    var rateMap = {};
    rates.forEach(function (r) { if (r.unit_price != null) rateMap[r.sheet_id + "|" + r.rate_group + "|" + r.item_name] = Number(r.unit_price); });
    var colDriver = {}, colOrder = {};
    cols.forEach(function (c) {
      if (c.driver_id) colDriver[c.sheet_id + "|" + c.destination] = c.driver_id;
      colOrder[c.sheet_id + "|" + c.destination] = c.sort_order || 0;
    });
    var boxOrder = {};
    boxes.forEach(function (b, i) { boxOrder[b.name] = b.sort_order != null ? b.sort_order : i; });

    // 並び順：日付 → 大口（入力順）→ 小口：単価グループ（今の請求書と同じ 380→280→200→250→その他）→ 表の列の順 → 品名リストの順
    var GROUP_ORDER = ["380円", "280円", "200円", "250円", "その他"];
    items.sort(function (a, b) {
      if (a.memo_date !== b.memo_date) return a.memo_date < b.memo_date ? -1 : 1;
      var ga = GROUP_ORDER.indexOf(groupOf(a.destination)), gb = GROUP_ORDER.indexOf(groupOf(b.destination));
      if (ga !== gb) return ga - gb;
      var ca = colOrder[a.memo_sheet_id + "|" + a.destination] || 0, cb = colOrder[b.memo_sheet_id + "|" + b.destination] || 0;
      if (ca !== cb) return ca - cb;
      if (a.destination !== b.destination) return a.destination < b.destination ? -1 : 1;
      return (boxOrder[a.item_name] == null ? 999 : boxOrder[a.item_name]) - (boxOrder[b.item_name] == null ? 999 : boxOrder[b.item_name]);
    });
    bulks.sort(function (a, b) {
      var da = sheetById[a.sheet_id].memo_date, db = sheetById[b.sheet_id].memo_date;
      if (da !== db) return da < db ? -1 : 1;
      if ((a.sort_order || 0) !== (b.sort_order || 0)) return (a.sort_order || 0) - (b.sort_order || 0);
      return a.created_at < b.created_at ? -1 : 1;
    });

    function driverInfo(id) { var d = driverById[id]; return { name: d ? d.name : "", vehicle: d ? d.vehicle_no || "" : "" }; }
    function base(sheet) {
      return { date: sheet.memo_date, customer_id: sheet.customer_id, customer_name: sheet.customers ? sheet.customers.name : "", origin: "境港", sheet_id: sheet.id };
    }

    var lines = [];
    // 大口（1便 → 大口の行 ＋ 端数の行）
    bulks.forEach(function (b) {
      var sheet = sheetById[b.sheet_id];
      var dest = destInv[b.destination] || b.destination || "";
      var item = boxInv[b.item_name] || b.item_name || "";
      var drv = driverInfo(b.driver_id);
      // 大口の行：単価か積んだ個数が入っていれば出す（単価が空なら「未設定」として赤く出る）
      if (num(b.bulk_price) != null || num(b.box_count)) {
        var q = num(b.bulk_qty) == null ? 1 : num(b.bulk_qty), p = num(b.bulk_price);
        var memoNote = [num(b.box_count) != null ? String(num(b.box_count)) : "", b.note || ""].filter(Boolean).join(" ");
        lines.push(Object.assign(base(sheet), {
          destination: dest, item_name: item, quantity: q, unit: b.bulk_unit || "車", unit_price: p,
          amount: p == null ? 0 : q * p, note: memoNote || null, driver_name: drv.name, vehicle_no: drv.vehicle,
          boxes: num(b.box_count) || 0, bulk: true, subcontractor: b.subcontractor || "", memo_destination: b.destination, memo_item_name: b.item_name
        }));
      }
      if (num(b.frac_qty)) {
        var fq = num(b.frac_qty), fp = num(b.frac_price);
        lines.push(Object.assign(base(sheet), {
          destination: dest, item_name: item, quantity: fq, unit: "個", unit_price: fp,
          amount: fp == null ? 0 : fq * fp, note: "大口の端数", driver_name: drv.name, vehicle_no: drv.vehicle,
          boxes: fq, bulk: true, subcontractor: b.subcontractor || "", memo_destination: b.destination, memo_item_name: b.item_name
        }));
      }
    });
    // 小口
    items.forEach(function (it) {
      var sheet = sheetById[it.memo_sheet_id];
      var dest = destInv[it.destination] || it.destination;
      var item = boxInv[it.item_name] || it.item_name;
      var price = rateMap[it.memo_sheet_id + "|" + groupOf(it.destination) + "|" + it.item_name];
      if (price === undefined) {
        var m = rateItems.find(function (r) { return r.customer_id === it.customer_id && r.destination === dest && r.item_name === item; });
        price = m && m.unit_price != null ? Number(m.unit_price) : null;
      }
      var drv = driverInfo(colDriver[it.memo_sheet_id + "|" + it.destination]);
      var qty = Number(it.quantity);
      lines.push(Object.assign(base(sheet), {
        origin: it.origin || "境港", destination: dest, item_name: item, quantity: qty, unit: "個",
        unit_price: price, amount: price == null ? 0 : qty * price, note: it.note || null,
        driver_name: drv.name, vehicle_no: drv.vehicle, boxes: qty, bulk: false,
        memo_destination: it.destination, memo_item_name: it.item_name, item_id: it.id
      }));
    });
    // 日付順（同じ日の中は 大口 → 小口 のまま）
    lines = lines.map(function (l, i) { l._i = i; return l; }).sort(function (a, b) {
      if (a.date !== b.date) return a.date < b.date ? -1 : 1;
      if (a.bulk !== b.bulk) return a.bulk ? -1 : 1;
      return a._i - b._i;
    });
    return { lines: lines, pending: pending };
  }

  function num(v) { return v === null || v === undefined || v === "" ? null : Number(v); }
  // 中身のある便（大口の単価・積んだ個数・端数のどれかが入っている）
  function hasBulkContent(b) {
    return num(b.bulk_price) != null || !!num(b.box_count) || !!num(b.frac_qty);
  }

  return { load: load, loadWithPending: loadWithPending };
})();
