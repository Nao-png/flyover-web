// 高岡専用のビューア（takaoka.html）の設定: 走らせる電車と、はじめに見る場所。gpu-traffic.js が読む（TRAFFIC_CONFIG）。
// 線路の名前は地図のデータ（OpenFreeMap のベクタータイル）にないので、線路の向きで分ける:
// - 路面電車（万葉線）: アイトラム（MLRV1000 形。2 車体）
// - 南北に向いた線路（氷見線・城端線）: キハ 40 形（1〜2 両。朱色のものと、ときどき、高岡駅の側線に止まっている
//   忍者ハットリくんの絵の車両を写真から切り出したもの）
// - 東西に向いた、ほとんど高架の線路（北陸新幹線）: E7 系（12 両）
// - 東西に向いた線路（あいの風とやま鉄道）: 521 系（2 両。海の側（北）が青、山の側（南）が緑）
// - 車: 背の高い軽自動車・小さいハッチバック・ミニバン・プリウス・SUV・軽トラック・中型トラック・加越能バス
// 形は gpu-models.js（参考写真と公開されている寸法をもとに作ったもの）。?carve=1 なら、前の、止まっている車両を写真の 3D から
// 切り出した形を使う（写真を切り出せないときは、組み立てた簡単な形）
'use strict';
const TRAFFIC_CONFIG = (() => {
  const CARVE = new URLSearchParams(location.search).get('carve') === '1';
  const AITRAM_RED = [0.68, 0.19, 0.15];      // 写真のアイトラムの赤（組み立てた運転台の色）
  const KIHA_BLUE = [0.55, 0.75, 0.82];       // 写真のキハ 40 の水色（写真がないとき）
  const E7_WHITE = [0.61, 0.66, 0.71], E7_BLUE = [0.22, 0.34, 0.58];   // 写真の E7 系の白い車体と、鼻の上の青
  // 線 p（kind: rail か tram、ns: 南北向きか、len: 長さ [m]）に走らせる電車。cars: [形, 向きを逆にするか] を先頭から。
  // v 速さ [m/s]、accel・brake 加速度と減速度 [m/s²]、dwell 駅に止まる秒数、turn 端で折り返すまでの秒数、every 何 m に 1 編成か、
  // near 駅の点から何 m の線路までを、その駅とみなすか、gap 車両の間 [m]、lift レールの上の高さ（地面から。線路の高さを測れた所では使わない）[m]、deck 橋の上で足す高さ [m]（長い高架）
  function train(p) { return CARVE ? carvedTrain(p) : modelTrain(p); }
  // cars: [形, 向きを逆にするか, 前が西を向くときの形（左右の色が違う 521 系）]。車両の間は形に入っている（gap 0）
  function modelTrain(p) {
    const t = carvedTrain(p), one = [1, 1, 1];
    if (p.kind === 'tram') return { ...t, cars: [['mAitramA', false], ['mAitramB', true]], gap: 0, color: one, accent: one };
    if (!p.ns && p.bridge > 0.6) {      // パンタグラフは 3 号車と 7 号車
      const mid = Array.from({ length: 10 }, (_, i) => [i === 1 || i === 5 ? 'mE7p' : 'mE7m', false]);
      return { ...t, cars: [['mE7a', false], ...mid, ['mE7a', true]], gap: 0, color: one, accent: one };
    }
    if (p.ns) return Math.random() < 0.3 ? t : { ...t, cars: t.cars.map(([, f]) => ['mKiha', f]), gap: 0, color: one, accent: one };
    return { ...t, cars: [['m521a', false, 'm521aH'], ['m521b', true, 'm521bH']], gap: 0, color: one, accent: one };
  }
  function carvedTrain(p) {
    if (p.kind === 'tram') {
      return { cars: [['aitramA', false], ['aitramB', true]], v: 9, accel: 0.9, brake: 1.0, dwell: 20, turn: 40, every: 1500,
        near: 30, gap: 0.25, lift: 0.02, color: AITRAM_RED, accent: AITRAM_RED };
    }
    if (!p.ns && p.bridge > 0.6) {     // 東西に向いた、ほとんど高架の線路（北陸新幹線）: E7 系 12 両
      const cars = [['e7a', false], ...Array(10).fill(['e7m', false]), ['e7a', true]];
      // deck: 高架の上の高さ（新高岡駅のあたりで、地面からレールまで 9.5 m ほど）
      return { cars, v: 60, accel: 0.6, brake: 0.8, dwell: 60, turn: 90, every: 8000, near: 200, gap: 0.5, lift: 0.25, deck: 9.5,
        color: E7_WHITE, accent: E7_BLUE };
    }
    if (p.ns) {
      const two = Math.random() < 0.5;
      return { cars: two ? [['kiha40', false], ['kiha40', true]] : [['kiha40', false]], v: 15, accel: 0.6, brake: 0.8, dwell: 40,
        turn: 60, every: 3000, near: 90, gap: 0.6, lift: 0.25, color: KIHA_BLUE, accent: KIHA_BLUE };
    }
    return { cars: [['e521a', false], ['e521b', true]], v: 18, accel: 0.8, brake: 0.9, dwell: 35, turn: 60, every: 2500,
      near: 90, gap: 0.6, lift: 0.25, color: [0.88, 0.89, 0.9], accent: [0.15, 0.62, 0.72] };
  }
  // 写真の 3D に写っている、止まった電車と車を切り出して使う形（gpu-traffic.js が /api/carve.bin に頼む。flyover/carve.py）。
  // a・b: 車両の両端のおおよその緯度経度、L・W・H: 実物の長さ・幅・高さ [m]、keep: 写真のきれいな半分（もう半分はそれを
  // 180 度回したもの）、end・side: 真ん中を測る基準にする端と側面、trim: 両端から切り落とす長さ [m]（そこには組み立てた形の
  // 運転台を付ける）、mirror: 反対の側を、回したものでなく左右に映したものにする、half: 2 車体の路面電車の
  // 1 車体だけにする、fill: この高さ [m] の側面の帯で、まわりより暗い所（写り込んだ影など）を帯の色で塗る。
  // bottom: これより低い所 [m] の写真を捨てる、under: これより低い所 [m] は組み立てた形を足す、paint・accent: 車体と帯の色
  // hug: 足した組み立てた形の幅を、写真の下の端の幅に合わせる（鼻の形も合い、段差が出ない）
  // （写真から求めた色の代わり）、nose: 前の細くなる鼻の長さ [m]（中の板をそこで止め、fit では形を変えない）、panels: false なら中の板を
  // 付けない（写真の車体が屋根の近くで細く、板がはみ出すとき）、fit: 1 m ごとに、側面の外側を実物の幅に伸び縮みさせる
  // 写真が撮り直されて、そこに電車がいなくなれば、形を組み立てたもの（gpu-vehicles.js）を使う
  const carvedAll = {
    // 万葉線の米島口の車庫のアイトラム（赤）。庫の側（右）は建物が、西の端は隣の電車がくっついているので、東半分の
    // 左側を使う（右側はそれを左右に映したもの）。前の顔は隠れて撮れていないので、運転台は組み立てた形に、側面の写真を
    // 切り貼りしたもの
    aitramA: { a: [36.77322, 137.03939], b: [36.77336, 137.03957], L: 18.4, W: 2.4, H: 3.9, keep: 'y+', trim: 1.6,
      mirror: true, half: true, fill: [2.5, 3.6],
      // 運転台に貼る、側面の写真の切り取り（x0, x1, z0, z1 [m]）: 窓の上の赤、窓枠とガラス、窓の下の赤、窓の間の柱の
      // 黒（前の窓と、その下の黒い面に貼る）
      parts: { top: [0.4, 2.6, 2.65, 3.15], glass: [0.25, 1.75, 1.1, 2.5], low: [-3.0, 1.5, 0.35, 1.05],
        black: [-1.95, -1.45, 2.0, 2.3] } },
    aitramB: 'aitramA',
    // あいの風とやま鉄道の富山の車両基地（富山駅の東）に止まっている 521 系の 2 両のうち、南の 1 両（a が隣の車両との
    // つなぎ目、b が運転台の端）。隣の車両とつながっていて端の位置を測れないので、a・b の真ん中をそのまま真ん中にする
    // （end: 'fix'）。東の側面を使う（西の側面はそれを左右に映したもの）。まわりの低い所（検修のピット）がレールより
    // 0.85 m 低いので、そこからの高さを引く（z0）。床の下（台車など）は写っていないので、組み立てた形のものを
    // 付ける（under: 床の高さ [m]）。2 両目はこれを逆向きに置く
    e521a: { a: [36.7087034, 137.2367632], b: [36.7085377, 137.2366757], L: 20, W: 2.95, H: 4.3, keep: 'y+', end: 'fix',
      mirror: true, z0: 0.85, under: 1.1 },
    e521b: 'e521a',
    // 高岡駅の側線のキハ 40（忍者ハットリくんの絵の車両）。東の端は手前の建物の写真が貼られているので、西半分を使う
    // paint: 車体の色（写真から求めると床下の暗い色になるので、側面の水色を書いておく）。roof: 屋根の機器が真ん中から
    // 1.5 m ほど後ろにずれているので、屋根の真ん中は写真の全部をそのまま使う（回すと機器が 2 つに増えるので）。mirror:
    // 後ろ半分を回さず、前後に映して前半分にする（側面の絵が真ん中でつながる。回すと反対の側面の絵が来て切れ目ができる）
    // 東京の田端の車両基地（東京新幹線車両センター）の E7 系の先頭車と、その後ろの中間車。隣の車両がくっついて、側面の
    // 下（窓の下の帯から下）は写っていないので切り捨て（bottom）、そこは組み立てた形（under）。左側は架線の柱などが
    // 写り込んでいるので、右側を左右に映して使う（真ん中は両側の真ん中で測る: side 'mid'）。写真の側面はへこんだり
    // ゆがんだりしているので、1 m ごとに幅を実物に合わせる（fit。先頭車の鼻は形を変えない）。組み立てた下の部分には、アイトラムの
    // 運転台と同じように、側面の白い所（端の近くの窓のない所の、窓の下と、その下の暗い線の間）を切り取って貼る（parts。tile: 横は裏返しながらくり返して、つなぎ目を出さない）。写真の車両のつなぎ目は、a・b から決めた箱の
    // 端からずれているので、箱を前後にずらす（shift [m]）
    e7a: { a: [35.742281, 139.7565334], b: [35.7424324, 139.7563057], shift: 1.2, L: 26.05, W: 3.38, H: 4.0, keep: 'y-', side: 'mid',
      mirror: true, end: 'x+', bottom: 1.9, under: 1.9, hug: true, fit: true, nose: 9.1, panels: false, paint: E7_WHITE, accent: E7_BLUE,
      parts: { top: [-12.7, -10.6, 2.43, 2.64], low: [-12.7, -10.6, 2.43, 2.64] }, tile: true },
    e7m: { a: [35.7421383, 139.7567481], b: [35.742281, 139.7565334], shift: 2.3, L: 25, W: 3.38, H: 4.0, keep: 'y-', side: 'mid',
      mirror: true, end: 'fix', bottom: 1.9, under: 1.9, hug: true, fit: true, panels: false, paint: E7_WHITE, accent: E7_BLUE,
      parts: { top: [9, 12, 2.43, 2.64], low: [9, 12, 2.43, 2.64] }, tile: true },
    kiha40: { a: [36.74073, 137.01450], b: [36.74072, 137.01478], L: 21.3, W: 2.93, H: 4.2, keep: 'x-', roof: 3.4,
      mirror: true, paint: [0.39, 0.47, 0.5] },
    // 駐車場に止まっている車（a が後ろ、b が前）。base: 写真を読めないときに使う、組み立てた形（それを L・W・H に
    // 伸び縮みさせる）。keep: 'none' は写真をそのまま全部使う
    // 北緯 36.747、東経 137.0355 あたりの駐車場の銀色のミニバン（日の当たる側は下が欠けているので、影の側を左右に映して使う）
    pMinivan: { a: [36.746999, 137.03554], b: [36.747035, 137.035564], L: 4.7, W: 1.7, H: 1.85, keep: 'y-', mirror: true, base: 'minivan' },
    // 同じあたりの駐車場に並んだ黒い車 2 台
    pBlack1: { a: [36.746866, 137.035627], b: [36.746878, 137.035593], L: 4.5, W: 1.8, H: 1.55, keep: 'none', base: 'compact' },
    pBlack2: { a: [36.746813, 137.035547], b: [36.746796, 137.035591], L: 4.6, W: 1.8, H: 1.5, keep: 'none', base: 'sedan' },
    // 加越能バスの路線バス（緑。高岡駅の北に止まっているもの）と、本社（高岡市江尻）の車庫に止まっている白い観光バス
    pBus: { a: [36.742065, 137.017394], b: [36.742100, 137.017491], L: 9.0, W: 2.3, H: 3.0, keep: 'none', base: 'bus' },
    pCoach: { a: [36.7592004, 137.0281378], b: [36.7591366, 137.0282313], L: 10.5, W: 2.49, H: 3.1, keep: 'none', base: 'bus' },
    // 高岡駅の北西の駐車場に止まっている、箱型の白いトラック（左の側面を使う。右の側面はそれを左右に映したもの）
    pTruck: { a: [36.7420309, 137.012045], b: [36.7419885, 137.0121277], L: 8.6, W: 2.3, H: 3.6, keep: 'y+', mirror: true,
      base: 'truck' },
    // 加越能バスの車庫のまわりに止まっている軽自動車（白い背の高いものと、白いもの）
    pKei1: { a: [36.759568, 137.027013], b: [36.759598, 137.027041], L: 3.39, W: 1.47, H: 1.75, keep: 'none', base: 'kei' },
    pKei2: { a: [36.759397, 137.028126], b: [36.759366, 137.028103], L: 3.39, W: 1.47, H: 1.8, keep: 'none', base: 'kei' },
    // 高岡駅の北の青い車
    pBlue: { a: [36.74657, 137.017609], b: [36.74654, 137.017627], L: 4.1, W: 1.72, H: 1.5, keep: 'none', base: 'compact' },
  };
  // 走る車の種類 [形, 重み, 色（null なら決まった色から）]
  const WHITE = [0.93, 0.93, 0.92], CREAM = [0.9, 0.86, 0.75], one = [[1, 1, 1]];
  const cars = CARVE ? [['pMinivan', 16, null], ['pBlack1', 16, null], ['pBlack2', 16, null], ['pBlue', 14, null], ['pKei1', 14, null],
    ['pKei2', 14, null], ['keiTruck', 5, [[0.92, 0.92, 0.9]]], ['pTruck', 5, null], ['pBus', 2, null], ['pCoach', 1, null]]
    : [['mBox', 30, null], ['mHatch', 21, null], ['mVan', 16, null], ['mSuv', 13, null], ['mPrius', 11, null],
      ['mKeiTruck', 7, [WHITE, WHITE, WHITE, [0.72, 0.74, 0.76]]], ['mTruck', 4, [CREAM, WHITE, [0.3, 0.5, 0.75]]], ['mBus', 2, one], ['mCoach', 1, one]];
  // 切り出すのは使うものだけ
  const carved = CARVE ? carvedAll : { kiha40: carvedAll.kiha40 };
  return { train, carved, cars };
})();
// はじめに見る場所（URL に # の場所がなければ）: 高岡駅の北口のあたりを、南西に見下ろす
if (location.hash.length < 2) history.replaceState(null, '', '#36.744500,137.017000,150m,215.0h,62.0t');
