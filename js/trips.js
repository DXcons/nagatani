// ============================================================
// 運転手の「運行中・遠方帰り」の判定（配車メモ・運転実績で共通）
//   配送先（着地）の trip_days ＝ 境港を出てから戻るまでの日数（出発日を1日目と数える）
//     例）日帰り = 1、東京方面（出発日の2日後に戻る）= 3
//   配車メモの日付を「出発日」とみなし、
//     出発日 ＋ trip_days − 1 日 が「帰着予定日」。それまでは運行中（境港に戻っていない）。
// ============================================================
var TripStatus = (function () {
  "use strict";

  var LOOKBACK_DAYS = 10;   // 何日前の配車まで見るか（最長の運行日数より長くしておく）

  function ymd(d) {
    return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  }
  function addDays(s, n) {
    var p = s.split("-").map(Number);
    return ymd(new Date(p[0], p[1] - 1, p[2] + n));
  }
  function md(s) { var p = s.split("-"); return Number(p[1]) + "/" + Number(p[2]); }

  // 期間内の「運転手が決まっている着地」を読み込む → [{driver_id, date, destination, customer}]
  async function loadAssignments(from, to) {
    var { data: sheets, error } = await supabaseClient.from("memo_sheets")
      .select("id, memo_date, customers(name)").gte("memo_date", from).lte("memo_date", to);
    if (error) throw error;
    if (!sheets || !sheets.length) return [];
    var byId = {};
    sheets.forEach(function (s) { byId[s.id] = s; });
    var { data: cols, error: e2 } = await supabaseClient.from("memo_sheet_columns")
      .select("sheet_id, destination, driver_id").in("sheet_id", sheets.map(function (s) { return s.id; }))
      .not("driver_id", "is", null).limit(10000);
    if (e2) throw e2;
    var out = (cols || []).map(function (c) {
      var s = byId[c.sheet_id];
      return { driver_id: c.driver_id, date: s.memo_date, destination: c.destination, customer: s.customers ? s.customers.name : "" };
    });
    // 大口の便（表がまだないデータベースでは無視）
    var br = await supabaseClient.from("memo_bulk_items").select("sheet_id, destination, driver_id")
      .in("sheet_id", sheets.map(function (s) { return s.id; })).not("driver_id", "is", null).limit(10000);
    if (!br.error) (br.data || []).forEach(function (b) {
      var s = byId[b.sheet_id];
      if (s && b.destination) out.push({ driver_id: b.driver_id, date: s.memo_date, destination: b.destination, customer: s.customers ? s.customers.name : "" });
    });
    return out;
  }

  // assignments と配送先マスタから、運転手ごとの運行（1日1運行）を作る
  function build(assignments, destinations) {
    var tripDays = {};
    (destinations || []).forEach(function (d) { tripDays[d.name] = Math.max(1, Number(d.trip_days) || 1); });
    var trips = {};   // driver_id -> date -> {date, days, dest, returnDate}
    (assignments || []).forEach(function (a) {
      var t = tripDays[a.destination] || 1;
      var byDate = (trips[a.driver_id] = trips[a.driver_id] || {});
      var cur = byDate[a.date];
      if (!cur || t > cur.days) byDate[a.date] = { date: a.date, days: t, dest: a.destination, returnDate: addDays(a.date, t - 1) };
    });

    // その日（date）の朝の時点での状態。該当なしなら null
    //   type: "away"（まだ戻っていない）／"back"（前日に遠方から帰着）／"prev"（前回の運行が遠方）
    function statusOn(driverId, date) {
      var list = Object.values(trips[driverId] || {})
        .filter(function (t) { return t.date < date && t.date >= addDays(date, -LOOKBACK_DAYS); })
        .sort(function (a, b) { return a.date < b.date ? -1 : 1; });
      var away = list.filter(function (t) { return t.returnDate >= date; }).pop();
      if (away) {
        return {
          type: "away", trip: away,
          short: away.returnDate === date ? "本日帰着予定" : md(away.returnDate) + "帰着予定",
          text: "運行中：" + md(away.date) + "発 " + away.dest + " → " + (away.returnDate === date ? "本日" : md(away.returnDate)) + " 帰着予定（まだ境港に戻っていません）"
        };
      }
      var last = list.pop();
      if (!last || last.days < 2) return null;
      if (last.returnDate === addDays(date, -1)) {
        return {
          type: "back", trip: last, short: "昨日 遠方から帰着",
          text: "昨日 遠方から帰着（" + md(last.date) + "発 " + last.dest + "）。宿泊を伴う長距離運行のあとは、継続12時間以上の休息が必要な場合があります"
        };
      }
      return { type: "prev", trip: last, short: "前回は遠方", text: "前回は遠方の運行（" + md(last.date) + "発 " + last.dest + "、" + md(last.returnDate) + "帰着）" };
    }

    return { statusOn: statusOn, tripOf: function (driverId, date) { return (trips[driverId] || {})[date] || null; } };
  }

  return { LOOKBACK_DAYS: LOOKBACK_DAYS, loadAssignments: loadAssignments, build: build, addDays: addDays, md: md };
})();
