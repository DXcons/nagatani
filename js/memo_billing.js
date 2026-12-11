// ============================================================
// 配車メモ → 請求明細（事務画面・請求書で共通）
//   運転手の割り当て（配車日報への変換）を使わない運用のため、
//   配車メモに入力された個数を、そのまま事務画面と請求書に出す。
//   ・すでに割り当て済み（assigned = true）の個数は配車日報側に入っているので除く（二重計上を防ぐ）
//   ・着地・品名は、配送先リスト／品名リストの「請求書用の名前」に置き換える
//   ・単価は、配車メモのその表の「運賃」（単価グループ×品名）→ なければ単価マスタ（荷主×着地×品名）
// ============================================================
var MemoBilling = (function () {
  "use strict";

  var TABS = ["200円", "250円", "280円", "380円", "その他"];

  // opts: { from, to, customerId（省略可） }
  // 戻り値: [{ date, customer_id, customer_name, origin, destination, item_name, quantity, unit_price, amount,
  //            note, driver_name, vehicle_no, memo_destination, memo_item_name, sheet_id, item_id }]
  async function load(opts) {
    return (await loadWithPending(opts)).lines;
  }

  // 記入完了（memo_sheets.completed_at）の表の個数だけを lines に入れる。
  // 個数は入っているがまだ完了していない表は pending に [{ date, customer_name, sheet_id }] で返す
  // （completed_at の列がまだないデータベースでは、従来どおり全部を完了扱い）
  async function loadWithPending(opts) {
    var q = supabaseClient.from("dispatch_memo_items")
      .select("id, memo_date, customer_id, memo_sheet_id, origin, destination, item_name, quantity, note, assigned, customers(name)")
      .gte("memo_date", opts.from).lte("memo_date", opts.to)
      .eq("assigned", false).not("memo_sheet_id", "is", null)
      .order("memo_date").order("created_at").limit(10000);
    if (opts.customerId) q = q.eq("customer_id", opts.customerId);
    var { data: items, error } = await q;
    if (error) throw error;
    items = (items || []).filter(function (it) { return it.quantity != null && Number(it.quantity) !== 0; });
    if (!items.length) return { lines: [], pending: [] };

    var allSheetIds = [];
    items.forEach(function (it) { if (allSheetIds.indexOf(it.memo_sheet_id) === -1) allSheetIds.push(it.memo_sheet_id); });

    // 記入完了の確認
    var { data: sheetRows, error: se } = await supabaseClient.from("memo_sheets").select("*, customers(name)").in("id", allSheetIds);
    if (se) throw se;
    sheetRows = sheetRows || [];
    var hasCol = sheetRows.some(function (s) { return "completed_at" in s; });
    var done = {}, pending = [];
    sheetRows.forEach(function (s) {
      if (!hasCol || s.completed_at) done[s.id] = true;
      else pending.push({ date: s.memo_date, customer_name: s.customers ? s.customers.name : "", sheet_id: s.id });
    });
    pending.sort(function (a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : 0; });
    items = items.filter(function (it) { return done[it.memo_sheet_id]; });
    if (!items.length) return { lines: [], pending: pending };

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

    // 並び順：日付 → 単価グループ（今の請求書と同じ 380→280→200→250→その他）→ 表の列の順 → 品名リストの順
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

    var lines = items.map(function (it) {
      var dest = destInv[it.destination] || it.destination;
      var item = boxInv[it.item_name] || it.item_name;
      var price = rateMap[it.memo_sheet_id + "|" + groupOf(it.destination) + "|" + it.item_name];
      if (price === undefined) {
        var m = rateItems.find(function (r) { return r.customer_id === it.customer_id && r.destination === dest && r.item_name === item; });
        price = m && m.unit_price != null ? Number(m.unit_price) : null;
      }
      var drv = driverById[colDriver[it.memo_sheet_id + "|" + it.destination]];
      var qty = Number(it.quantity);
      return {
        date: it.memo_date, customer_id: it.customer_id, customer_name: it.customers ? it.customers.name : "",
        origin: it.origin || "境港", destination: dest, item_name: item, quantity: qty,
        unit_price: price, amount: price == null ? 0 : qty * price, note: it.note || null,
        driver_name: drv ? drv.name : "", vehicle_no: drv ? drv.vehicle_no || "" : "",
        memo_destination: it.destination, memo_item_name: it.item_name, sheet_id: it.memo_sheet_id, item_id: it.id
      };
    });
    return { lines: lines, pending: pending };
  }

  return { load: load, loadWithPending: loadWithPending };
})();
