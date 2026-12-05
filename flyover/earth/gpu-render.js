// WebGPU 版のビューア（gpu.html）の描画。Cesium を使わずに、Apple の衛星画像を貼った地球儀の地面、新しい Flyover の
// 3D の建物とスプラット、空と大気を描く。操作と画面の部品は gpu-ui.js（ここが用意する GE を使う）。
// - 地面は Web メルカトルの四分木（衛星画像のタイルと 1 対 1）。高さはサーバーの地形のタイル（地理座標、65 x 65）から読む。
//   目的の細かさのタイルを直接読み、届くまでは手元の親か子で埋める（親はステンシルで、届いたタイルの描いていない画素だけ）
// - Flyover のタイルの選び方は今のビューア（earth.js の updateFlyover）と同じ。親の 4 分の 1 の切り出しはシェーダーで捨てる
// - 写真は明るさ（Y）と縦横半分の色（UV）の 2 枚で持つ（RGBA の 4 割ほど）
// - 深度は reversed-Z（奥ほど 0）で、遠くまで 1 回で描く。位置は CPU で倍精度で計算し、GPU にはカメラを原点にした値を渡す
// - カーソルの下の点: 地形だけなら CPU で（地形の高さで光線を楕円体に当てる）。建物も含めるときは、その 1 画素だけを
//   描き直して深度を読む（GPU を待たずに、届いたら使う）
'use strict';
const GE = {};
GE.ready = (async function () {
const { A, RAD, add, sub, mul, dot, cross, len, norm, clamp, ecef, geodetic, enu, hitEllipsoid, mat4mul, mat4inv, mercLat, sunAt } = GM;
const params = new URLSearchParams(location.search);
const fail = msg => { const e = document.getElementById('gpu-error'); if (e) { e.textContent = msg; e.hidden = false; } };
if (!navigator.gpu) { fail('このブラウザーでは WebGPU が使えません（Chrome か Edge で開いてください）'); return; }
const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
if (!adapter) { fail('WebGPU の GPU が見つかりません'); return; }
const timing = adapter.features.has('timestamp-query');
const floatFilter = adapter.features.has('float32-filterable');     // 大気の表（float32）を補間して読む
const stencil32 = adapter.features.has('depth32float-stencil8');
// 写真を GPU 用の圧縮形式（BC4 と BC5）にする（?bc=0 でしない）
const BC = adapter.features.has('texture-compression-bc') && params.get('bc') !== '0';
// 建物のタイルの 4 分の 1 の切り出しを、画素を捨てる（discard）代わりに三角形を切る面（clip distances）で行う（?clipd=0 で
// しない）。discard があると、GPU が奥の見えない画素を色を計算する前に省けなくなり、お台場の夕方で地面と建物のパスが
// 53 ms → 36 ms（MSAA 4 倍）になった
const CLIPD = adapter.features.has('clip-distances') && params.get('clipd') !== '0';
// 建物の深さだけを先に描いてから、深さが等しい所だけ色を描く（手前の建物に隠れる画素の重い計算を省く）。新宿を斜めに
// 見下ろして GPU の時間が 夜景 36.8 → 25.4 ms、夕方 21.9 → 17.5 ms、昼 18.5 → 16.7 ms。真上からは重なりが少なく、
// 13.6 → 14.6 ms と少し遅い。?zpre=0 で使わない（比べる用）
const ZPRE = params.get('zpre') !== '0';
const device = await adapter.requestDevice({ requiredFeatures: [...(timing ? ['timestamp-query'] : []),
  ...(floatFilter ? ['float32-filterable'] : []), ...(stencil32 ? ['depth32float-stencil8'] : []),
  ...(BC ? ['texture-compression-bc'] : []), ...(CLIPD ? ['clip-distances'] : [])] });
// 深度はステンシル付き（地面の代わりの親を、届いたタイルの描いていない画素にだけ描く）。depth32float-stencil8 なら
// 深度をバッファに写せる（カーソルの下の建物を探すのに使う）
const DEPTH = stencil32 ? 'depth32float-stencil8' : 'depth24plus-stencil8';
// GPU との接続が切れたら（GPU のリセットなど）、1 回だけ読み直す（続けて切れるなら読み直さない）
device.lost.then(e => {
  if (e.reason === 'destroyed') return;
  let last = 0;
  try { last = Number(sessionStorage.getItem('gpu-lost')) || 0; sessionStorage.setItem('gpu-lost', String(Date.now())); } catch (err) { /* */ }
  if (Date.now() - last > 60000) { fail('GPU との接続が切れたので、読み直します'); setTimeout(() => location.reload(), 1500); }
  else fail('GPU との接続が切れました（' + (e.message || e.reason) + '）。PC を再起動すると直ることがあります');
});

const cfg = await (await fetch('/api/config')).json();
const hosts = (cfg.tileHosts || []).filter(h => h !== location.hostname);
const hostBase = k => hosts.length ? `${location.protocol}//${hosts[k % hosts.length]}:${location.port}` : '';

// ジオイド高（海抜にするため。サーバーが 2 度ごとに丸めて渡す）
function geoid(latDeg, lonDeg) {
  const g = cfg.geoid, rows = g.rows;
  const fy = clamp((90 - latDeg) / g.step, 0, rows.length - 1.001);
  const lo = ((lonDeg + 180) % 360 + 360) % 360;
  const fx = clamp(lo / g.step, 0, rows[0].length - 1.001);
  const y0 = Math.floor(fy), x0 = Math.floor(fx), ty = fy - y0, tx = fx - x0;
  const r0 = rows[y0], r1 = rows[y0 + 1];
  return (r0[x0] * (1 - tx) + r0[x0 + 1] * tx) * (1 - ty) + (r1[x0] * (1 - tx) + r1[x0 + 1] * tx) * ty;
}

// ---------------------------------------------------------------- カメラ

// 画角は Cesium と同じく、縦横の長いほうが 60°
const fovy = aspect => aspect > 1 ? 2 * Math.atan(Math.tan(30 * RAD) / aspect) : 60 * RAD;
const cam = { pos: ecef(30 * RAD, 138 * RAD, 14e6), dir: [0, 0, -1], up: [0, 1, 0] };
function setView(lat, lon, h, heading, tilt) {
  cam.pos = ecef(lat * RAD, lon * RAD, h);
  const { east, north, up } = enu(cam.pos), hd = heading * RAD, pitch = (tilt - 90) * RAD;
  const fwd = add(mul(east, Math.sin(hd)), mul(north, Math.cos(hd)));
  cam.dir = norm(add(mul(fwd, Math.cos(pitch)), mul(up, Math.sin(pitch))));
  const right = add(mul(east, Math.cos(hd)), mul(north, -Math.sin(hd)));
  cam.up = norm(cross(right, cam.dir));
  dirty = true;
}
let dirty = true;
let selStale = true;     // 選んだあとにタイルが届いた（選び直すと描けるものが増える）
// URL の # の視点（#緯度,経度,高度m,方位h,傾きt。gpu-ui.js と同じ）を、ここでも先に入れておく。gpu-ui.js が動くのは
// 描くパイプラインができてからなので、それまでの間に読み始めるタイル（prefetch）を、その視点で選ぶため
{
  const m = location.hash.slice(1).split(',').map(parseFloat);
  if (m.length >= 3 && m.slice(0, 3).every(Number.isFinite)) setView(m[0], m[1], m[2], m[3] || 0, m[4] || 0);
}

// ---------------------------------------------------------------- 見た目の設定

// 色合い: apple（初めて開いたとき）は空だけで写真にかすみをかけない、google は空とかすみ（大気あり。今のビューアと同じ値）。
// 選んだものは今のビューアと同じくこのブラウザーに覚える（localStorage の look）。?look= でも選べる。
// apple 専用のページ（gpu-apple.html。<html data-look="apple">）では、?light= のない昼の apple だけを描く（色合いの切り替え、
// ?light=、夜景、季節の色を使わず、そのためのファイルも読み込まない）
const APPLE_ONLY = document.documentElement.dataset.look === 'apple';
let look = APPLE_ONLY ? 'apple' : (() => {
  let saved = null;
  try { saved = localStorage.getItem('look'); } catch (e) { /* */ }
  const name = params.get('look') || saved;
  return name === 'google' ? 'google' : 'apple';
})();
const num = (name, d) => (v => Number.isFinite(v) ? v : d)(Number(params.get(name) ?? NaN));
// ほかの見た目の設定（?light=・?atmo=・?hdr= など。gpu-settings.js）
const {
  ATMOSPHERE, AERIAL_EXPLICIT, ATMO, HAZE_LOBES, light, NIGHTLIKE, DUSK_K, lightNow, NIGHT, WATER, SHADOWS,
  SHADOW_N, WINDOWS_ON, NIGHT_T, TRAFFIC, HDR, HDR_NIGHT, BLOOM_EXPLICIT, BLOOM, BLOOM_STRENGTH, BLOOM_THRESHOLD,
  GODRAYS, atmoSun, MIX_TOP
} = gpuLookSettings({ params, cfg, num, look, appleOnly: APPLE_ONLY });
const SEASONS = { sakura: 0, momiji: 1, check: 2 };
const season = cfg.r3d && !APPLE_ONLY ? SEASONS[params.get('season')] : undefined;
// 季節の色の印が付くまでの時間（調べる用。GE.stats の season）: タイルの数、合計と最長 [ms]
const seasonStat = { tiles: 0, ms: 0, max: 0 };
// 印は別のスレッド（gpu-season-worker.js）で付ける（1 タイルで 75 ms ほどかかり、メインスレッドでは画面が止まった）。
// glb のバイト列と HEVC の面は、写さずに渡して返してもらう。?seasonw=0 でメインスレッドで付ける
let seasonWorker = season !== undefined && params.get('seasonw') !== '0' ? new Worker('gpu-season-worker.js') : null;
const seasonJobs = new Map();
let seasonId = 0;
// スレッドが落ちたら、待っているものを全部失敗にして（glb は渡してしまったので戻らない。タイルの読み込みの失敗になる）、作り直す
const seasonInit = w => {
  w.onmessage = ({ data }) => { const job = seasonJobs.get(data.id); seasonJobs.delete(data.id); if (job) job.resolve(data); };
  w.onerror = e => {
    for (const job of seasonJobs.values()) job.reject(new Error('gpu-season-worker.js: ' + (e.message || 'エラー')));
    seasonJobs.clear();
    w.terminate();
    seasonWorker = seasonInit(new Worker('gpu-season-worker.js'));
  };
  return w;
};
if (seasonWorker) seasonInit(seasonWorker);
const seasonMark = (buf, planes, fine) => new Promise((resolve, reject) => {
  const id = ++seasonId;
  seasonJobs.set(id, { resolve, reject });
  seasonWorker.postMessage({ id, buf, planes, fine },
    [buf.buffer, ...(planes || []).flatMap(p => p && p.y ? [p.y.buffer, p.uv.buffer] : [])]);
});
const SAMPLES = Number(params.get('msaa')) === 1 ? 1 : 4;
// 読む順（Flyover と地面のタイル）。?loadorder=center で前の順（画面の中央に近いものから）。ふだんはカメラに近いものから
const LOAD_CENTER = params.get('loadorder') === 'center';

// ---------------------------------------------------------------- シェーダー

const f4 = x => x.toFixed(5);
const v3w = a => `vec3f(${a.map(f4).join(', ')})`;
// かすみの表（aerialAt を頂点ごとに計算すると、頂点が数百万あって重い。GPU で 17 ms ほど）。画面の向き 32 x 32 と、
// カメラからの距離 32 段（fr.sun.w までを、距離の平方根で等分）の点のかすみを、毎コマ計算シェーダーで 1 回だけ
// 求めておき（3 万点）、頂点はそれを引く。かすみは向きと距離でなめらかに変わるので、補間で足りる
const LUT = 32;
// 夜の街明かりで照らされたかすみ（光のドーム）。地面は遠いほど（かすみの透過 t が小さいほど）暖かい色に明るく、空は地平線の近くが明るい
const NIGHT_HAZE_RGB = [0.022, 0.024, 0.04];
// 夜の明かり全体の強さ（GTA6 のプレイ映像の夜景は、いちばん明るい所でも画面の 0.6〜0.65 ほどで白く飛ばない。前は 2 で、
// 明かりが白く張り付いていた）
const NIGHT_GAIN = num('nightGain', 0.85).toFixed(3);
// 夜景のシェーダーの部品（gpu-night.js）: 夜空、塔の上のほう、暗い所の紺色、塔のライトアップ、明かり。読み込んでいない
// とき（apple 専用のページ）は、何もしない関数だけ
const { sky: NIGHT_SKY_WGSL, tower: TOWER_WGSL, grade: NIGHT_GRADE_WGSL, landmark: LANDMARK_WGSL, add: NIGHT_WGSL } =
  typeof gpuNightWGSL === 'function'
    ? gpuNightWGSL({ night: NIGHT, hdrNight: HDR_NIGHT, duskK: DUSK_K, gain: NIGHT_GAIN, windowsOn: WINDOWS_ON, hours: NIGHT_T })
    : { sky: '', tower: 'fn towerGlow(rel: vec3f) -> vec3f { return vec3f(0.0); }', grade: '', landmark: '',
        add: 'fn nightAdd(c: vec3f, photo: vec3f, gloss: f32, n: vec3f, rel: vec3f, hg: f32, road: vec4f, area: vec4f, local: vec3f, hasRoad: bool) -> vec3f { return c; }' };
// 昼の google と ?light= のために足した描き方（gpu-day-look.js）を読み込んでいるか（apple 専用のページでは読み込まない）
const DAY_LOOK = typeof dayAerial === 'function';
// 空の雲（gpu-clouds.js。takram の three-geospatial の雲を移したもの）。?clouds=0.4 などで雲の量（0〜1、既定 0.3）、
// ?clouds=0 で雲の仕組みごとなし。apple 専用のページでは雲を出さない（gpu-clouds.js も読み込まない）
const CLOUDS = APPLE_ONLY ? 0 : Math.min(Math.max(num('clouds', 0.3), 0), 1);
// 雲を出すか（画面のボタンと C キーで切り替える。選んだものはブラウザーに取っておく）
let cloudsOn = (() => { try { return localStorage.getItem('clouds') !== '0'; } catch (e) { return true; } })();
// 雲なしのときは、雲の影もかすみも雲のないもの
const NO_CLOUD_WGSL = 'fn cloudShadow(rel: vec3f) -> f32 { return 1.0; }\nfn cloudAerial(rel: vec3f) -> Aer { return aerialAt(rel); }\n';
const CLOUD = CLOUDS > 0 ? gpuCloudWGSL(CLOUDS, HDR, !light) : { fns: NO_CLOUD_WGSL, sky: '' };
const ATMO_BASE_WGSL = (() => {
  let s = (NIGHT_GRADE_WGSL + TOWER_WGSL + gpuAtmoWGSL(ATMO.haze, HAZE_LOBES) + gpuLookWGSL(ATMO.aces) + CLOUD.fns)
    .replace('var L = rr.l;', 'var L = rr.l;' + NIGHT_SKY_WGSL)
    .replace('  return Aer(t, S * fr.balance.w);', NIGHT ? `  return Aer(t, S * ${f4(1 + (0.2 - 1) * DUSK_K)} * fr.balance.w);` : '  return Aer(t, S * fr.balance.w);')
    .replace('  let bal = select(vec3f(1.0), fr.balance.rgb, fr.cam0.w > 1.5);', CLOUD.sky
      // 塔の上のほう（雲より手前なので、雲を重ねたあとに）
      + (NIGHT ? (HDR_NIGHT ? `\n  L += toHdr(towerGlow(v * 1.0e6) * ${NIGHT_GAIN}) / fr.balance.w;` : `\n  L += untone(min(towerGlow(v * 1.0e6) * ${NIGHT_GAIN}, vec3f(0.9))) / fr.balance.w;`) : '')
      + '\n  let bal = select(vec3f(1.0), fr.balance.rgb, fr.cam0.w > 1.5);');
  if (HDR) {
    s = s
      .replace('struct Aer {', (HDR_NIGHT
        ? 'fn toHdr(l: vec3f) -> vec3f {\n  let lo = untone(min(l, vec3f(0.65)));\n  let hi = max(l - 0.65, vec3f(0.0)) * 2.4;\n  return lo + hi;\n}\n'
        : DAY_ATMO_HDR_WGSL)
        + (NIGHT ? '' : DAY_ATMO_SRGB_WGSL)
        + 'struct Aer {')
      .replace('  if (fr.cam0.w < 1.5) { return c; }\n  return pow(tone(untone(pow(c, vec3f(2.2))) * t + s), vec3f(1.0 / 2.2));',
        `  let h = ${HDR_NIGHT ? 'toHdr(' : 'untone('}pow(max(c, vec3f(0.0)), vec3f(2.2)));\n  if (fr.cam0.w < 1.5) { return h; }\n  return max(h * t + s, vec3f(0.0));`)
      .replace('  if (fr.cam0.w < 1.5) { return pow(l, vec3f(1.0 / 2.2)); }\n  return pow(tone(untone(l) * t + s), vec3f(1.0 / 2.2));',
        `  let h = ${HDR_NIGHT ? 'toHdr(' : 'untone('}max(l, vec3f(0.0)));\n  if (fr.cam0.w < 1.5) { return h; }\n  return max(h * t + s, vec3f(0.0));`)
      .replace('  if (fr.cam0.w < 0.5) { return vec4f(0.043, 0.102, 0.18, 1.0); }',
        '  if (fr.cam0.w < 0.5) { return vec4f(untone(pow(vec3f(0.043, 0.102, 0.18), vec3f(2.2))), 1.0); }')
      .replace('  return vec4f(pow(tone(L * bal * fr.balance.w), vec3f(1.0 / 2.2)), 1.0);',
        '  return vec4f(max(L * bal * fr.balance.w, vec3f(0.0)), 1.0);');
  } else if (NIGHT) {
    // 夜は、暗い所だけを紺色寄りに（色の仕上げ。明るさの曲線をかけたあとの値で、暗いほど強く。明かりの色は変えない）
    s = s
      .replace('  return pow(tone(untone(l) * t + s), vec3f(1.0 / 2.2));',
        '  return nightGrade(pow(tone(untone(l) * t + s), vec3f(1.0 / 2.2)));')
      .replace('  return pow(tone(untone(pow(c, vec3f(2.2))) * t + s), vec3f(1.0 / 2.2));',
        '  return nightGrade(pow(tone(untone(pow(c, vec3f(2.2))) * t + s), vec3f(1.0 / 2.2)));')
      .replace('  return vec4f(pow(tone(L * bal * fr.balance.w), vec3f(1.0 / 2.2)), 1.0);',
        '  return vec4f(nightGrade(pow(tone(L * bal * fr.balance.w), vec3f(1.0 / 2.2))), 1.0);');
  }
  return s;
})()
  + `const NIGHT_HAZE = ${v3w(NIGHT ? NIGHT_HAZE_RGB : [0, 0, 0])};
// 街明かりで照らされたかすみの光: カメラのまわりの夜の明るさ（fr.sunP.y。0 が海や山、1 が大きな街の真ん中。cityGlow）で
// 0.3〜1.7 倍（街の真ん中ほど地平線とかすみが暖かく明るく、海や山の方は暗い）
fn nightHaze() -> vec3f { return mix(NIGHT_HAZE, vec3f(0.036, 0.024, 0.018), 0.55 * fr.sunP.y) * (0.3 + 1.4 * fr.sunP.y); }
// 雲の影をかける。cs は雲の影（cloudShadow。1 が日なた）。写真の色 c（sRGB）の日なた（lit）の所だけ暗くする。
// google では青い空の光が残る影（gpu-day-look.js の cloudShadeDay）
fn cloudShade(c: vec3f, lit: f32, cs: f32) -> vec3f {
  // 色合いが apple の間は前のまま（線形で 3 割ほどまで、色は変えずに暗くする）
${DAY_LOOK ? `  if (fr.cam0.w < 1.5) { return c * mix(1.0, 0.55, (1.0 - cs) * clamp(lit, 0.0, 1.0)); }
  return cloudShadeDay(c, lit, cs);` : '  return c * mix(1.0, 0.55, (1.0 - cs) * clamp(lit, 0.0, 1.0));'}
}
` + (DAY_LOOK ? DAY_CLOUD_SHADE_WGSL : '');
const ATMO_WGSL = ATMO_BASE_WGSL + /* wgsl */`
@group(1) @binding(4) var aerT: texture_3d<f32>;
@group(1) @binding(5) var aerS: texture_3d<f32>;
// clip: 画面の座標（同次）、rel: カメラからの位置 [m]。表がないとき（fr.sun.w が 0。カメラが高い所）は頂点ごとに計算する
fn aerialLut(clip: vec4f, rel: vec3f) -> Aer {
  if (fr.sun.w <= 0.0) { return aerialAt(rel); }
  let dist = length(rel);
  let ndc = clip.xy / max(clip.w, 1e-6);
  let v = vec3f(ndc * 0.5 + 0.5, sqrt(clamp(dist / fr.sun.w, 0.0, 1.0)));
  let c = (0.5 + v * ${LUT - 1}.0) / ${LUT}.0;
  return Aer(textureSampleLevel(aerT, atmoSamp, c, 0.0).rgb, textureSampleLevel(aerS, atmoSamp, c, 0.0).rgb);
}`;
const AERIAL_CS = /* wgsl */`${ATMO_BASE_WGSL}
@group(0) @binding(0) var outT: texture_storage_3d<rgba16float, write>;
@group(0) @binding(1) var outS: texture_storage_3d<rgba16float, write>;
@compute @workgroup_size(4, 4, 4) fn aerialMain(@builtin(global_invocation_id) id: vec3u) {
  if (any(id >= vec3u(${LUT}u))) { return; }
  let v = vec3f(id) / ${LUT - 1}.0;
  let q = fr.invVP * vec4f(v.xy * 2.0 - 1.0, 1.0, 1.0);
  let dir = normalize(q.xyz / q.w);
  let rel = dir * max(fr.sun.w * v.z * v.z, 1.0);   // 距離 0 では向きが決まらないので 1 m に
  // 光芒と霧（gpu-clouds.js の cloudAerial）もこの表で（地面の画素ごとに求めると重い）
  let a = cloudAerial(rel);
  textureStore(outT, id, vec4f(a.t, 1.0));
  textureStore(outS, id, vec4f(a.s, 1.0));
}`;
const GLOBE_WGSL = /* wgsl */`${ATMO_WGSL}
struct U { mvp: mat4x4f, rc: vec4f, rect: vec4f };   // rc: タイルの中心（カメラを原点に）、rect: 描く範囲（写真の座標）
@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var tex: texture_2d<f32>;      // 明るさ（Y）
@group(0) @binding(3) var uvTex: texture_2d<f32>;    // 縦横半分の色（r が Cb、g が Cr）
@group(0) @binding(4) var lightTex: texture_2d<f32>; // 夜景: 夜の明るさ（NASA の Black Marble。osm.py の night_tile）。ほかは黒
struct V { @builtin(position) pos: vec4f, @location(0) uv: vec2f, @location(1) at: vec3f, @location(2) as_: vec3f, @location(3) rel: vec3f };
@vertex fn vs(@location(0) p: vec3f, @location(1) uv: vec2f) -> V {
  var o: V;
  let clip = u.mvp * vec4f(p, 1.0);
  o.pos = fr.pickM * clip;
  o.uv = uv;
  o.rel = u.rc.xyz + p;
  let a = aerialLut(clip, u.rc.xyz + p);
  o.at = a.t; o.as_ = a.s;
  return o;
}
fn yuv(y: f32, c0: vec2f) -> vec3f {
  let c = c0 - 128.0 / 255.0;      // BT.601 のフルレンジ: 色の真ん中は 128
  return clamp(vec3f(y + 1.402 * c.y, y - 0.344136 * c.x - 0.714136 * c.y, y + 1.772 * c.x), vec3f(0.0), vec3f(1.0));
}
@fragment fn fs(i: V) -> @location(0) vec4f {
  let y = textureSample(tex, samp, i.uv).r;
  let c = textureSample(uvTex, samp, i.uv).rg;
  let bm = textureSample(lightTex, samp, i.uv).r;
  let fq = fwidth(i.uv * 2048.0);
  if (any(i.uv < u.rect.xy) || any(i.uv > u.rect.zw)) { discard; }
  // ?light= のとき、地面（水平な面）にも同じ光をかける。写真の影は取り除かない（日なたとみなす）
  var rgb = yuv(y, c);
  if (fr.lsky.w > 0.5) { rgb = pow(pow(rgb, vec3f(2.2)) * (fr.lsky.xyz + fr.lsun.xyz * fr.lsun.w), vec3f(1.0 / 2.2)); }
  ${NIGHT ? `// 夜景: Flyover のない遠くの地面にも街明かり。夜の明るさの 2 乗に比べた光の点（タイルの 2048 分の 1 の区画に 1 つまで）と、
  // 区画が 1 画素より小さいときはその平均のにじみ
  // 紺色寄りの暗さに（nightAdd と同じ。夕暮れは明かりのつき具合 DUSK_K で弱める）
  // 水面の見当（Flyover のない海のタイルでは、水面の画像がない）: 暗く、青みがあり、緑（草木）でなく、夜の明るさが低い所。
  // アルファに 1 - 水面を入れて、水面の映り込み（gpu-reflect.js）を乗せる（前は Flyover が空の海のタイルが、映り込みの
  // ない真っ黒な四角になった）
  let lum = dot(rgb, vec3f(0.2126, 0.7152, 0.0722));
  // 平らで（面が上を向き）、低い所（楕円体高 60〜120 m 未満）だけ。遠くの山も暗く青みがあるので水面とみなされ、映り込みの
  // 乱数で空が映ったり映らなかったりして点滅した
  let wpos = fr.camPos.xyz + i.rel;
  let wr = length(wpos);
  let sl = wpos.z / wr;
  let hEll = wr - 6378137.0 * (1.0 - 0.00335281 * sl * sl);
  let gn = normalize(cross(dpdx(i.rel), dpdy(i.rel)));
  let gflat = smoothstep(0.97, 0.995, abs(dot(gn, wpos / wr)));
  let gw = smoothstep(-0.02, 0.03, rgb.b - rgb.r) * (1.0 - smoothstep(0.25, 0.4, lum))
         * (1.0 - smoothstep(0.03, 0.08, rgb.g - rgb.b)) * (1.0 - smoothstep(0.3, 0.6, bm))
         * gflat * (1.0 - smoothstep(60.0, 120.0, hEll));
  let lin = pow(rgb, vec3f(2.2)) * mix(vec3f(1.0), 0.3 * vec3f(0.5, 0.62, 0.95), ${f4(DUSK_K)}) * (1.0 - 0.7 * gw);
  let cell = floor(i.uv * 2048.0);
  let r = fract(sin(dot(cell, vec2f(12.9898, 78.233))) * 43758.5453);
  let dens = bm * bm;
  let pt = select(0.0, 1.0, r < dens * 0.6) * (1.0 - smoothstep(0.3, 0.5, length(fract(i.uv * 2048.0) - 0.5)));
  let fine = 1.0 - smoothstep(0.5, 1.5, max(fq.x, fq.y));
  // 近くは Flyover の街明かりがあり、届く前の地面が光の面に見えるので、カメラから 3〜8 km より遠い所だけ
  let glow = vec3f(1.0, 0.78, 0.5) * mix(dens * 0.008, pt * 0.09, fine) * 2.0 * smoothstep(3000.0, 8000.0, length(i.rel));
  return vec4f(atmoApplyLin(lin + (glow + towerGlow(i.rel) * ${NIGHT_GAIN}) * ${f4(DUSK_K)}, i.at, i.as_ + nightHaze() * (1.0 - i.at)), 1.0 - gw);` : ''}
  return vec4f(atmoApply(cloudShade(rgb, 1.0, cloudShadow(i.rel)), i.at, i.as_), 1.0);
}`;
// 水面の波を動かすか（波の作り方と水面の描き方は gpu-water.js）。
// ?light= の光で色合いが google のときは波が動く（fr.ngrid.w が時刻。描き続けるので重い）。?light= のない昼は止めておく（水面が画面に
// なくても描き直し続け、その間は MSAA を使わないので、止まった画面の建物の縁がぎざぎざになった）。?waveAnim=1 で昼や apple でも動かし、?waveAnim=0 で
// 止める。
const WAVE_WIND = num('wind', 3), WAVE_ANIM_PARAM = params.get('waveAnim');
const waveAnim = () => WATER && (WAVE_ANIM_PARAM === '1' || (WAVE_ANIM_PARAM !== '0' && look === 'google' && !!light));
// 水面のシェーダーの部品（gpu-water.js の waterWaves、waterLin）
const WATER_WGSL = gpuWaterWGSL({ light, hdr: HDR, wind: WAVE_WIND, num });
// ?light= の光の描き直し（gpu-light.js）。?light= のないときは写真の色のまま
const LIGHT_WGSL = light ? gpuLightWGSL({ light, night: NIGHT }) : 'fn lightRgb(c: vec3f, lit: f32, n: vec3f) -> vec3f { return c; }';
// 季節の色（今のビューアの seasonTint を WGSL に）。色は線形の値で受け取って返す。pw は地球の座標での位置
const SEASON_WGSL = season === undefined ? 'fn seasonLin(lin: vec3f, color: vec4f, pw: vec3f) -> vec3f { return lin; }' : /* wgsl */`
fn fmodf(x: vec3f, y: f32) -> vec3f { return x - y * floor(x / y); }
fn seasonHash(p0: vec3f) -> f32 {
  let p = fmodf(p0, 1024.0);
  return fract(sin(dot(p, vec3f(12.9898, 78.233, 37.719))) * 43758.5453);
}
fn seasonNoise(p: vec3f) -> f32 {
  let i = floor(p);
  var f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(seasonHash(i), seasonHash(i + vec3f(1.0, 0.0, 0.0)), f.x),
                 mix(seasonHash(i + vec3f(0.0, 1.0, 0.0)), seasonHash(i + vec3f(1.0, 1.0, 0.0)), f.x), f.y),
             mix(mix(seasonHash(i + vec3f(0.0, 0.0, 1.0)), seasonHash(i + vec3f(1.0, 0.0, 1.0)), f.x),
                 mix(seasonHash(i + vec3f(0.0, 1.0, 1.0)), seasonHash(i + vec3f(1.0, 1.0, 1.0)), f.x), f.y), f.z);
}
fn seasonBit(v: f32) -> bool { return (u32(floor(v * 65535.0 + 0.5)) & 1u) == 1u; }
fn seasonLin(lin: vec3f, color: vec4f, pw: vec3f) -> vec3f {
  let c = linearToSrgb(color.rgb);
  let leafy = seasonBit(color.r);
  let many = seasonBit(color.g);
  let keep = seasonBit(color.b);
  ${season === 2 ? 'if (keep) { return vec3f(0.0, 1.0, 0.2); } if (!leafy) { return vec3f(0.0, 0.8, 1.0); } if (many) { return vec3f(1.0, 0.0, 1.0); } return vec3f(1.0, 0.9, 0.0);' : ''}
  if (keep || !leafy) { return lin; }
  let mx = max(c.r, max(c.g, c.b));
  let d = mx - min(c.r, min(c.g, c.b));
  if (d < 0.012) { return lin; }
  var h: f32;
  if (mx == c.g) { h = 60.0 * ((c.b - c.r) / d + 2.0); }
  else if (mx == c.r) { let q = (c.g - c.b) / d; h = 60.0 * (q - 6.0 * floor(q / 6.0)); }
  else { h = 60.0 * ((c.r - c.g) / d + 4.0); }
  var w: f32;
  if (many) { w = smoothstep(38.0, 50.0, h) * (1.0 - smoothstep(190.0, 205.0, h)) * smoothstep(0.03, 0.08, d / mx); }
  else { w = smoothstep(48.0, 62.0, h) * (1.0 - smoothstep(145.0, 160.0, h)) * smoothstep(0.10, 0.18, d / mx); }
  w *= smoothstep(0.012, 0.025, d);
  if (w <= 0.0) { return lin; }
  let L = dot(c, vec3f(0.299, 0.587, 0.114));
  let t = clamp((0.7 * seasonNoise(pw / 14.0) + 0.3 * seasonNoise(pw / 5.0) - 0.5) * 2.4 + 0.5, 0.0, 1.0);
  let f = clamp((seasonNoise(pw / 2.5) - 0.5) * 2.0 + 0.5, 0.0, 1.0);
  var col: vec3f;
  ${season === 0 ? `let pink = mix(vec3f(0.96, 0.66, 0.76), vec3f(1.0, 0.90, 0.93), clamp(0.6 * t + 0.4 * f, 0.0, 1.0));
  col = pink * clamp(L * 2.8, 0.0, 1.15);` : `let red = vec3f(0.78, 0.13, 0.07);
  let orange = vec3f(0.92, 0.42, 0.08);
  let yellow = vec3f(0.93, 0.74, 0.16);
  let k = clamp(t + 0.25 * (f - 0.5), 0.0, 1.0);
  if (k < 0.5) { col = mix(red, orange, k * 2.0); } else { col = mix(orange, yellow, k * 2.0 - 1.0); }
  col *= mix(1.05, 1.7, k) * L / dot(col, vec3f(0.299, 0.587, 0.114));`}
  return srgbToLinear(mix(c, clamp(col, vec3f(0.0), vec3f(1.0)), w));
}`;
const FLY_WGSL = /* wgsl */`${ATMO_WGSL}
// p: (1 刻みの長さ, 4 分の 1 の切り出し, タイルの幅 [m], 道路の画像があれば 1)。east, north: タイルの中心の東と北。off: 中心から見たタイルの地面の
// 中心（切り出し用）。rc: 中心（カメラを原点に）と、w にタイルの中心のジオイド高 [m]（水面の海抜用。WATER のときだけ）。sun0: 撮ったときの太陽（東・北・上、w が 1 なら分かっている）
struct U { mvp: mat4x4f, p: vec4f, east: vec4f, north: vec4f, off: vec4f, rc: vec4f, sun0: vec4f, gnd: array<vec4f, 4> };
@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var tex: texture_2d<f32>;      // RGBA の写真か、HEVC の写真の明るさ（Y）
@group(0) @binding(3) var uvTex: texture_2d<f32>;    // HEVC の写真の縦横半分の色（r が Cb、g が Cr）
@group(0) @binding(4) var shadeTex: texture_2d<f32>; // 撮ったときの日の当たり方（?light= のときだけ。ほかは白）。夜は緑がガラスの地図
@group(0) @binding(5) var roadTex: texture_2d<f32>;  // 夜景: タイルの範囲を上から見た道路（赤: 道路、緑: 高架、青: 投光器の範囲、アルファ: 夜の明るさ。osm.py）
@group(0) @binding(6) var areaTex: texture_2d<f32>;
@group(0) @binding(9) var dirTex: texture_2d<f32>;   // 夜景: 道路の向き（osm.py の direction。赤と緑が 2 倍の角度、青が横切る位置）
@group(0) @binding(7) var waveTex: texture_3d<f32>;   // 水面の波の傾き（WATER のとき。makeWaveData）
@group(0) @binding(8) var waveSamp: sampler;          // くり返して引く（時間の向きも）  // 夜景: 範囲（赤: 水面、緑: 商業地、青: 線路と駅、アルファ: 競技場。osm.py の areas）
@group(1) @binding(7) var sunShadowTex: texture_depth_2d;      // 建物の影の地図（SHADOWS のとき。ほかは 1 画素）
@group(1) @binding(8) var sunShadowSamp: sampler_comparison;
// 今の画素の日なたの割合（建物の影で 0）。lightLin の太陽の光に掛ける。描く関数の初めに sunShadow で決める
var<private> sunVis: f32 = 1.0;
// lightLin の localShade 用: 写真の uv と、写真の形（0: 使わない（木・水面）、1: RGB、2: HEVC の明るさ）。描く関数の初めに決める
var<private> shUV: vec2f = vec2f(0.0);
var<private> shMode: u32 = 0u;
// 水面の割合（waterLin や nightAdd が決め、画素のアルファに 1 - これを入れる。gpu-reflect.js が映り込みを足す）
var<private> waterMask: f32 = 0.0;
// 建物の影: 太陽から見た正射影の深さの地図（fr.sunVP）と比べる。自分の影の縞（特に低い夕日で斜めに当たる地面）を防ぐ補正は 3 つ:
// 1. 面の向きにずらす: 1 画素 x (0.5 + 1.5 x 光と面のなす角の正弦)。光が斜めに当たる面ほど大きく
// 2. 受ける面の傾き: 半画素ずつずらした 4 点（線形の比較で 2 x 2 ずつ）を比べるとき、受ける面をその点まで延ばした深さと比べる
//    （面の傾きは 5 まで）。平らな面に一定の余裕を足すだけだと、傾いた面の周りの点が面の奥に入って縞になる
// 3. 深さの刻みの余裕: 1 画素 x (0.5 + 0.5 x 傾き)
// 地図の外へ近づくほど影を消す（Ray（kuwacom）の影の調べで知った補正の組み立て。式はここで導いた）
fn sunShadow(rel: vec3f, n: vec3f) -> f32 {
  let texel = fr.sunP.x;
  let ns = max(dot(n, fr.sun.xyz), 0.02);
  let sinT = sqrt(max(1.0 - ns * ns, 0.0));
  let tanT = min(sinT / ns, 5.0);
  let c = fr.sunVP * vec4f(rel + n * (texel * (0.5 + 1.5 * sinT)), 1.0);
  // 行列の行: a = 地図の横の向き / 半分の幅、b = 縦の向き / 半分の幅、k = -太陽の向き / 深さの範囲
  let m = fr.sunVP;
  let a = vec3f(m[0][0], m[1][0], m[2][0]);
  let b = vec3f(m[0][1], m[1][1], m[2][1]);
  let k = length(vec3f(m[0][2], m[1][2], m[2][2]));
  // 地図の座標（-1〜1）で 1 動いたときの、受ける面の深さの変化（面の上で動くと太陽の向きに -(n・横) 幅 / (n・s) だけずれる）
  let lim = 5.0 * k / length(a);
  let grad = clamp(vec2f(dot(n, a) / dot(a, a), dot(n, b) / dot(b, b)) * k / ns, vec2f(-lim), vec2f(lim));
  let z0 = c.z - texel * (0.5 + 0.5 * tanT) * k;
  let edge = max(abs(c.x), abs(c.y));
  let uv = vec2f(c.x * 0.5 + 0.5, 0.5 - c.y * 0.5);
  let d = 0.5 / ${SHADOW_N}.0;
  var v = 0.0;
  for (var t = 0; t < 4; t++) {
    let o = vec2f(select(-d, d, (t & 1) != 0), select(-d, d, (t & 2) != 0));
    // uv の v は地図の縦の座標と逆向き
    let z = clamp(z0 + dot(grad, vec2f(2.0 * o.x, -2.0 * o.y)), 0.0, 1.0);
    v += textureSampleCompareLevel(sunShadowTex, sunShadowSamp, uv + o, z);
  }
  return mix(v * 0.25, 1.0, smoothstep(0.85, 1.0, edge));
}
struct V { @invariant @builtin(position) pos: vec4f, @location(0) uv: vec2f, @location(1) local: vec3f, @location(2) color: vec4f,
           @location(3) at: vec3f, @location(4) as_: vec3f, @location(5) rel: vec3f, @location(6) world: vec3f };
// clip distances のときの頂点の出力（clip_distances は頂点の出力にしか使えないので、画素の入力の V とは分ける）
${CLIPD ? `struct VO { @invariant @builtin(position) pos: vec4f, @location(0) uv: vec2f, @location(1) local: vec3f, @location(2) color: vec4f,
            @location(3) at: vec3f, @location(4) as_: vec3f, @location(5) rel: vec3f, @location(6) world: vec3f,
            @builtin(clip_distances) clip: array<f32, 2> };` : ''}
fn srgbToLinear(c: vec3f) -> vec3f { return select(pow((c + 0.055) / 1.055, vec3f(2.4)), c / 12.92, c <= vec3f(0.04045)); }
fn linearToSrgb(c: vec3f) -> vec3f { return select(1.055 * pow(c, vec3f(1.0 / 2.4)) - 0.055, c * 12.92, c <= vec3f(0.0031308)); }
${LIGHT_WGSL}
${WATER ? WATER_WGSL : (NIGHT ? WATER_WGSL.slice(0, WATER_WGSL.indexOf('fn waterLin(')) : '') + 'fn waterLin(land: vec3f, photo: vec3f, area: vec4f, road: vec4f, n: vec3f, rel: vec3f, local: vec3f, fp: f32, shadow: f32) -> vec3f { return land; }'}
${NIGHT_WGSL}
${SEASON_WGSL}
// タイルの地面からの高さ [m]。u.off はタイルの中心の真下の楕円体高 0 m の点。地面の高さ（そこから）は、タイルを 4 x 4 に
// 分けた区画ごとの値（u.gnd。行が北から南、列が西から東。lowGround）を、区画の真ん中の間で線形に補う（坂の街で、
// 高い所の道路や 1 階が地面より高いとみなされ、街灯や店の明かりが消えないよう）
fn groundHeight(local: vec3f) -> f32 {
  let d = local - u.off.xyz;
  let g = clamp(vec2f(0.5 + dot(d, u.east.xyz) / u.p.z, 0.5 - dot(d, u.north.xyz) / u.p.z) * 4.0 - 0.5, vec2f(0.0), vec2f(3.0));
  let i = min(vec2u(floor(g)), vec2u(2u));
  let f = g - vec2f(i);
  let r0 = mix(u.gnd[i.y][i.x], u.gnd[i.y][i.x + 1u], f.x);
  let r1 = mix(u.gnd[i.y + 1u][i.x], u.gnd[i.y + 1u][i.x + 1u], f.x);
  return dot(d, cross(u.east.xyz, u.north.xyz)) - mix(r0, r1, f.y);
}
// 夜景の道路の画像を、上から見た位置で引く（タイルは u.p.z [m] 四方で、北が上）。条件分岐の外で呼ぶ
fn tileUV(local: vec3f) -> vec2f {
  let d = local - u.off.xyz;
  return clamp(vec2f(0.5 + dot(d, u.east.xyz) / u.p.z, 0.5 - dot(d, u.north.xyz) / u.p.z), vec2f(0.0), vec2f(1.0));
}
fn roadAt(local: vec3f) -> vec4f { return textureSample(roadTex, samp, tileUV(local)); }
// 範囲の画像のアルファは 255 から競技場を引いたものなので、ここで戻す
fn areaAt(local: vec3f) -> vec4f { let a = textureSample(areaTex, samp, tileUV(local)); return vec4f(a.rgb, 1.0 - a.a); }
// 画像を m [m] ほどにぼかして引く（ミップマップの段を選ぶ。画像は 256 px でタイルの幅 u.p.z [m]）。どこで呼んでもよい
fn blurLod(m: f32) -> f32 { return max(log2(m * 256.0 / u.p.z), 0.0); }
fn roadLod(local: vec3f, m: f32) -> vec4f { return textureSampleLevel(roadTex, samp, tileUV(local), blurLod(m)); }
fn areaLod(local: vec3f, m: f32) -> vec4f { let a = textureSampleLevel(areaTex, samp, tileUV(local), blurLod(m)); return vec4f(a.rgb, 1.0 - a.a); }
// 道路の画像の傾き（東・北。道路の真ん中に向かう）。車の流れる向きに使う
fn roadGrad(local: vec3f) -> vec2f {
  let uv = tileUV(local);
  let lod = blurLod(8.0);
  let d = 6.0 / u.p.z;
  let gx = textureSampleLevel(roadTex, samp, uv + vec2f(d, 0.0), lod).x - textureSampleLevel(roadTex, samp, uv - vec2f(d, 0.0), lod).x;
  let gy = textureSampleLevel(roadTex, samp, uv - vec2f(0.0, d), lod).x - textureSampleLevel(roadTex, samp, uv + vec2f(0.0, d), lod).x;
  return vec2f(gx, gy);
}
// 4 分の 1 の切り出し（mask のビット 0〜3 = 北西・北東・南西・南東。0 は全部を出す）
fn clipped(local: vec3f) -> bool {
  let m = u32(u.p.y);
  if (m == 0u) { return false; }
  let d = local - u.off.xyz;
  let q = select(0u, 1u, dot(d, u.east.xyz) >= 0.0) + select(0u, 2u, dot(d, u.north.xyz) < 0.0);
  return ((m >> q) & 1u) == 0u;
}
// 4 分の 1 の part（clipped と同じ番号。4 なら切らない）の内側で 0 以上になる 2 つの距離（東と北の向きの、タイルの地面の
// 中心からの距離に符号を付けたもの）。三角形はこの面で切られるので、画素を捨てずに済む
fn quadClip(l: vec3f, part: u32) -> array<f32, 2> {
  if (part >= 4u) { return array<f32, 2>(1.0, 1.0); }
  let d = l - u.off.xyz;
  return array<f32, 2>(select(-1.0, 1.0, (part & 1u) != 0u) * dot(d, u.east.xyz), select(1.0, -1.0, (part & 2u) != 0u) * dot(d, u.north.xyz));
}
fn vsCommon(q: vec4i, uv: vec2f, color: vec4f) -> V {
  var o: V;
  let l = vec3f(q.xyz) * u.p.x;
  let clip = u.mvp * vec4f(l, 1.0);
  o.pos = fr.pickM * clip;
  o.uv = uv; o.local = l; o.color = color;
  o.rel = u.rc.xyz + l;
  o.world = o.rel + fr.camPos.xyz;
  let a = aerialLut(clip, o.rel);
  o.at = a.t; o.as_ = a.s;
  return o;
}
// part: 描く 4 分の 1（0〜3 = 北西・北東・南西・南東。4 は全部）。描く呼び出しの最初のインスタンスの番号で渡す（quadDraws）
@vertex fn vsMesh(@location(0) q: vec4i, @location(1) uv: vec2f, @builtin(instance_index) part: u32) -> ${CLIPD ? 'VO' : 'V'} {
  let v = vsCommon(q, uv, vec4f(1.0));
  ${CLIPD ? 'return VO(v.pos, v.uv, v.local, v.color, v.at, v.as_, v.rel, v.world, quadClip(v.local, part));' : 'return v;'}
}
// 深さだけを先に描く（ZPRE）。位置は vsCommon と同じ式で、@invariant で同じ値になるようにする（本番の描画は
// 深さが等しい所だけ描く）
struct VD { @invariant @builtin(position) pos: vec4f, @location(0) local: vec3f${CLIPD ? ', @builtin(clip_distances) clip: array<f32, 2>' : ''} };
@vertex fn vsDepth(@location(0) q: vec4i, @builtin(instance_index) part: u32) -> VD {
  var o: VD;
  let l = vec3f(q.xyz) * u.p.x;
  let clip = u.mvp * vec4f(l, 1.0);
  o.pos = fr.pickM * clip;
  o.local = l;
  ${CLIPD ? 'o.clip = quadClip(l, part);' : ''}
  return o;
}
// 色は書かない（パスの色の出力と合わせるために出すだけ）
@fragment fn fsDepth(${CLIPD ? '' : '@location(0) local: vec3f'}) -> @location(0) vec4f { ${CLIPD ? '' : 'if (clipped(local)) { discard; }'} return vec4f(0.0); }
@vertex fn vsSplat(@location(0) q: vec4i, @location(1) color: vec4f, @location(2) uv: vec2f) -> V { return vsCommon(q, uv, color); }
// 見ている側を向いた面の向き（カメラが原点）
fn normalOf(rel: vec3f) -> vec3f {
  var n = normalize(cross(dpdx(rel), dpdy(rel)));
  if (dot(n, rel) > 0.0) { n = -n; }
  return n;
}
@fragment fn fsMesh(i: V) -> @location(0) vec4f {
  waterMask = 0.0;
  shUV = i.uv; shMode = 1u;
  let n = normalOf(i.rel);
  ${SHADOWS ? 'sunVis = sunShadow(i.rel, n);' : ''}
  let fp = max(length(dpdx(i.rel)), length(dpdy(i.rel)));   // 1 画素の大きさ [m]（水面の波用）
  let base = textureSample(tex, samp, i.uv).rgb;
  let sh = textureSample(shadeTex, samp, i.uv);
  let road = ${NIGHT || WATER ? 'roadAt(i.local)' : 'vec4f(0.0)'};
  let area = ${NIGHT || WATER ? 'areaAt(i.local)' : 'vec4f(0.0)'};
  ${CLIPD ? '' : 'if (clipped(i.local)) { discard; }'}
  ${light ? (NIGHTLIKE
    ? 'return vec4f(atmoApplyLin(nightAdd(waterLin(lightLin(base, meshLit(base, sh.r), n) * cloudShadeLin(sh.r, cloudShadow(i.rel)), base, area, road, n, i.rel, i.local, fp, cloudShadow(i.rel) * sunVis),base, sh.g, n, i.rel, groundHeight(i.local), road, area, i.local, u.p.w > 0.5), i.at, i.as_ + nightHaze() * (1.0 - i.at)), 1.0 - waterMask);'
    : HDR
      ? 'let landHdr = untone(max(lightLin(base, meshLit(base, sh.r), n) * cloudShadeLin(sh.r, cloudShadow(i.rel)), vec3f(0.0)));\n  return vec4f(atmoApplyHdr(waterLin(landHdr, base, area, road, n, i.rel, i.local, fp, cloudShadow(i.rel) * sunVis), i.at, i.as_), 1.0 - waterMask);'
      : 'return vec4f(atmoApplyLin(waterLin(lightLin(base, meshLit(base, sh.r), n) * cloudShadeLin(sh.r, cloudShadow(i.rel)), base, area, road, n, i.rel, i.local, fp, cloudShadow(i.rel) * sunVis), i.at, i.as_), 1.0 - waterMask);')
  : HDR
    ? 'let cs = cloudShade(base, sh.r, cloudShadow(i.rel));\n  let landHdr = untone(pow(max(cs, vec3f(0.0)), vec3f(2.2)));\n  return vec4f(atmoApplyHdr(waterLin(landHdr, base, area, road, n, i.rel, i.local, fp, cloudShadow(i.rel)), i.at, i.as_), 1.0 - waterMask);'
    : 'let cs = cloudShade(base, sh.r, cloudShadow(i.rel));\n  let landLin = pow(max(cs, vec3f(0.0)), vec3f(2.2));\n  return vec4f(atmoApplyLin(waterLin(landLin, base, area, road, n, i.rel, i.local, fp, cloudShadow(i.rel)), i.at, i.as_), 1.0 - waterMask);'}
}
// HEVC の写真。BT.601 のフルレンジ（hevc.js を見よ）
@fragment fn fsMeshYuv(i: V) -> @location(0) vec4f {
  waterMask = 0.0;
  shUV = i.uv; shMode = 2u;
  let n = normalOf(i.rel);
  ${SHADOWS ? 'sunVis = sunShadow(i.rel, n);' : ''}
  let fp = max(length(dpdx(i.rel)), length(dpdy(i.rel)));
  let y = textureSample(tex, samp, i.uv).r;
  let c = textureSample(uvTex, samp, i.uv).rg - 128.0 / 255.0;
  let sh = textureSample(shadeTex, samp, i.uv);
  let road = ${NIGHT || WATER ? 'roadAt(i.local)' : 'vec4f(0.0)'};
  let area = ${NIGHT || WATER ? 'areaAt(i.local)' : 'vec4f(0.0)'};
  ${CLIPD ? '' : 'if (clipped(i.local)) { discard; }'}
  let rgb = clamp(vec3f(y + 1.402 * c.y, y - 0.344136 * c.x - 0.714136 * c.y, y + 1.772 * c.x), vec3f(0.0), vec3f(1.0));
  ${light ? (NIGHTLIKE
    ? 'return vec4f(atmoApplyLin(nightAdd(waterLin(lightLin(rgb, meshLit(rgb, sh.r), n) * cloudShadeLin(sh.r, cloudShadow(i.rel)), rgb, area, road, n, i.rel, i.local, fp, cloudShadow(i.rel) * sunVis),rgb, sh.g, n, i.rel, groundHeight(i.local), road, area, i.local, u.p.w > 0.5), i.at, i.as_ + nightHaze() * (1.0 - i.at)), 1.0 - waterMask);'
    : HDR
      ? 'let landHdr = untone(max(lightLin(rgb, meshLit(rgb, sh.r), n) * cloudShadeLin(sh.r, cloudShadow(i.rel)), vec3f(0.0)));\n  return vec4f(atmoApplyHdr(waterLin(landHdr, rgb, area, road, n, i.rel, i.local, fp, cloudShadow(i.rel) * sunVis), i.at, i.as_), 1.0 - waterMask);'
      : 'return vec4f(atmoApplyLin(waterLin(lightLin(rgb, meshLit(rgb, sh.r), n) * cloudShadeLin(sh.r, cloudShadow(i.rel)), rgb, area, road, n, i.rel, i.local, fp, cloudShadow(i.rel) * sunVis), i.at, i.as_), 1.0 - waterMask);')
  : HDR
    ? 'let cs = cloudShade(rgb, sh.r, cloudShadow(i.rel));\n  let landHdr = untone(pow(max(cs, vec3f(0.0)), vec3f(2.2)));\n  return vec4f(atmoApplyHdr(waterLin(landHdr, rgb, area, road, n, i.rel, i.local, fp, cloudShadow(i.rel)), i.at, i.as_), 1.0 - waterMask);'
    : 'let cs = cloudShade(rgb, sh.r, cloudShadow(i.rel));\n  let landLin = pow(max(cs, vec3f(0.0)), vec3f(2.2));\n  return vec4f(atmoApplyLin(waterLin(landLin, rgb, area, road, n, i.rel, i.local, fp, cloudShadow(i.rel)), i.at, i.as_), 1.0 - waterMask);'}
}
// スプラット: 頂点の色は線形の値。不透明度の下位 6 ビットが撮ったときの日の当たり方。
// 今のビューア（Cesium）と同じ重ね方（Weighted Blended OIT。McGuire と Bavoil 2013）: 色 x 不透明度 x 重みの合計と
// 透ける割合（1 - 不透明度 の積）を 0 番に、不透明度 x 重みの合計を 1 番にためて、最後に平均の色を重ねる。
// 重みは Cesium（Apache-2.0）の czm_alphaWeight と同じ式。z は -1〜1 なので深さの項はほぼ 300 で、
// ほぼ不透明度で重みをつけた平均になる。半精度でためるので 300 で割っておく（比なので結果は同じ）
struct OitOut { @location(0) accum: vec4f, @location(1) reveal: f32 };
fn oitWeight(a: f32, fz: f32) -> f32 {
  let z = fz * 2.0 - 1.0;
  return (pow(a + 0.01, 4.0) + max(1e-2, min(3.0 * 1e3, 0.003 / (1e-5 + pow(abs(z) / 200.0, 4.0))))) / 300.0;
}
@fragment fn fsSplat(i: V) -> OitOut {
  let n = normalOf(i.rel);
  ${SHADOWS ? 'sunVis = sunShadow(i.rel, n);' : ''}
  let t = textureSample(tex, samp, i.uv);
  if (clipped(i.local)) { discard; }
  let lin = seasonLin(i.color.rgb, i.color, i.world);
  let lit = f32(u32(i.color.a * 65535.0 + 0.5) % 64u) / 63.0;
  ${NIGHT ? `// 夜景: 塔のライトアップはスプラットにも（東京タワーの展望台より上の鉄骨は、ほとんどスプラットで描かれている）
  var win = vec3f(0.0);
  let world = fr.camPos.xyz + i.rel;${LANDMARK_WGSL}
  // メインデッキ（140 m）より下は、メッシュの鉄骨が照らされていて、スプラットはその上の暗い影のようなもの（照らすと、
  // 鉄骨の模様が消えて平らな橙の板になった）。それより上だけ
  ${LANDMARKS.map(([lat, lon, h0]) => { const b = ecef(lat * RAD, lon * RAD, h0); return `win *= smoothstep(130.0, 150.0, dot(world - ${v3w(b)}, ${v3w(norm(b))}));`; }).join(' ')}
  let rgb = atmoApplyLin(pow(cloudShade(lightRgb(linearToSrgb(lin), lit, n), lit, cloudShadow(i.rel)), vec3f(2.2))
                         + win * ${NIGHT_GAIN} * clamp(0.15 + 6.0 * dot(lin, vec3f(0.2126, 0.7152, 0.0722)), 0.15, 1.5),   // 鉄骨の色の明るさで濃淡（平らな橙の板にならないよう）
                         i.at, i.as_ + nightHaze() * (1.0 - i.at));`
          : `let rgb = ${HDR ? 'atmoApplySrgb(' : 'atmoApply('}cloudShade(lightRgb(linearToSrgb(lin), lit, n), lit, cloudShadow(i.rel)), i.at, i.as_);`}
  let a = i.color.a * t.a;
  let w = oitWeight(a, i.pos.z);
  var o: OitOut;
  o.accum = vec4f(rgb * a * w, a);
  o.reveal = a * w;
  return o;
}`;
// 木（スプラット）をためたものを、不透明な絵の上に重ねる（Cesium の CompositeOITFS と同じ計算）
const OIT_WGSL = /* wgsl */`
@group(0) @binding(0) var accumT: texture_2d<f32>;
@group(0) @binding(1) var revealT: texture_2d<f32>;
${HDR && !NIGHT ? dayOitUntoneWGSL(ATMO.aces) : ''}
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(p * 2.0 - 1.0, 0.0, 1.0);
}
@fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f {
  let c = vec2i(p.xy);
  let acc = textureLoad(accumT, c, 0);
  if (acc.a >= 1.0) { discard; }           // 木がない
  let r = textureLoad(revealT, c, 0).r;
  let col = acc.rgb / clamp(r, 1e-4 / 300.0, 5e4 / 300.0);
  ${HDR && !NIGHT ? 'return vec4f(oitUntoneHue(pow(clamp(col, vec3f(0.0), vec3f(1.0)), vec3f(2.2))), 1.0 - acc.a);' : 'return vec4f(col, 1.0 - acc.a);'}
}`;
const MIP_WGSL = /* wgsl */`
@group(0) @binding(0) var samp: sampler;
@group(0) @binding(1) var tex: texture_2d<f32>;
struct V { @builtin(position) pos: vec4f, @location(0) uv: vec2f };
@vertex fn vs(@builtin(vertex_index) i: u32) -> V {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  var o: V;
  o.pos = vec4f(p * 2.0 - 1.0, 0.0, 1.0);
  o.uv = vec2f(p.x, 1.0 - p.y);
  return o;
}
@fragment fn fs(i: V) -> @location(0) vec4f { return textureSample(tex, samp, i.uv); }
@fragment fn fsY(i: V) -> @location(0) vec4f {
  let c = textureSample(tex, samp, i.uv).rgb;
  return vec4f(dot(c, vec3f(0.299, 0.587, 0.114)), 0.0, 0.0, 1.0);
}
@fragment fn fsUV(i: V) -> @location(0) vec4f {
  let c = textureSample(tex, samp, i.uv).rgb;
  let y = dot(c, vec3f(0.299, 0.587, 0.114));
  return vec4f((c.b - y) / 1.772 + 128.0 / 255.0, (c.r - y) / 1.402 + 128.0 / 255.0, 0.0, 1.0);
}`;
// 展開したコマ（VideoFrame）を直接読む版。RGB はブラウザがコマの色の決め方（hevc.js の COLOR）で変換したもの
const EXT_WGSL = MIP_WGSL.replace('var tex: texture_2d<f32>', 'var tex: texture_external')
  .replace(/textureSample\(tex, samp, i\.uv\)/g, 'textureSampleBaseClampToEdge(tex, samp, i.uv)')
  .replace(/@fragment fn fs\(i: V\)[^\n]*\n/, '');

// ---------------------------------------------------------------- パイプライン

const canvas = document.createElement('canvas');
canvas.id = 'gpu-canvas';
document.getElementById('globe').append(canvas);
const ctx = canvas.getContext('webgpu');
const format = navigator.gpu.getPreferredCanvasFormat();
ctx.configure({ device, format, alphaMode: 'opaque' });
const SCENE_FMT = HDR ? 'rgba16float' : format;

const VF = GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, FR = GPUShaderStage.FRAGMENT;
const uniformEntry = { binding: 0, visibility: VF, buffer: { type: 'uniform', hasDynamicOffset: true } };
const groundLayout = device.createBindGroupLayout({ entries: [uniformEntry,
  { binding: 1, visibility: FR, sampler: {} }, { binding: 2, visibility: FR, texture: {} }, { binding: 3, visibility: FR, texture: {} },
  { binding: 4, visibility: FR, texture: {} }] });
const flyLayout = device.createBindGroupLayout({ entries: [uniformEntry,
  { binding: 1, visibility: FR, sampler: {} }, { binding: 2, visibility: FR, texture: {} }, { binding: 3, visibility: FR, texture: {} },
  { binding: 4, visibility: FR, texture: {} }, { binding: 5, visibility: FR, texture: {} }, { binding: 6, visibility: FR, texture: {} },
  { binding: 7, visibility: FR, texture: { viewDimension: '3d' } }, { binding: 8, visibility: FR, sampler: {} },
  { binding: 9, visibility: FR, texture: {} }] });
// 水面の波の画像（WATER か夜景でなければ 1 画素の空のもの）。作る計算（makeWaveData、FFT を 64 コマ）は 0.16 秒ほど
// かかり、起動のときにここで待つと、タイルを読み始めるのもパイプラインを作り始めるのも遅れたので、作業用のスレッドで
// 作る。届くまでは波のない平らな水面（中身は 0。画面に描けるようになる 1 秒ほど前には届く）
const waveTex = (() => {
  const big = WATER || NIGHT;
  const [w, h, d] = big ? [WAVE_N, WAVE_N, WAVE_T] : [1, 1, 1];
  const tex = device.createTexture({ size: [w, h, d], dimension: '3d', format: 'rg8snorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
  const put = data => device.queue.writeTexture({ texture: tex }, data, { bytesPerRow: w * 2, rowsPerImage: h }, [w, h, d]);
  if (!big) { put(new Int8Array(2)); return tex; }
  put(new Int8Array(w * h * d * 2));
  const src = `importScripts(${JSON.stringify(new URL('gpu-water.js', location.href).href)});
const d = makeWaveData(); postMessage(d, [d.buffer]);`;
  const url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
  const worker = new Worker(url);
  const done = () => { worker.terminate(); URL.revokeObjectURL(url); };
  worker.onmessage = ({ data }) => { put(data); dirty = true; done(); };
  worker.onerror = e => { e.preventDefault(); done(); put(makeWaveData()); dirty = true; };   // スレッドで作れなければここで
  return tex;
})();
const waveView = waveTex.createView();
const waveSampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear', addressModeU: 'repeat', addressModeV: 'repeat', addressModeW: 'repeat' });
const frameLayout = device.createBindGroupLayout({ entries: [
  { binding: 0, visibility: VF, buffer: { type: 'uniform' } },
  { binding: 1, visibility: VF, sampler: {} },
  { binding: 2, visibility: VF, texture: {} },
  { binding: 3, visibility: VF, texture: { viewDimension: '3d' } },
  { binding: 4, visibility: VF, texture: { viewDimension: '3d' } },
  { binding: 5, visibility: VF, texture: { viewDimension: '3d' } },
  { binding: 6, visibility: VF, texture: {} },
  { binding: 7, visibility: FR, texture: { sampleType: 'depth' } }, { binding: 8, visibility: FR, sampler: { type: 'comparison' } }] });
// 建物の影の地図（SHADOWS でなければ 1 画素）。描くときの組（groupMain）に入るので、影の地図を描くパスは別の組を使う
const sunShadowTex = device.createTexture({ size: [SHADOW_N, SHADOW_N], format: 'depth32float',
  usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
const sunShadowView = sunShadowTex.createView();
const sunShadowSamp = device.createSampler({ compare: 'less-equal', magFilter: 'linear', minFilter: 'linear',
  addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' });
// かすみの表を作る計算シェーダー用（表は書き込み先なので、描くときの組とは分ける）
const CS = GPUShaderStage.COMPUTE;
const frameLayoutC = device.createBindGroupLayout({ entries: [
  { binding: 0, visibility: CS, buffer: { type: 'uniform' } },
  { binding: 1, visibility: CS, sampler: {} },
  { binding: 2, visibility: CS, texture: {} },
  { binding: 3, visibility: CS, texture: { viewDimension: '3d' } }] });
// かすみの表を作るときは、雲の影の地図も引く（光芒）。影の地図を作る計算シェーダーは、その地図に書くので別の組
const frameLayoutA = device.createBindGroupLayout({ entries: [
  { binding: 0, visibility: CS, buffer: { type: 'uniform' } },
  { binding: 1, visibility: CS, sampler: {} },
  { binding: 2, visibility: CS, texture: {} },
  { binding: 3, visibility: CS, texture: { viewDimension: '3d' } },
  { binding: 6, visibility: CS, texture: {} }] });
const lutLayout = device.createBindGroupLayout({ entries: [
  { binding: 0, visibility: CS, storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '3d' } },
  { binding: 1, visibility: CS, storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '3d' } }] });
const lutTex = [0, 1].map(() => device.createTexture({ size: [LUT, LUT, LUT], dimension: '3d', format: 'rgba16float',
  usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING }));
const lutGroup = device.createBindGroup({ layout: lutLayout, entries: lutTex.map((t, i) => ({ binding: i, resource: t.createView() })) });
const aerialPipe = device.createComputePipeline({ layout: device.createPipelineLayout({ bindGroupLayouts: [lutLayout, frameLayoutA] }),
  compute: { module: device.createShaderModule({ code: AERIAL_CS }), entryPoint: 'aerialMain' } });
const emptyLayout = device.createBindGroupLayout({ entries: [] });
const emptyGroup = device.createBindGroup({ layout: emptyLayout, entries: [] });
const globeModule = device.createShaderModule({ code: GLOBE_WGSL });
// 雲（gpu-clouds.js）: 縦横 1/3 の画像に描き、空を描くときに引き伸ばして重ねる。画像は描く大きさごとに作る（3 つまで）
const cloudLayout = device.createBindGroupLayout({ entries: [
  { binding: 10, visibility: GPUShaderStage.FRAGMENT, texture: {} },
  { binding: 11, visibility: GPUShaderStage.FRAGMENT, sampler: {} }] });
const cloudSampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
// 雲のノイズのテクスチャー（gpu-clouds.js の genCS で起動時に作る）: 形（128^3）、細部（32^3）、天気（512^2、ミップマップ
// 付き）、渦（128^2）
const CN = CLOUDS > 0;
const NOISE_USAGE = GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING;
const clShapeTex = device.createTexture({ size: CN ? [128, 128, 128] : [1, 1, 1], dimension: '3d', format: 'rgba8unorm', usage: NOISE_USAGE });
const clDetailTex = device.createTexture({ size: CN ? [32, 32, 32] : [1, 1, 1], dimension: '3d', format: 'rgba8unorm', usage: NOISE_USAGE });
const CL_WEATHER_LEVELS = CN ? 10 : 1;
const clWeatherTex = device.createTexture({ size: CN ? [512, 512] : [1, 1], mipLevelCount: CL_WEATHER_LEVELS, format: 'rgba8unorm',
  usage: NOISE_USAGE | GPUTextureUsage.RENDER_ATTACHMENT });
const clTurbTex = device.createTexture({ size: CN ? [128, 128] : [1, 1], format: 'rgba8unorm', usage: NOISE_USAGE });
const clSampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear',
  addressModeU: 'repeat', addressModeV: 'repeat', addressModeW: 'repeat' });
const noiseEntries = vis => [
  { binding: 12, visibility: vis, texture: { viewDimension: '3d' } },
  { binding: 13, visibility: vis, texture: { viewDimension: '3d' } },
  { binding: 14, visibility: vis, sampler: {} },
  { binding: 15, visibility: vis, texture: {} },
  { binding: 21, visibility: vis, texture: {} }];
const noiseResources = [
  { binding: 12, resource: clShapeTex.createView() }, { binding: 13, resource: clDetailTex.createView() },
  { binding: 14, resource: clSampler }, { binding: 15, resource: clTurbTex.createView() },
  { binding: 21, resource: clWeatherTex.createView() }];
// ノイズを作る計算シェーダー。形のノイズは重いので、16 段ずつ毎コマに分けて作る（一度に作ると GPU が時間切れになる
// おそれがある）。clGenStep が 0〜7 で形、8 で残り、9 で天気のミップマップ。できたら cloudReady
let clGenStep = 0, cloudReady = false, cloudInfo = null, clGenT0 = 0;   // cloudInfo: 雲のノイズを作り始めてからできるまでの時間 [ms]（GE.stats の clouds）
const clGen = CN ? (() => {
  const layout = device.createBindGroupLayout({ entries: [
    { binding: 0, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba8unorm', viewDimension: '3d' } },
    { binding: 1, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba8unorm', viewDimension: '3d' } },
    { binding: 2, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba8unorm' } },
    { binding: 3, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba8unorm' } },
    { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } }] });
  const module = device.createShaderModule({ code: CLOUD.genCS });
  const pl = device.createPipelineLayout({ bindGroupLayouts: [layout] });
  const pipe = entryPoint => device.createComputePipelineAsync({ layout: pl, compute: { module, entryPoint } });
  const uni = [...Array(8)].map((_, k) => {
    const b = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(b, 0, new Uint32Array([k * 16, 0, 0, 0]));
    return b;
  });
  const groups = uni.map(b => device.createBindGroup({ layout, entries: [
    { binding: 0, resource: clShapeTex.createView() }, { binding: 1, resource: clDetailTex.createView() },
    { binding: 2, resource: clWeatherTex.createView({ baseMipLevel: 0, mipLevelCount: 1 }) },
    { binding: 3, resource: clTurbTex.createView() }, { binding: 4, resource: { buffer: b } }] }));
  // パイプライン（shape・detail・weather・turb）は、ほかのパイプラインを作ったあとに裏で作る（下の「雲のパイプラインを裏で作る」）
  return { make: () => Promise.all(['genShape', 'genDetail', 'genWeather', 'genTurb'].map(pipe))
    .then(([shape, detail, weather, turb]) => ({ shape, detail, weather, turb })), groups };
})() : null;
function cloudGenTick() {
  if (!clGenStep) clGenT0 = performance.now();
  const enc = device.createCommandEncoder();
  if (clGenStep < 8) {
    const cp = enc.beginComputePass();
    cp.setPipeline(clGen.shape); cp.setBindGroup(0, clGen.groups[clGenStep]); cp.dispatchWorkgroups(32, 32, 4);
    cp.end();
  } else if (clGenStep === 8) {
    const cp = enc.beginComputePass();
    cp.setBindGroup(0, clGen.groups[0]);
    cp.setPipeline(clGen.detail); cp.dispatchWorkgroups(8, 8, 8);
    cp.setPipeline(clGen.weather); cp.dispatchWorkgroups(64, 64);
    cp.setPipeline(clGen.turb); cp.dispatchWorkgroups(16, 16);
    cp.end();
  } else {
    makeMips(enc, clWeatherTex, CL_WEATHER_LEVELS);
    cloudReady = true;
    cloudInfo = { from: 'generate', ms: Math.round(performance.now() - clGenT0) };
  }
  device.queue.submit([enc.finish()]);
  clGenStep++;
  dirty = true;
}
// 雲の画像を描くパス: ノイズと、前のコマの雲の画像（16）と、その画面の行列など（17）
const cloudPassLayout = device.createBindGroupLayout({ entries: [...noiseEntries(GPUShaderStage.FRAGMENT),
  { binding: 16, visibility: GPUShaderStage.FRAGMENT, texture: {} },
  { binding: 17, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } }] });
// 雲のパイプラインは作るのに 3 秒ほどかかり、起動のときに作ると建物などのパイプラインがその間待たされて、Flyover の
// タイルを読み始めるのが遅れる。そこで、ほかのパイプラインを作ったあとに裏で作り（下の「雲のパイプラインを裏で作る」）、できるまでは雲の
// ノイズも作らず、雲も描かない（cloudPipesReady）
let cloudPipe = null, overPipes = null, cloudCompPipe = null, shadowPipe = null, cloudPipesReady = false;
const cloudPipeDesc = CN ? {
  layout: device.createPipelineLayout({ bindGroupLayouts: [cloudPassLayout, frameLayout] }),
  vertex: { module: globeModule, entryPoint: 'vsSky' },
  fragment: { module: globeModule, entryPoint: 'fsCloud', targets: [{ format: 'rgba16float' }] },
  primitive: { topology: 'triangle-list' } } : null;
// 地面や建物の手前の雲（over）と、それをできあがった画面に重ねるパス
const cloudCompLayout = device.createBindGroupLayout({ entries: [
  { binding: 20, visibility: GPUShaderStage.FRAGMENT, texture: {} },
  { binding: 11, visibility: GPUShaderStage.FRAGMENT, sampler: {} }] });
const overLayouts = [true, false].map(ms => device.createBindGroupLayout({ entries: [...noiseEntries(GPUShaderStage.FRAGMENT),
  { binding: 16, visibility: GPUShaderStage.FRAGMENT, texture: {} },
  { binding: 17, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
  { binding: ms ? 18 : 19, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth', multisampled: ms } }] }));
const overPipeDescs = CN ? [true, false].map((ms, k) => ({
  layout: device.createPipelineLayout({ bindGroupLayouts: [overLayouts[k], frameLayout] }),
  vertex: { module: globeModule, entryPoint: 'vsSky' },
  fragment: { module: globeModule, entryPoint: ms ? 'fsCloudOverMS' : 'fsCloudOver1', targets: [{ format: 'rgba16float' }] },
  primitive: { topology: 'triangle-list' } })) : null;
const cloudCompPipeDesc = CN ? {
  layout: device.createPipelineLayout({ bindGroupLayouts: [cloudCompLayout, frameLayout] }),
  vertex: { module: globeModule, entryPoint: 'vsSky' },
  fragment: { module: globeModule, entryPoint: 'fsCloudComp', targets: [{ format: SCENE_FMT,
    blend: { color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' }, alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' } } }] },
  primitive: { topology: 'triangle-list' } } : null;
// 雲の画像（縦横 1/3）。空の分（sky）と、地面や建物の手前の分（over）。どちらも 2 枚を交互に使い（前のコマの画像を
// 読んで、もう 1 枚に書く）、カメラが止まっている間はコマを重ねて平均する
const CLOUD_DIV = 3;
function cloudAccumTarget(w, h) {
  const texs = [0, 1].map(() => device.createTexture({ size: [Math.ceil(w / CLOUD_DIV), Math.ceil(h / CLOUD_DIV)], format: 'rgba16float',
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING }));
  const uni = device.createBuffer({ size: 96, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  return { texs, views: texs.map(t => t.createView()), uni, cur: 0, n: 0, key: '', vp: null, pos: null, ready: '', frame: 0,
    destroy: () => { texs.forEach(t => t.destroy()); uni.destroy(); } };
}
// 1 コマ進める: カメラが前のコマと同じなら平均するコマの数を増やし、ちがえば 0 に。4 コマ重ねるまでは描き直しを続ける。
// カメラが動いたときは、前のコマの画像を今のカメラから見た位置にずらして混ぜる（時間方向の再投影）。雲の準備が
// 変わったときと、2 km より大きく飛んだときは混ぜない
function cloudAccumStep(a, key, vp, pos, ready) {
  const same = key === a.key;
  a.n = same ? Math.min(a.n + 1, 64) : 0;
  const d = a.pos ? sub(pos, a.pos) : [0, 0, 0];
  const reproj = !same && a.vp && ready === a.ready && len(d) < 2000;
  const u = new Float32Array(24);
  // z: 区切りのずらし方の番号（コマごとに変える）
  u.set([a.n, a.n > 0 ? 1 : 0, a.frame++ % 4096, reproj ? 1 : 0]);
  if (reproj) { u.set(a.vp, 4); u.set([...d, 0], 20); }
  a.key = key; a.vp = Float32Array.from(vp); a.pos = pos.slice(); a.ready = ready;
  if (a.n < 4) dirty = true;
  device.queue.writeBuffer(a.uni, 0, u);
  a.cur = 1 - a.cur;
  return { write: a.views[a.cur], hist: a.views[1 - a.cur] };
}
const cloudTargets = new Map();
function cloudTarget(w, h) {
  const key = w + 'x' + h;
  let c = cloudTargets.get(key);
  if (c) return c;
  if (cloudTargets.size >= 3) { for (const o of cloudTargets.values()) { o.sky.destroy(); o.over.destroy(); } cloudTargets.clear(); }
  c = { sky: cloudAccumTarget(w, h), over: cloudAccumTarget(w, h) };
  cloudTargets.set(key, c);
  return c;
}
// 影の地図の真ん中: カメラの位置を 1 km ごとに丸めた点。この点が変わったときだけ作り直す
const shadowAnchor = () => cam.pos.map(v => Math.round(v / 1000) * 1000);
let shadowKey = '';
let skyGroup = emptyGroup;   // 空を描くときの 0 番の組（雲があれば、その画像）
const noCloudTex = device.createTexture({ size: [1, 1], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING });
const noCloudGroup = device.createBindGroup({ layout: cloudLayout, entries: [
  { binding: 10, resource: noCloudTex.createView() }, { binding: 11, resource: cloudSampler }] });
let cloudOverNow = null;     // このコマで地面や建物の手前の雲も描くか（drawScene）
const flyModule = device.createShaderModule({ code: (CLIPD ? 'enable clip_distances;\n' : '') + FLY_WGSL });
const mipModule = device.createShaderModule({ code: MIP_WGSL });
const extModule = device.createShaderModule({ code: EXT_WGSL });

// 描くもののパイプラインの組。アンチエイリアスの倍率ごとに作る（画面は SAMPLES、カーソルの下の点とスクリーンショットは 1）
const stencilOn = fb => fb ? { compare: 'not-equal' } : { compare: 'always', passOp: 'replace' };
async function makePipes(samples) {
  const ms = { count: samples };
  const depth = (write, compare, st) => ({ format: DEPTH, depthWriteEnabled: write, depthCompare: compare,
    ...(st ? { stencilFront: st, stencilBack: st } : {}) });
  const globe = fb => device.createRenderPipelineAsync({
    layout: device.createPipelineLayout({ bindGroupLayouts: [groundLayout, frameLayout] }),
    vertex: { module: globeModule, entryPoint: 'vs', buffers: [{ arrayStride: 20, attributes: [
      { shaderLocation: 0, offset: 0, format: 'float32x3' }, { shaderLocation: 1, offset: 12, format: 'float32x2' }] }] },
    fragment: { module: globeModule, entryPoint: 'fs', targets: [{ format: SCENE_FMT }] },
    primitive: { topology: 'triangle-list', cullMode: 'none' }, depthStencil: depth(true, 'greater', stencilOn(fb)), multisample: ms });
  const flyPL = device.createPipelineLayout({ bindGroupLayouts: [flyLayout, frameLayout] });
  const mesh = (uvFormat, entry) => device.createRenderPipelineAsync({
    layout: flyPL,
    vertex: { module: flyModule, entryPoint: 'vsMesh', buffers: [
      { arrayStride: 8, attributes: [{ shaderLocation: 0, offset: 0, format: 'sint16x4' }] },
      { arrayStride: uvFormat === 'float32x2' ? 8 : 4, attributes: [{ shaderLocation: 1, offset: 0, format: uvFormat }] }] },
    fragment: { module: flyModule, entryPoint: entry, targets: [{ format: SCENE_FMT }] },
    primitive: { topology: 'triangle-list', cullMode: 'none' }, depthStencil: ZPRE ? depth(false, 'greater-equal') : depth(true, 'greater'),
    multisample: ms });
  // 建物の深さだけを先に描く（ZPRE）。重い画素の計算を、手前の建物に隠れる所でしないため
  const depthOnly = !ZPRE ? null : device.createRenderPipelineAsync({
    layout: flyPL,
    vertex: { module: flyModule, entryPoint: 'vsDepth', buffers: [{ arrayStride: 8, attributes: [{ shaderLocation: 0, offset: 0, format: 'sint16x4' }] }] },
    fragment: { module: flyModule, entryPoint: 'fsDepth', targets: [{ format: SCENE_FMT, writeMask: 0 }] },
    primitive: { topology: 'triangle-list', cullMode: 'none' }, depthStencil: depth(true, 'greater'), multisample: ms });
  const [sky, ground, groundFb, meshU16, meshF32, yuvU16, yuvF32, splat, depthOnlyPipe] = await Promise.all([
    device.createRenderPipelineAsync({
      layout: device.createPipelineLayout({ bindGroupLayouts: [CN ? cloudLayout : emptyLayout, frameLayout] }),
      vertex: { module: globeModule, entryPoint: 'vsSky' }, fragment: { module: globeModule, entryPoint: 'fsSky', targets: [{ format: SCENE_FMT }] },
      primitive: { topology: 'triangle-list' }, depthStencil: depth(false, 'equal'), multisample: ms }),
    globe(false), globe(true),
    mesh('unorm16x2', 'fsMesh'), mesh('float32x2', 'fsMesh'), mesh('unorm16x2', 'fsMeshYuv'), mesh('float32x2', 'fsMeshYuv'),
    device.createRenderPipelineAsync({
      layout: flyPL,
      vertex: { module: flyModule, entryPoint: 'vsSplat', buffers: [
        { arrayStride: 8, attributes: [{ shaderLocation: 0, offset: 0, format: 'sint16x4' }] },
        { arrayStride: 8, attributes: [{ shaderLocation: 1, offset: 0, format: 'unorm16x4' }] },
        { arrayStride: 4, attributes: [{ shaderLocation: 2, offset: 0, format: 'unorm8x2' }] }] },
      fragment: { module: flyModule, entryPoint: 'fsSplat', targets: [
        { format: 'rgba16float', blend: { color: { srcFactor: 'one', dstFactor: 'one' }, alpha: { srcFactor: 'zero', dstFactor: 'one-minus-src-alpha' } } },
        { format: 'r16float', blend: { color: { srcFactor: 'one', dstFactor: 'one' }, alpha: { srcFactor: 'one', dstFactor: 'one' } } }] },
      primitive: { topology: 'triangle-list', cullMode: 'none' }, depthStencil: depth(false, 'greater'), multisample: ms }),
    depthOnly,
  ]);
  return { sky, ground, groundFb, meshU16, meshF32, yuvU16, yuvF32, splat, depthOnly: depthOnlyPipe };
}
const oitModule = device.createShaderModule({ code: OIT_WGSL });
// 画面に描くパイプラインは、できるのを待たずに先へ進む（作るのに 0.7 秒ほどかかる）。できるまでの間は、描かずに
// タイルを選んで読み始めておく（下の prefetch）。描くのと GE.ready は、できてから。作り始めるのは、写真を GPU に
// 載せるのに使う小さなパイプライン（下の extPipes・bcPipe など）ができてから（同時に作ると、それが後回しになり、
// タイルを読み始めるのが遅れた）
let pipesMain = null, pipes1 = null, oitPipe = null, pipesOne = null;
const startPipes = () => Promise.all([makePipes(SAMPLES), SAMPLES === 1 ? null : makePipes(1),
  device.createRenderPipelineAsync({ layout: 'auto', vertex: { module: oitModule, entryPoint: 'vs' },
    fragment: { module: oitModule, entryPoint: 'fs', targets: [{ format: SCENE_FMT, blend: {
      color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha' }, alpha: { srcFactor: 'zero', dstFactor: 'one' } } }] },
    primitive: { topology: 'triangle-list' } })])
  .then(([main, one, oit]) => { pipesMain = main; pipes1 = one; oitPipe = oit; pipesOne = one || main; });

// ---------------------------------------------------------------- 建物の影の地図（SHADOWS のとき）
// 太陽から見た正射影で、建物（Flyover のメッシュ。木のスプラットは影を落とさない）の深さを描く。範囲は、カメラの真下の
// 地面から画面の真ん中の向きが地面に当たる点までの 4 分の 3 の所を真ん中にした正方形（半分の幅はその 2 点の距離 + カメラの
// 高さ、150 m〜2.5 km。2^(1/4) 倍ずつに丸め、真ん中は
// 1 画素ごとに丸めて、カメラが動いても影の縁がちらつかないように）。深さの範囲は、範囲に入る描くタイルの球から決める。
// 影を落とすのは画面に選んだタイルだけなので、画面の外の建物の影はない
// 4 分の 1 の切り出し（mask のビット 0〜3）ごとの描く呼び出し。clip distances なら使う部分ごとに 1 回描き、部分の番号を
// 最初のインスタンスの番号で渡す（quadClip）。4 は全部
const quadParts = mask => !CLIPD || !mask ? [4] : [0, 1, 2, 3].filter(q => (mask >> q) & 1);
const SHADOW_NONE = new Float32Array([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 2, 0, 1]);   // どこも地図の外（x = 2）
const sunShadow = { m: null, texel: 0, key: '' };
const sunShadowVP = device.createBuffer({ size: 64, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
const sunShadowLayout = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform' } }] });
const sunShadowGroup = device.createBindGroup({ layout: sunShadowLayout, entries: [{ binding: 0, resource: { buffer: sunShadowVP } }] });
const sunShadowPipe = !SHADOWS ? null : await (() => {
  const module = device.createShaderModule({ code: (CLIPD ? 'enable clip_distances;\n' : '') + /* wgsl */`
struct U { mvp: mat4x4f, p: vec4f, east: vec4f, north: vec4f, off: vec4f, rc: vec4f, sun0: vec4f, gnd: array<vec4f, 4> };   // FLY_WGSL と同じ
@group(0) @binding(0) var<uniform> u: U;
@group(1) @binding(0) var<uniform> lvp: mat4x4f;
struct V { @builtin(position) pos: vec4f, @location(0) local: vec3f${CLIPD ? ', @builtin(clip_distances) clip: array<f32, 2>' : ''} };
@vertex fn vs(@location(0) q: vec4i, @builtin(instance_index) part: u32) -> V {
  var o: V;
  let l = vec3f(q.xyz) * u.p.x;
  o.pos = lvp * vec4f(u.rc.xyz + l, 1.0);
  o.local = l;
  ${CLIPD ? `// 4 分の 1 の切り出し（FLY_WGSL の quadClip と同じ）
  if (part >= 4u) { o.clip = array<f32, 2>(1.0, 1.0); } else {
    let d = l - u.off.xyz;
    o.clip = array<f32, 2>(select(-1.0, 1.0, (part & 1u) != 0u) * dot(d, u.east.xyz), select(1.0, -1.0, (part & 2u) != 0u) * dot(d, u.north.xyz));
  }` : ''}
  return o;
}
${CLIPD ? '' : `// 4 分の 1 の切り出し（FLY_WGSL の clipped と同じ。clip distances のときは使わず、深さだけのパイプラインにする）
@fragment fn fs(i: V) {
  let m = u32(u.p.y);
  if (m == 0u) { return; }
  let d = i.local - u.off.xyz;
  let q = select(0u, 1u, dot(d, u.east.xyz) >= 0.0) + select(0u, 2u, dot(d, u.north.xyz) < 0.0);
  if (((m >> q) & 1u) == 0u) { discard; }
}`}` });
  return device.createRenderPipelineAsync({
    layout: device.createPipelineLayout({ bindGroupLayouts: [flyLayout, sunShadowLayout] }),
    vertex: { module, entryPoint: 'vs', buffers: [{ arrayStride: 8, attributes: [{ shaderLocation: 0, offset: 0, format: 'sint16x4' }] }] },
    fragment: CLIPD ? undefined : { module, entryPoint: 'fs', targets: [] },
    primitive: { topology: 'triangle-list', cullMode: 'none' },
    depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'less' } });
})();
// 影の地図の行列（カメラを原点にした位置から。x・y は -1〜1、深さは太陽に近いほど 0）を決める。fly: 描くタイル
function sunShadowFit(fly, nf, fast = false) {
  if (!SHADOWS || !nf) { sunShadow.m = null; return; }
  // 操作中（fast）はカメラが大きく動くまで前回の 4096x4096 シャドウマップを再利用し、静止時に高精度更新する
  if (fast && sunShadow._lastM && sunShadow._lastSun === atmoSun[0] + ',' + atmoSun[1] && sunShadow._lastCam) {
    const dx = cam.pos[0] - sunShadow._lastCam[0], dy = cam.pos[1] - sunShadow._lastCam[1], dz = cam.pos[2] - sunShadow._lastCam[2];
    if (dx * dx + dy * dy + dz * dz < (sunShadow._lastR * 0.2) ** 2) {
      sunShadow.m = sunShadow._lastM;
      sunShadow.texel = sunShadow._lastTexel;
      return;
    }
  }
  sunShadow.m = null;
  const { east, north, up } = enu(cam.pos);
  const [az, el] = atmoSun.map(d => d * RAD);
  const s = norm(add(add(mul(east, Math.sin(az) * Math.cos(el)), mul(north, Math.cos(az) * Math.cos(el))), mul(up, Math.sin(el))));
  const lx = norm(cross([0, 0, 1], s)), ly = cross(s, lx);
  const h = groundDist(), sinA = -dot(cam.dir, up);
  const reach = Math.min(h / Math.max(sinA, 0.1), 5000);
  const nadir = sub(cam.pos, mul(up, h)), target = add(cam.pos, mul(cam.dir, reach));
  const mid = add(nadir, mul(sub(target, nadir), 0.75));
  const r0 = clamp(len(sub(target, nadir)) + h, 150, 2500);
  const R = 2 ** (Math.ceil(Math.log2(r0) * 4) / 4);
  const texel = 2 * R / SHADOW_N;
  const cx = Math.round(dot(mid, lx) / texel) * texel, cy = Math.round(dot(mid, ly) / texel) * texel;
  let zmin = Infinity, zmax = -Infinity;
  for (let j = 0; j < nf; j++) {
    const b = flySphere.get(fly[j].t.key);
    if (!b) continue;
    if (Math.abs(dot(b.c, lx) - cx) > R + b.r || Math.abs(dot(b.c, ly) - cy) > R + b.r) continue;
    const z = dot(sub(b.c, cam.pos), s);
    zmin = Math.min(zmin, z - b.r); zmax = Math.max(zmax, z + b.r);
  }
  if (!(zmax > zmin)) return;
  const zr = zmax - zmin + 1, ox = dot(cam.pos, lx) - cx, oy = dot(cam.pos, ly) - cy;
  const m = new Float32Array(16);
  for (let c = 0; c < 3; c++) { m[c * 4] = lx[c] / R; m[c * 4 + 1] = ly[c] / R; m[c * 4 + 2] = -s[c] / zr; }
  m[12] = ox / R; m[13] = oy / R; m[14] = (zmax + 0.5) / zr; m[15] = 1;
  sunShadow.m = m; sunShadow.texel = texel;
  sunShadow._lastM = m; sunShadow._lastTexel = texel; sunShadow._lastR = R;
  sunShadow._lastSun = atmoSun[0] + ',' + atmoSun[1];
  sunShadow._lastCam = cam.pos.slice();
}
// 影の地図を描く（行列と描くタイルが前と同じなら描かない）。n: 地面のタイルの数（一様な値の並びで建物はその後ろ）
function sunShadowDraw(enc, fly, n, nf, ts) {
  if (!sunShadowPipe || !sunShadow.m) return false;
  let same = sunShadow._m && sunShadow._nf === nf;
  if (same) for (let i = 0; i < 16; i++) if (sunShadow._m[i] !== sunShadow.m[i]) { same = false; break; }
  if (same && sunShadow._tk) for (let j = 0; j < nf; j++) {
    const o = j * 3;
    if (sunShadow._tk[o] !== fly[j].t.key || sunShadow._tk[o + 1] !== fly[j].mask || sunShadow._tk[o + 2] !== fly[j].t.model.prims.length) { same = false; break; }
  }
  if (same) return false;
  if (!sunShadow._m) sunShadow._m = new Float32Array(16);
  sunShadow._m.set(sunShadow.m); sunShadow._nf = nf;
  if (!sunShadow._tk || sunShadow._tk.length < nf * 3) sunShadow._tk = new Array(nf * 3);
  for (let j = 0; j < nf; j++) { const o = j * 3; sunShadow._tk[o] = fly[j].t.key; sunShadow._tk[o + 1] = fly[j].mask; sunShadow._tk[o + 2] = fly[j].t.model.prims.length; }
  device.queue.writeBuffer(sunShadowVP, 0, sunShadow.m);
  const pass = enc.beginRenderPass({ colorAttachments: [],
    depthStencilAttachment: { view: sunShadowView, depthLoadOp: 'clear', depthStoreOp: 'store', depthClearValue: 1 },
    timestampWrites: ts ? { querySet: ts, beginningOfPassWriteIndex: 0 } : undefined });
  pass.setPipeline(sunShadowPipe);
  pass.setBindGroup(1, sunShadowGroup);
  for (let j = 0; j < nf; j++) {
    const md = fly[j].t.model;
    for (const p of md.prims) {
      if (p.splat) continue;
      pass.setBindGroup(0, p.bind, [(n + j) * U_STRIDE]);
      pass.setVertexBuffer(0, md.buf, p.pos.offset);
      pass.setIndexBuffer(md.buf, p.ix32 ? 'uint32' : 'uint16', p.ix.offset);
      for (const part of quadParts(fly[j].mask)) pass.drawIndexed(p.ix.count, 1, 0, 0, part);
    }
  }
  pass.end();
  return true;
}

const linear = device.createSampler({ magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear',
  addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge', maxAnisotropy: 8 });
const repeat = device.createSampler({ magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear',
  addressModeU: 'repeat', addressModeV: 'repeat', maxAnisotropy: 8 });
const mipSampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });

// ---------------------------------------------------------------- テクスチャ

// 写真のテクスチャの GPU のメモリ（ミップマップの 3 分の 1 を含む。調べる用）
const mem = { fly: 0, ground: 0 };
const BYTES = { rgba8unorm: 4, r8unorm: 1, rg8unorm: 2, 'bc4-r-unorm': 0.5, 'bc5-rg-unorm': 1 };
function photoTexture(w, h, fmt, acc) {
  const levels = Math.floor(Math.log2(Math.max(w, h))) + 1;
  const tex = device.createTexture({ size: [w, h], format: fmt, mipLevelCount: levels,
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT });
  tex.bytes = Math.round(w * h * BYTES[fmt] * 4 / 3); tex.acc = acc;
  mem[acc] += tex.bytes;
  return { tex, levels };
}
// 写真を GPU に載せる命令（ミップマップ、Y・UV への変換、BC 圧縮）は 1 つにまとめて、コマの終わり（コマの外で
// 作ったときは今の仕事の終わり）に 1 回で送る。送る前に捨てられないもの（作業用のテクスチャやバッファ、HEVC の
// コマ）は送ったあとで捨てる。?batch=0 で 1 枚ずつ送る
const BATCH = params.get('batch') !== '0';
let upEnc = null, upAfter = [], upSubmits = 0;
function upEncoder() {
  if (!upEnc) { upEnc = device.createCommandEncoder(); setTimeout(flushUploads, 0); }
  return upEnc;
}
function upDone() { if (!BATCH) flushUploads(); }
function afterUpload(fn) { if (upEnc) upAfter.push(fn); else fn(); }
function flushUploads() {
  if (!upEnc) return;
  device.queue.submit([upEnc.finish()]);
  upEnc = null; upSubmits++;
  const after = upAfter;
  upAfter = [];
  after.forEach(f => f());
}
function dropTexture(tex) { if (tex.acc) mem[tex.acc] -= tex.bytes; afterUpload(() => tex.destroy()); }
// JPEG・PNG は ImageDecoder で開いて CPU に出し（JPEG は Y・U・V のまま、ほかは RGBA）、GPU には putPixels で
// 送る。ImageBitmap を copyExternalImageToTexture で写すと、描いている最中は 1 枚で数十 ms 止まることがある。yuv が true なら、I420 のときは { w, h, y, uv }（UV は U と V を交互に並べたもの）。開けなければ ImageBitmap。
// ?imgdec=0 で今までどおり ImageBitmap
const IMGDEC = typeof ImageDecoder !== 'undefined' && params.get('imgdec') !== '0';
// straight が true なら、色をアルファで掛けない（夜景の道路の画像。アルファに夜の明るさが入っている）
async function decodeImage(data, type, yuv, straight = false) {
  const bitmap = () => createImageBitmap(new Blob([data], { type }), straight ? { premultiplyAlpha: 'none' } : undefined);
  if (!IMGDEC) return bitmap();
  let dec = null, f = null;
  try {
    dec = new ImageDecoder({ data, type, premultiplyAlpha: straight ? 'none' : 'default' });
    f = (await dec.decode()).image;
    const w = f.visibleRect.width, h = f.visibleRect.height;
    if (yuv && f.format === 'I420') {
      const buf = new Uint8Array(f.allocationSize());
      const [py, pu, pv] = await f.copyTo(buf);
      let y = buf.subarray(py.offset, py.offset + w * h);
      if (py.stride !== w) {
        y = new Uint8Array(w * h);
        for (let j = 0; j < h; j++) y.set(buf.subarray(py.offset + j * py.stride, py.offset + j * py.stride + w), j * w);
      }
      const cw = (w + 1) >> 1, ch = (h + 1) >> 1, uv = new Uint8Array(cw * ch * 2);
      for (let j = 0; j < ch; j++) {
        const ou = pu.offset + j * pu.stride, ov = pv.offset + j * pv.stride, o = j * cw * 2;
        for (let i = 0; i < cw; i++) { uv[o + 2 * i] = buf[ou + i]; uv[o + 2 * i + 1] = buf[ov + i]; }
      }
      return { w, h, y, uv };
    }
    const rgba = new Uint8Array(w * h * 4);
    await f.copyTo(rgba, { format: 'RGBA' });
    return { w, h, rgba };
  } catch (e) {
    return bitmap();
  } finally {
    if (f) f.close();
    if (dec) dec.close();
  }
}
// CPU の画素（items: { tex, data, w, h, bpp }）をテクスチャの一番上の段に送る。書き込める状態で作ったバッファに 1 行
// 256 バイトにそろえて詰め、テクスチャへの写しはまとめた命令の中で（queue.writeTexture は、描いている最中だと 1 回で
// 100 ms を超えて待たされることがある）
function putPixels(items) {
  let size = 0;
  const lay = items.map(it => { const row = Math.ceil(it.w * it.bpp / 256) * 256, o = size; size += row * it.h; return { row, o }; });
  const buf = device.createBuffer({ size, usage: GPUBufferUsage.COPY_SRC, mappedAtCreation: true });
  const dst = new Uint8Array(buf.getMappedRange());
  items.forEach((it, k) => {
    const { row, o } = lay[k], w = it.w * it.bpp;
    if (row === w) dst.set(it.data.subarray(0, w * it.h), o);
    else for (let j = 0; j < it.h; j++) dst.set(it.data.subarray(j * w, j * w + w), o + j * row);
  });
  buf.unmap();
  const enc = upEncoder();
  items.forEach((it, k) => enc.copyBufferToTexture({ buffer: buf, offset: lay[k].o, bytesPerRow: lay[k].row, rowsPerImage: it.h },
    { texture: it.tex }, [it.w, it.h]));
  afterUpload(() => buf.destroy());
}
// 画像（ImageBitmap か decodeImage の RGBA）をテクスチャの一番上の段に写す。r8unorm なら赤だけ
function putImage(src, tex) {
  if (!src.rgba) {
    device.queue.copyExternalImageToTexture({ source: src }, { texture: tex }, [src.width, src.height]);
    src.close();
    return;
  }
  let data = src.rgba, bpp = 4;
  if (tex.format === 'r8unorm') {
    data = new Uint8Array(src.w * src.h);
    for (let i = 0; i < data.length; i++) data[i] = src.rgba[i * 4];
    bpp = 1;
  } else if (tex.format === 'rg8unorm') {
    data = new Uint8Array(src.w * src.h * 2);
    for (let i = 0; i < src.w * src.h; i++) { data[i * 2] = src.rgba[i * 4]; data[i * 2 + 1] = src.rgba[i * 4 + 1]; }
    bpp = 2;
  }
  putPixels([{ tex, data, w: src.w, h: src.h, bpp }]);
}
const imageSize = src => src.rgba || src.y ? [src.w, src.h] : [src.width, src.height];
const mipPipes = new Map();
const pipeFor = (fmt, entry) => {
  const k = fmt + entry;
  if (!mipPipes.has(k)) mipPipes.set(k, device.createRenderPipeline({ layout: 'auto', vertex: { module: mipModule, entryPoint: 'vs' },
    fragment: { module: mipModule, entryPoint: entry, targets: [{ format: fmt }] }, primitive: { topology: 'triangle-list' } }));
  return mipPipes.get(k);
};
// 写真を GPU に載せるときに使うパイプラインは、起動のときに先に作っておく（使うときに作ると、そのコマが重くなる）。
// できるのは待たずに先へ進む（0.2 秒ほどかかり、その間タイルを読み始められなかった）。使うのは、HEVC の展開を頼むの
// （hevcNext）と描くの（tick）を、下の bcPipe と合わせてできてから（upReady）
const extPipes = new Map();
const upPipesP = Promise.all([
  ...[['rgba8unorm', 'fs'], ['r8unorm', 'fs'], ['rg8unorm', 'fs'], ['r8unorm', 'fsY'], ['rg8unorm', 'fsUV']].map(([fmt, entry]) =>
    device.createRenderPipelineAsync({ layout: 'auto', vertex: { module: mipModule, entryPoint: 'vs' },
      fragment: { module: mipModule, entryPoint: entry, targets: [{ format: fmt }] }, primitive: { topology: 'triangle-list' } })
      .then(p => mipPipes.set(fmt + entry, p))),
  ...[['r8unorm', 'fsY'], ['rg8unorm', 'fsUV']].map(([fmt, entry]) =>
    device.createRenderPipelineAsync({ layout: 'auto', vertex: { module: extModule, entryPoint: 'vs' },
      fragment: { module: extModule, entryPoint: entry, targets: [{ format: fmt }] }, primitive: { topology: 'triangle-list' } })
      .then(p => extPipes.set(entry, p))),
]);
const blitCache = new WeakMap();
function blit(enc, pipe, src, dst) {
  let m = blitCache.get(pipe);
  if (!m) { m = new WeakMap(); blitCache.set(pipe, m); }
  let bind = m.get(src);
  if (!bind) {
    bind = device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [
      { binding: 0, resource: mipSampler }, { binding: 1, resource: src }] });
    m.set(src, bind);
  }
  const pass = enc.beginRenderPass({ colorAttachments: [{ view: dst, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }] });
  pass.setPipeline(pipe); pass.setBindGroup(0, bind); pass.draw(3); pass.end();
}
function makeMips(enc, tex, levels) {
  const pipe = pipeFor(tex.format, 'fs');
  for (let l = 1; l < levels; l++) {
    blit(enc, pipe, tex.createView({ baseMipLevel: l - 1, mipLevelCount: 1 }), tex.createView({ baseMipLevel: l, mipLevelCount: 1 }));
  }
}
// 画像（ImageBitmap）をミップマップ付きのテクスチャに（fmt が r8unorm なら赤だけ。日の当たり方の画像）
function bitmapTexture(src, acc, fmt = 'rgba8unorm') {
  const [w, h] = imageSize(src);
  const { tex, levels } = photoTexture(w, h, fmt, acc);
  putImage(src, tex);
  makeMips(upEncoder(), tex, levels);
  upDone();
  return tex;
}
// 写真の圧縮: 明るさ（r8）を BC4、色（rg8）を BC5 にする。4 x 4 画素ごとに、いちばん明るい値と暗い値と、その間の
// 8 段階のどれかで表す（1 画素 4 ビット。メモリと GPU が読む量が半分になる）。ミップマップを作ったあとの各段を、
// GPU の計算シェーダーで 1 ブロックずつ詰めてバッファに書き、テクスチャに写す。大きさが 4 の倍数でなければしない
const BC_WGSL = /* wgsl */`
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var<storage, read_write> out: array<u32>;
struct P { blocksX: u32, blocksY: u32, rowWords: u32, chans: u32 };
@group(0) @binding(2) var<uniform> p: P;
// 16 画素（0〜255）を BC4 の 1 ブロック（8 バイト）に。1 バイト目が明るいほう、2 バイト目が暗いほう（明るいほうが
// 大きいと 8 段階）、続いて画素ごとに 3 ビットの番号（0: 明るいほう、1: 暗いほう、2〜7: 明るいほうから順に間の 6 段）
fn bc4(v: ptr<function, array<u32, 16>>) -> vec2u {
  var hi = 0u;
  var lo = 255u;
  for (var i = 0u; i < 16u; i++) { hi = max(hi, (*v)[i]); lo = min(lo, (*v)[i]); }
  var a = hi | (lo << 8u);
  var b = 0u;
  if (hi > lo) {
    let d = f32(hi - lo);
    for (var i = 0u; i < 16u; i++) {
      let t = u32(round(f32(hi - (*v)[i]) * 7.0 / d));
      let idx = select(select(t + 1u, 1u, t == 7u), 0u, t == 0u);
      let bit = 16u + 3u * i;
      if (bit < 32u) {
        a |= idx << bit;
        if (bit > 29u) { b |= idx >> (32u - bit); }
      } else { b |= idx << (bit - 32u); }
    }
  }
  return vec2u(a, b);
}
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) g: vec3u) {
  if (g.x >= p.blocksX || g.y >= p.blocksY) { return; }
  let size = vec2i(textureDimensions(src));
  var r: array<u32, 16>;
  var c: array<u32, 16>;
  for (var i = 0u; i < 16u; i++) {
    let at = min(vec2i(i32(g.x * 4u + (i & 3u)), i32(g.y * 4u + (i >> 2u))), size - 1);
    let s = textureLoad(src, at, 0);
    r[i] = u32(round(s.r * 255.0));
    c[i] = u32(round(s.g * 255.0));
  }
  let o = g.y * p.rowWords + g.x * 2u * p.chans;
  let x = bc4(&r);
  out[o] = x.x; out[o + 1u] = x.y;
  if (p.chans == 2u) { let y = bc4(&c); out[o + 2u] = y.x; out[o + 3u] = y.y; }
}`;
let bcPipe = null, upReady = false;
const upReadyP = Promise.all([upPipesP, BC && device.createComputePipelineAsync({ layout: 'auto',
  compute: { module: device.createShaderModule({ code: BC_WGSL }), entryPoint: 'main' } }).then(p => { bcPipe = p; })])
  .then(() => { upReady = true; });
const align = (n, a) => Math.ceil(n / a) * a;
const opfsCache = BC && params.get('opfs') !== '0' && typeof makeOpfsBcCache === 'function' ? makeOpfsBcCache(true) : null;
const bcBufPool = [], bcUbufPool = [];
function takeBcBuf(size) {
  let idx = -1;
  for (let i = 0; i < bcBufPool.length; i++) if (bcBufPool[i].size >= size && (idx < 0 || bcBufPool[i].size < bcBufPool[idx].size)) idx = i;
  if (idx >= 0) return bcBufPool.splice(idx, 1)[0];
  return device.createBuffer({ size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
}
function releaseBcBuf(b) { if (bcBufPool.length < 6) bcBufPool.push(b); else b.destroy(); }
function takeBcUbuf(size) {
  let idx = bcUbufPool.findIndex(b => b.size >= size);
  if (idx >= 0) return bcUbufPool.splice(idx, 1)[0];
  return device.createBuffer({ size, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
}
function releaseBcUbuf(b) { if (bcUbufPool.length < 6) bcUbufPool.push(b); else b.destroy(); }

function bcLayoutOf(w, h, levels, chans) {
  const blockBytes = 8 * chans, lv = [];
  let size = 0;
  for (let l = 0; l < levels; l++) {
    const bx = Math.ceil(Math.max(1, w >> l) / 4), by = Math.ceil(Math.max(1, h >> l) / 4), row = align(bx * blockBytes, 256);
    lv.push({ bx, by, row, offset: size });
    size += align(row * by, 256);
  }
  return { lv, size };
}

function bcTextureFromBytes(w, h, levels, chans, bytes, acc) {
  const fmt = chans === 1 ? 'bc4-r-unorm' : 'bc5-rg-unorm';
  const { lv } = bcLayoutOf(w, h, levels, chans);
  const tex = device.createTexture({ size: [w, h], format: fmt, mipLevelCount: levels,
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
  tex.bytes = Math.round(w * h * BYTES[fmt] * 4 / 3); tex.acc = acc;
  if (tex.acc) mem[tex.acc] += tex.bytes;
  for (let l = 0; l < levels; l++) {
    const v = lv[l];
    device.queue.writeTexture({ texture: tex, mipLevel: l }, bytes.subarray(v.offset, v.offset + v.row * v.by),
      { bytesPerRow: v.row, rowsPerImage: v.by }, [v.bx * 4, v.by * 4]);
  }
  return tex;
}

function bcTexture(src, chans, readback = null) {
  const w = src.width, h = src.height, levels = src.mipLevelCount, fmt = chans === 1 ? 'bc4-r-unorm' : 'bc5-rg-unorm';
  const { lv, size } = bcLayoutOf(w, h, levels, chans);
  const buf = takeBcBuf(size);
  const ubuf = takeBcUbuf(256 * levels);
  const u = new Uint32Array(64 * levels);
  lv.forEach((v, l) => u.set([v.bx, v.by, v.row / 4, chans], l * 64));
  device.queue.writeBuffer(ubuf, 0, u);
  const tex = device.createTexture({ size: [w, h], format: fmt, mipLevelCount: levels,
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
  tex.bytes = Math.round(w * h * BYTES[fmt] * 4 / 3); tex.acc = src.acc;
  if (tex.acc) mem[tex.acc] += tex.bytes;
  const enc = upEncoder();
  const pass = enc.beginComputePass();
  pass.setPipeline(bcPipe);
  lv.forEach((v, l) => {
    pass.setBindGroup(0, device.createBindGroup({ layout: bcPipe.getBindGroupLayout(0), entries: [
      { binding: 0, resource: src.createView({ baseMipLevel: l, mipLevelCount: 1 }) },
      { binding: 1, resource: { buffer: buf, offset: v.offset, size: v.row * v.by } },
      { binding: 2, resource: { buffer: ubuf, offset: l * 256, size: 16 } }] }));
    pass.dispatchWorkgroups(Math.ceil(v.bx / 8), Math.ceil(v.by / 8));
  });
  pass.end();
  lv.forEach((v, l) => enc.copyBufferToTexture({ buffer: buf, offset: v.offset, bytesPerRow: v.row, rowsPerImage: v.by },
    { texture: tex, mipLevel: l }, [v.bx * 4, v.by * 4]));
  if (readback) {
    const rb = device.createBuffer({ size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    enc.copyBufferToBuffer(buf, 0, rb, 0, size);
    readback.buf = rb; readback.size = size; readback.w = w; readback.h = h; readback.levels = levels;
  }
  afterUpload(() => { releaseBcBuf(buf); releaseBcUbuf(ubuf); });
  dropTexture(src);
  upDone();
  return tex;
}
// Y と UV を圧縮したものに取りかえる（できないときはそのまま）。opfsKey があれば圧縮結果を OPFS へ保存する
function bcYuv(t, opfsKey = null) {
  if (!BC || t.y.width % 4 || t.y.height % 4 || t.uv.width % 4 || t.uv.height % 4) return t;
  const rbY = opfsKey && opfsCache ? {} : null;
  const rbUV = opfsKey && opfsCache ? {} : null;
  const out = { y: bcTexture(t.y, 1, rbY), uv: bcTexture(t.uv, 2, rbUV) };
  if (rbY && rbY.buf && rbUV && rbUV.buf) {
    afterUpload(() => {
      Promise.all([rbY.buf.mapAsync(GPUMapMode.READ), rbUV.buf.mapAsync(GPUMapMode.READ)]).then(() => {
        const yBytes = new Uint8Array(rbY.buf.getMappedRange(0, rbY.size)).slice();
        const uvBytes = new Uint8Array(rbUV.buf.getMappedRange(0, rbUV.size)).slice();
        rbY.buf.unmap(); rbY.buf.destroy();
        rbUV.buf.unmap(); rbUV.buf.destroy();
        opfsCache.put(opfsKey, rbY.w, rbY.h, rbY.levels, rbUV.w, rbUV.h, yBytes, uvBytes);
      }, () => { rbY.buf.destroy(); rbUV.buf.destroy(); });
    });
  }
  return out;
}
// 写真（ImageBitmap か decodeImage の RGBA）を GPU の中で明るさ（Y、r8）と縦横半分の色（UV、rg8）のテクスチャに（今の
// ビューアの gpuPlanes と同じ。UV は RGB の 2 x 2 画素の真ん中を線形補間で引いて平均する）。decodeImage が Y と UV で
// 出したものは planeTextures へ
function yuvTextures(src, acc) {
  if (src.y) return planeTextures(src, acc);
  const [w, h] = imageSize(src);
  const rgb = device.createTexture({ size: [w, h], format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT });
  putImage(src, rgb);
  const y = photoTexture(w, h, 'r8unorm', acc), uv = photoTexture((w + 1) >> 1, (h + 1) >> 1, 'rg8unorm', acc);
  const enc = upEncoder();
  blit(enc, pipeFor('r8unorm', 'fsY'), rgb.createView(), y.tex.createView({ baseMipLevel: 0, mipLevelCount: 1 }));
  blit(enc, pipeFor('rg8unorm', 'fsUV'), rgb.createView(), uv.tex.createView({ baseMipLevel: 0, mipLevelCount: 1 }));
  makeMips(enc, y.tex, y.levels);
  makeMips(enc, uv.tex, uv.levels);
  afterUpload(() => rgb.destroy());
  upDone();
  return bcYuv({ y: y.tex, uv: uv.tex });
}
// 展開したコマ（VideoFrame）から、RGB の画像を作らずに直接 Y と UV のテクスチャに。コマは命令を送ったらすぐ閉じる
// （専用回路のコマを抱えていると、次の展開が詰まる）
function frameTextures(frame, acc, opfsKey = null) {
  try {
    const w = frame.visibleRect.width, h = frame.visibleRect.height;
    const ext = device.importExternalTexture({ source: frame });
    const y = photoTexture(w, h, 'r8unorm', acc), uv = photoTexture((w + 1) >> 1, (h + 1) >> 1, 'rg8unorm', acc);
    const enc = upEncoder();
    for (const [t, entry] of [[y, 'fsY'], [uv, 'fsUV']]) blit(enc, extPipes.get(entry), ext, t.tex.createView({ baseMipLevel: 0, mipLevelCount: 1 }));
    makeMips(enc, y.tex, y.levels);
    makeMips(enc, uv.tex, uv.levels);
    const out = { ...bcYuv({ y: y.tex, uv: uv.tex }, opfsKey), ready: true };
    upDone();
    return out;
  } finally { afterUpload(() => frame.close()); }
}
// 展開したもの（frameTextures の結果、ImageBitmap、CPU の Y と UV）を手放す
function dropFrames(frames) {
  for (const f of frames || []) {
    if (!f) continue;
    if (f.ready) { dropTexture(f.y); dropTexture(f.uv); }
    else if (f.bitmap) f.bitmap.close();
  }
}
// CPU にある Y と UV（hevc.js が読み戻したもの（季節の色のとき）と、decodeImage が開いた JPEG）から
function planeTextures(p, acc) {
  const cw = (p.w + 1) >> 1, ch = (p.h + 1) >> 1;
  const y = photoTexture(p.w, p.h, 'r8unorm', acc), uv = photoTexture(cw, ch, 'rg8unorm', acc);
  putPixels([{ tex: y.tex, data: p.y, w: p.w, h: p.h, bpp: 1 }, { tex: uv.tex, data: p.uv, w: cw, h: ch, bpp: 2 }]);
  const enc = upEncoder();
  makeMips(enc, y.tex, y.levels);
  makeMips(enc, uv.tex, uv.levels);
  upDone();
  return bcYuv({ y: y.tex, uv: uv.tex });
}
const tex1 = (fmt, data) => {
  const t = device.createTexture({ size: [1, 1], format: fmt, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
  device.queue.writeTexture({ texture: t }, new Uint8Array(data), { bytesPerRow: 4 }, [1, 1]);
  return t;
};
const noRoad = tex1('rgba8unorm', [0, 0, 0, 0]);    // 道路の画像がないとき
const noArea = tex1('rgba8unorm', [0, 0, 0, 255]);  // 範囲の画像がないとき（アルファは 255 から競技場を引いたもの）
const noDir = tex1('rgba8unorm', [128, 128, 128, 255]);  // 道路の向きの画像がないとき（向きなし）
const noLight = tex1('r8unorm', [0, 0, 0, 0]);       // 夜の明るさがないとき（昼、北極と南極のふた）
const white = tex1('rgba8unorm', [255, 255, 255, 255]), whiteR = tex1(NIGHT ? 'rg8unorm' : 'r8unorm', [255, 255, 0, 0]);   // 夜は緑も白（ガラスなし）

// ---------------------------------------------------------------- 大気の表と画面ごとの値

const frameMain = device.createBuffer({ size: 368, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
const framePick = device.createBuffer({ size: 368, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
const atmoSampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
const atmoFormat = floatFilter ? 'rgba32float' : 'rgba16float';
let atmoT2 = device.createTexture({ size: [1, 1], format: atmoFormat, usage: GPUTextureUsage.TEXTURE_BINDING });
let atmoT3 = device.createTexture({ size: [1, 1, 1], dimension: '3d', format: atmoFormat, usage: GPUTextureUsage.TEXTURE_BINDING });
const frameEntries = buf => [
  { binding: 0, resource: { buffer: buf } }, { binding: 1, resource: atmoSampler },
  { binding: 2, resource: atmoT2.createView() }, { binding: 3, resource: atmoT3.createView({ dimension: '3d' }) }];
// 雲の影の地図（Beer Shadow Map。gpu-clouds.js の CL_BSM_N 四方。雲がないときは 1 画素）
const bsmTex = device.createTexture({ size: CN ? [512, 512] : [1, 1], format: 'rgba16float',
  usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING });
const frameBind = buf => device.createBindGroup({ layout: frameLayout, entries: [...frameEntries(buf),
  ...lutTex.map((t, i) => ({ binding: 4 + i, resource: t.createView() })), { binding: 6, resource: bsmTex.createView() },
  { binding: 7, resource: sunShadowView }, { binding: 8, resource: sunShadowSamp }] });
const shadowLayout = device.createBindGroupLayout({ entries: [
  { binding: 0, visibility: CS, storageTexture: { access: 'write-only', format: 'rgba16float' } }, ...noiseEntries(CS)] });
const shadowGroup = device.createBindGroup({ layout: shadowLayout, entries: [{ binding: 0, resource: bsmTex.createView() }, ...noiseResources] });
const shadowPipeDesc = CN ? {
  layout: device.createPipelineLayout({ bindGroupLayouts: [shadowLayout, frameLayoutC] }),
  compute: { module: device.createShaderModule({ code: ATMO_BASE_WGSL + CLOUD.shadowCS }), entryPoint: 'cloudShadowMain' } } : null;
// 雲のパイプラインを裏で作る（建物などのパイプラインは、ここまでにできている）
if (CN) {
  Promise.all([clGen.make(), device.createRenderPipelineAsync(cloudPipeDesc),
    ...overPipeDescs.map(d => device.createRenderPipelineAsync(d)), device.createRenderPipelineAsync(cloudCompPipeDesc),
    device.createComputePipelineAsync(shadowPipeDesc)])
    .then(([gen, cp, over1, over2, comp, shadow]) => {
      Object.assign(clGen, gen);
      cloudPipe = cp; overPipes = [over1, over2]; cloudCompPipe = comp; shadowPipe = shadow;
      cloudPipesReady = true; dirty = true;
    })
    .catch(e => console.warn('雲のパイプラインを作れないので、雲を出さない', e));
}
const lutFrameBind = () => device.createBindGroup({ layout: frameLayoutC, entries: frameEntries(frameMain) });
const aerFrameBind = () => device.createBindGroup({ layout: frameLayoutA, entries: [...frameEntries(frameMain),
  { binding: 6, resource: bsmTex.createView() }] });
let groupMain = frameBind(frameMain), groupPick = frameBind(framePick), groupLut = lutFrameBind(), groupAer = aerFrameBind(), atmoReady = false;
// 大気の表ができるまでの時間 [ms] と、どこから来たか（cache・compute。GE.stats の atmo）
const atmoT0 = performance.now();
let atmoInfo = null;
// 大気の表をこのブラウザーに覚えておく（IndexedDB。表は 17 MB ほど）。鍵は計算の設定と、計算に使うファイル
// （atmosphere.js と 2 つの GLSL）の中身の SHA-256 なので、どれかを直せば計算し直す。設定ごと（?light= の光で
// もやの層の上端が変わる）に、新しく使った 4 つまで残す
const atmoCache = (() => {
  const KEEP = 4;
  let dbp = null;
  const db = () => dbp || (dbp = new Promise((ok, ng) => {
    const r = indexedDB.open('flyover-atmosphere', 1);
    // tables: 鍵 -> 表、used: 鍵 -> 最後に使った時刻（古いものを消すのに、大きな表を読まずに済むよう分ける）
    r.onupgradeneeded = () => { r.result.createObjectStore('tables'); r.result.createObjectStore('used'); };
    r.onsuccess = () => ok(r.result); r.onerror = () => ng(r.error);
  }));
  const done = tx => new Promise((ok, ng) => { tx.oncomplete = ok; tx.onerror = tx.onabort = () => ng(tx.error); });
  return {
    async key(params) {
      const files = await Promise.all(['atmosphere.js', 'atmosphere/definitions.glsl', 'atmosphere/functions.glsl']
        .map(u => fetch(u).then(r => { if (!r.ok) throw new Error(u + ' ' + r.status); return r.text(); })));
      const bytes = new TextEncoder().encode(JSON.stringify(params) + '\0' + files.join('\0'));
      return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), b => b.toString(16).padStart(2, '0')).join('');
    },
    async get(key) {
      const tx = (await db()).transaction(['tables', 'used'], 'readwrite');
      let v = null;
      tx.objectStore('tables').get(key).onsuccess = e => {
        v = e.target.result || null;
        if (v) tx.objectStore('used').put(Date.now(), key);
      };
      await done(tx);
      return v;
    },
    async put(key, v) {
      try {
        const tx = (await db()).transaction(['tables', 'used'], 'readwrite');
        const tables = tx.objectStore('tables'), used = tx.objectStore('used');
        tables.put(v, key);
        used.put(Date.now(), key);
        const seen = [];
        used.openCursor().onsuccess = e => {
          const c = e.target.result;
          if (c) { seen.push([c.key, c.key === key ? Infinity : c.value]); c.continue(); return; }
          for (const [k] of seen.sort((a, b) => b[1] - a[1]).slice(KEEP)) { tables.delete(k); used.delete(k); }
        };
        await done(tx);
      } catch (e) { console.warn('大気の表を保存できない:', e); }
    },
  };
})();
// 前もって計算する表は、今のビューアのワーカーで（WebGL2 で数秒）。float32 の補間ができないときは使わない。
// 計算した表はこのブラウザーの IndexedDB に覚えておき、次からはそれを使う（atmoCache）
if (ATMOSPHERE && floatFilter) {
  const params = { haze: ATMO.haze, strat: num('strat', 1), mixTop: MIX_TOP };
  const use = (data, from) => {
    atmoInfo = { from, ms: Math.round(performance.now() - atmoT0) };
    const tex = (w, h, d, pixels) => {
      const t = device.createTexture({ size: [w, h, d], dimension: d > 1 ? '3d' : '2d', format: 'rgba32float',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
      device.queue.writeTexture({ texture: t }, pixels, { bytesPerRow: w * 16, rowsPerImage: h }, [w, h, d]);
      return t;
    };
    atmoT2 = tex(256, 64, 1, data.transmittance); atmoT3 = tex(256, 128, 32, data.scattering);
    if (light && light.sun && !light.check) Object.assign(lightNow, SUNLIGHT.light(data, light.sun[1]));
    groupMain = frameBind(frameMain); groupPick = frameBind(framePick); groupLut = lutFrameBind(); groupAer = aerFrameBind();
    atmoReady = true; dirty = true;
  };
  const compute = key => {
    const worker = new Worker('atmosphere.js');
    worker.onmessage = ({ data }) => {
      worker.terminate();
      if (!data.ok) { console.warn('大気を計算できない:', data.error); return; }
      use(data, 'compute');
      if (key) atmoCache.put(key, { transmittance: data.transmittance, scattering: data.scattering, irradiance: data.irradiance });
    };
    worker.postMessage(params);
  };
  atmoCache.key(params).then(key => atmoCache.get(key).then(hit => hit ? use(hit, 'cache') : compute(key)))
    .catch(e => { console.warn('大気の表の保存を使えない:', e); compute(null); });
}
let waveTimeNow = 0;
const IDENTITY = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
// 画面ごとの値: カメラは真下の楕円体からの高さで大気の球（半径 6360 km）の上に置く（今のビューアと同じ）
function frameData(vp, pickM) {
  const { east, north, up } = enu(cam.pos), h = Math.max(geodetic(cam.pos)[2], 1) / 1000;
  const [az, el] = atmoSun.map(d => d * RAD);
  const sun = norm(add(add(mul(east, Math.sin(az) * Math.cos(el)), mul(north, Math.cos(az) * Math.cos(el))), mul(up, Math.sin(el))));
  const mode = !atmoReady ? 0 : look === 'apple' ? 1 : 2;
  const f = frameData._f || (frameData._f = new Float32Array(92));
  f.fill(0);
  // 夜は空とかすみの明るさを落とす（沈んだ太陽の残りの光で空が灰色や橙にならないよう、ほぼ黒に）
  // sun.w: かすみの表の一番遠い距離 [m]（見える地平線まで + 200 km。山や雲の分）。カメラが 30 km より高いときは 0 で、
  // 表を使わず頂点ごとに計算する（大気の外からだと、大気に入る所でかすみが急に変わり、表では縞になる。高い所から
  // 見るときは頂点が少ない）
  const far = h < 30 ? Math.sqrt(h * 1000 * (2 * 6371000 + h * 1000)) + 200000 : 0;
  // かすみの強さはカメラの高さで変える（gpu-day-look.js の dayAerial。かすみをかけない apple 専用のページでは使わない）
  const [aerFar, aerNear, aerKm] = DAY_LOOK ? dayAerial(h, ATMO, AERIAL_EXPLICIT) : [ATMO.aerial, ATMO.aerialNear, ATMO.aerialKm];
  f.set([...mul(up, 6360 + h), mode, ...sun, far, ...ATMO.balance, ATMO.exposure * (NIGHTLIKE ? 1 + (0.15 - 1) * DUSK_K : 1), aerFar, aerNear, aerKm, ATMO.grey]);
  f.set(mat4inv(vp), 16);
  f.set(pickM || IDENTITY, 32);
  f.set([...cam.pos, 0], 48);
  if (lightNow) f.set([...lightNow.sunColor, light.sun ? Math.max(Math.sin(light.sun[1] * RAD), 0) : 0, ...lightNow.sky, light.check ? 0 : 1], 52);
  const grid = cam.pos.map(v => Math.round(v / 20000) * 20000);
  // ngrid.w: 車の光を動かす時刻 [秒]（10 分で 1 周）か、?waveAnim=1 の水面の波の時刻 [秒]（1 時間で 1 周）
  // nup.w: 雲を出すか（1 か 0。0 なら地面の雲の影もなし）
  waveTimeNow = NIGHT && TRAFFIC ? (performance.now() / 1000) % 600 : waveAnim() ? (performance.now() / 1000) % 3600 : 0;
  f.set([...sub(cam.pos, grid), waveTimeNow, ...norm(grid), CN && cloudsOn && cloudReady ? 1 : 0], 60);
  // 雲の影の地図の真ん中（カメラの位置を 1 km ごとに丸めた点）
  f.set([...sub(cam.pos, shadowAnchor()), 0], 68);
  // 建物の影の地図（prepare の sunShadowFit で決める。まだなければ、どこも地図の外になる行列）
  f.set(sunShadow.m || SHADOW_NONE, 72);
  // sunP.y: カメラのまわりの夜の明るさ（cityGlow）、z: 雲の底を照らす街明かりの強さ（夜だけ）
  f.set([sunShadow.texel, NIGHT ? cityGlow : 0, NIGHT ? CITY_CLOUD : 0, 0], 88);
  return f;
}

// ---------------------------------------------------------------- 地形

// 地理座標のタイル（レベル L は東西 2^(L+1)、南北 2^L 枚）。65 x 65 の楕円体高で、北西の角から行ごとに東へ
const TERRAIN_MAX = 13;
const geoTiles = new Map(), geoData = new Map();
function geoTile(L, x, y) {
  const k = L + '/' + x + '/' + y;
  if (!geoTiles.has(k)) {
    geoTiles.set(k, fetch(`${hostBase(x + y + L)}/api/terrain/${L}/${x}/${y}.bin?v=2`)
      .then(r => r.ok ? r.arrayBuffer() : null).then(b => b && new Float32Array(b)).catch(() => null)
      .then(a => { if (a) geoData.set(k, a); return a; }));
  }
  return geoTiles.get(k);
}
function sampleHeight(a, L, x, y, lat, lon) {      // 度
  const size = 180 / (1 << L);
  const fx = clamp(((lon + 180) / size - x) * 64, 0, 64), fy = clamp(((90 - lat) / size - y) * 64, 0, 64);
  const x0 = Math.min(Math.floor(fx), 63), y0 = Math.min(Math.floor(fy), 63), tx = fx - x0, ty = fy - y0;
  const h = (i, j) => a[j * 65 + i];
  return (h(x0, y0) * (1 - tx) + h(x0 + 1, y0) * tx) * (1 - ty) + (h(x0, y0 + 1) * (1 - tx) + h(x0 + 1, y0 + 1) * tx) * ty;
}
// 手元にあるいちばん細かい地形の、その地点の楕円体高（度で）。なければ undefined
function heightAt(lat, lon) {
  for (let L = TERRAIN_MAX; L >= 0; L--) {
    const size = 180 / (1 << L), x = Math.floor((lon + 180) / size), y = Math.floor((90 - lat) / size);
    const a = geoData.get(L + '/' + x + '/' + y);
    if (a) return sampleHeight(a, L, x, y, lat, lon);
  }
  return undefined;
}

// ---------------------------------------------------------------- 地面のタイル

const MAX_Z = 20, N = 33;
const indices = (() => {
  const out = [];
  const g = (i, j) => j * N + i;
  for (let j = 0; j < N - 1; j++) for (let i = 0; i < N - 1; i++) out.push(g(i, j), g(i + 1, j), g(i, j + 1), g(i + 1, j), g(i + 1, j + 1), g(i, j + 1));
  // 継ぎ目の隙間を隠す縁: 北・南・西・東の辺の順に、格子の頂点 N 個と、その真下に垂らした頂点 N 個
  const edges = [i => g(i, 0), i => g(i, N - 1), j => g(0, j), j => g(N - 1, j)];
  edges.forEach((e, k) => {
    const base = N * N + k * N;
    for (let i = 0; i < N - 1; i++) out.push(e(i), e(i + 1), base + i, e(i + 1), base + i + 1, base + i);
  });
  return new Uint16Array(out);
})();
const indexBuffer = device.createBuffer({ size: indices.byteLength, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST });
device.queue.writeBuffer(indexBuffer, 0, indices);
const MAX_DRAW = 4096, U_STRIDE = 256;
const uniformBuffer = device.createBuffer({ size: MAX_DRAW * U_STRIDE, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
const uniformData = new Float32Array(MAX_DRAW * U_STRIDE / 4);

const heightRange = new Map();          // タイル -> 読んだときの楕円体高の範囲（捨てても覚えておく）
let rangeGen = 0;                         // heightRange が増えるたびに 1 増やす（増えていなければ bounds() は探し直さない）
const UNKNOWN_RANGE = [-100, 9000];
class Tile {
  constructor(z, x, y, parent) {
    this.z = z; this.x = x; this.y = y; this.parent = parent; this.key = z + '/' + x + '/' + y;
    this.state = 'none'; this.kids = null; this.used = 0; this.wantedAt = 0; this.abort = null;
    const n = 2 ** z;
    this.lonW = x / n * 360 - 180; this.lonE = (x + 1) / n * 360 - 180;
    this.latN = mercLat(y, n); this.latS = mercLat(y + 1, n);
    const pts = [];
    for (const la of [this.latN, (this.latN + this.latS) / 2, this.latS])
      for (const lo of [this.lonW, (this.lonW + this.lonE) / 2, this.lonE]) pts.push(ecef(la * RAD, lo * RAD, 0));
    this.corners = pts;
    this.width = len(sub(pts[3], pts[5]));
    this._range = null;
    this.bounds();
  }
  // 見えるかどうかと細かくするかどうかに使う球。高さの範囲は、このタイルか、いちばん近い親の読んだときの範囲。
  // 覚えた範囲は捨てても戻らないので、読んだ・捨てたで判断が行ったり来たりしない
  bounds() {
    if (this._gen === rangeGen) return;
    this._gen = rangeGen;
    let t = this, r;
    while (t && !(r = heightRange.get(t.key))) t = t.parent;
    r = r || UNKNOWN_RANGE;
    if (r === this._range) return;
    this._range = r;
    const pts = [];
    for (const la of [this.latN, (this.latN + this.latS) / 2, this.latS])
      for (const lo of [this.lonW, (this.lonW + this.lonE) / 2, this.lonE])
        for (const h of r) pts.push(ecef(la * RAD, lo * RAD, h));
    this.center = mul(pts.reduce(add), 1 / pts.length);
    this.radius = Math.max(...pts.map(p => len(sub(p, this.center))));
  }
  children() {
    if (!this.kids) {
      this.kids = [];
      for (let j = 0; j < 2; j++) for (let i = 0; i < 2; i++) this.kids.push(new Tile(this.z + 1, this.x * 2 + i, this.y * 2 + j, this));
    }
    return this.kids;
  }
}
const roots = [];
for (let y = 0; y < 2; y++) for (let x = 0; x < 2; x++) roots.push(new Tile(1, x, y, null));
// 読み込んだ地面のタイルは groundUploads に並べ、1 コマに GROUND_UPLOADS_PER_FRAME 枚まで GPU に載せる（一度に
// たくさん届いても、1 コマが重くならないように）
const MAX_ACTIVE = 32, GROUND_UPLOADS_PER_FRAME = 8;
let active = 0, loadedCount = 0;
const groundUploads = [];
async function load(t) {
  t.state = 'loading'; active++;
  const ac = t.abort = new AbortController();
  try {
    const n = 2 ** t.z;
    // 夜景では、遠くの地面の街明かり用に夜の明るさも取る（取れなければなし）
    const lightsP = NIGHT ? fetch(`${hostBase(t.x + t.y + t.z)}/api/lights/${t.z}/${t.x}/${t.y}.png`, { signal: ac.signal })
      .then(r => r.ok ? r.arrayBuffer() : null).then(b => b && decodeImage(new Uint8Array(b), 'image/png', false)).catch(() => null) : null;
    const img = fetch(`${hostBase(t.x + t.y + t.z)}/api/sat/${t.z}/${t.x}/${t.y}.jpg`, { signal: ac.signal })
      .then(async r => {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return decodeImage(await r.arrayBuffer(), (r.headers.get('content-type') || 'image/jpeg').split(';')[0], true);
      });
    // 地形: 東西の幅が同じ地理座標のタイル（ズーム z ならレベル z - 1）。南北は 1〜2 枚にかかる。ズーム 5 以下は
    // サーバーが地形を入れない（ジオイドだけ）ので、楕円体のまま
    const L = Math.min(t.z - 1, TERRAIN_MAX);
    const size = 180 / (1 << L), gx = Math.floor((t.lonW + 180) / size + 1e-9);
    const gy0 = Math.max(0, Math.floor((90 - t.latN) / size)), gy1 = Math.min((1 << L) - 1, Math.floor((90 - t.latS) / size - 1e-9));
    const useTerrain = t.z >= 6;
    const geo = useTerrain ? await Promise.all(Array.from({ length: gy1 - gy0 + 1 }, (_, k) => geoTile(L, gx, gy0 + k))) : [];
    const verts = new Float32Array((N * N + 4 * N) * 5);
    const P = [], UV = [];
    for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
      const u = i / (N - 1), v = j / (N - 1);
      const lon = t.lonW + (t.lonE - t.lonW) * u, lat = mercLat(t.y + v, n);
      let h = 0;
      if (useTerrain) {
        const gy = Math.min(Math.max(Math.floor((90 - lat) / size), gy0), gy1);
        const a = geo[gy - gy0];
        if (a) h = sampleHeight(a, L, gx, gy, lat, lon);
      }
      P.push(ecef(lat * RAD, lon * RAD, h)); UV.push([u, v]);
    }
    const center = mul(P.reduce(add), 1 / P.length);
    if (useTerrain) {
      const hs = P.map(p => geodetic(p)[2]);
      heightRange.set(t.key, [Math.min(...hs) - 50, Math.max(...hs) + 50]);
    } else heightRange.set(t.key, UNKNOWN_RANGE);
    rangeGen++;
    const skirt = t.width * 0.02 + 30;
    const put = (k, p, uv) => { const d = sub(p, center); verts.set([d[0], d[1], d[2], uv[0], uv[1]], k * 5); };
    P.forEach((p, k) => put(k, p, UV[k]));
    const edges = [i => i, i => (N - 1) * N + i, j => j * N, j => j * N + N - 1];
    edges.forEach((e, k) => { for (let i = 0; i < N; i++) { const p = P[e(i)]; put(N * N + k * N + i, sub(p, mul(norm(p), skirt)), UV[e(i)]); } });
    groundUploads.push({ t, verts, center, image: await img, lights: lightsP && await lightsP });
  } catch (e) {
    t.state = e.name === 'AbortError' ? 'none' : 'failed';
  } finally {
    active--; t.abort = null; dirty = true; selStale = true;
  }
}
function groundUpload({ t, verts, center, image, lights }) {
  // 書き込める状態で作って詰める（queue.writeBuffer は、描いている最中だと長く待たされることがある）
  const vbuf = device.createBuffer({ size: verts.byteLength, usage: GPUBufferUsage.VERTEX, mappedAtCreation: true });
  new Float32Array(vbuf.getMappedRange()).set(verts);
  vbuf.unmap();
  const tex = yuvTextures(image, 'ground');
  t.lightTex = lights ? bitmapTexture(lights, 'ground', 'r8unorm') : null;
  t.vbuf = vbuf; t.tex = tex; t.meshCenter = center;
  t.bind = device.createBindGroup({ layout: groundLayout, entries: [
    { binding: 0, resource: { buffer: uniformBuffer, size: 96 } },
    { binding: 1, resource: linear }, { binding: 2, resource: tex.y.createView() }, { binding: 3, resource: tex.uv.createView() },
    { binding: 4, resource: (t.lightTex || noLight).createView() }] });
  t.state = 'ready'; loadedCount++;
}
function unload(t) {
  t.vbuf.destroy(); dropTexture(t.tex.y); dropTexture(t.tex.uv);
  if (t.lightTex) dropTexture(t.lightTex);
  t.vbuf = t.tex = t.bind = t.lightTex = null; t.state = 'none'; loadedCount--;
}
// 北極と南極のふた（Web メルカトルの範囲の外。今のビューアと同じく、地球儀の下地の色）
const caps = [1, -1].map(sgn => {
  const SEG = 64, RINGS = 4, edge = mercLat(0, 1);   // 85.05°
  const pole = ecef(sgn * 90 * RAD, 0, 0), P = [pole];
  for (let r = 1; r <= RINGS; r++) {
    const lat = sgn * (90 - (90 - edge) * r / RINGS);
    for (let s = 0; s <= SEG; s++) P.push(ecef(lat * RAD, (s / SEG * 360 - 180) * RAD, 0));
  }
  const verts = new Float32Array(P.length * 5);
  P.forEach((p, k) => { const d = sub(p, pole); verts.set([d[0], d[1], d[2], 0.5, 0.5], k * 5); });
  const idx = [];
  for (let s = 0; s < SEG; s++) idx.push(0, 1 + s, 2 + s);
  for (let r = 1; r < RINGS; r++) {
    const a = 1 + (r - 1) * (SEG + 1), b = 1 + r * (SEG + 1);
    for (let s = 0; s < SEG; s++) idx.push(a + s, b + s, a + s + 1, a + s + 1, b + s, b + s + 1);
  }
  const vbuf = device.createBuffer({ size: verts.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
  device.queue.writeBuffer(vbuf, 0, verts);
  const ia = new Uint16Array(idx.length + (idx.length & 1));      // 書き込む長さを 4 バイトの倍数に
  ia.set(idx);
  const ibuf = device.createBuffer({ size: ia.byteLength, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST });
  device.queue.writeBuffer(ibuf, 0, ia);
  const c = [0x0b, 0x1a, 0x2e].map(v => v / 255), Y = c[0] * 0.299 + c[1] * 0.587 + c[2] * 0.114;
  const yT = tex1('r8unorm', [Math.round(Y * 255), 0, 0, 0]);
  const uvT = tex1('rg8unorm', [Math.round((c[2] - Y) / 1.772 * 255 + 128), Math.round((c[0] - Y) / 1.402 * 255 + 128), 0, 0]);
  const bind = device.createBindGroup({ layout: groundLayout, entries: [
    { binding: 0, resource: { buffer: uniformBuffer, size: 96 } },
    { binding: 1, resource: linear }, { binding: 2, resource: yT.createView() }, { binding: 3, resource: uvT.createView() },
    { binding: 4, resource: noLight.createView() }] });
  return { cap: true, meshCenter: pole, vbuf, ibuf, count: idx.length, bind };
});

function frustumPlanes(vp) {
  const row = r => [vp[r], vp[4 + r], vp[8 + r], vp[12 + r]];
  const r0 = row(0), r1 = row(1), r2 = row(2), r3 = row(3);
  return [r3.map((v, i) => v + r0[i]), r3.map((v, i) => v - r0[i]), r3.map((v, i) => v + r1[i]),
    r3.map((v, i) => v - r1[i]), r3.map((v, i) => v - r2[i])].map(p => { const l = Math.hypot(p[0], p[1], p[2]); return p.map(v => v / l); });
}
const sphereOut = (planes, c, r) => planes.some(p => p[0] * c[0] + p[1] * c[1] + p[2] * c[2] + p[3] < -r);

// 地面のタイルの選び方: 画面で REFINE_PX より大きく見えるものは子に分け、目的の細かさのタイルを直接読む。届くまでは
// 手元の細かいタイル（2 段下まで）か、手元のいちばん近い親で埋める（親はステンシルで、届いたタイルの描いていない画素
// だけ）。代わりの親が 4 段以上粗ければ、3 段上の親も読む。そのコマで使わなかったタイルはすぐに捨てる
const REFINE_PX = 256;
let frame = 0;
function selectGround(vp, H, aspect) {
  frame++;
  const draw = [], wantLoad = [], parents = new Set(), now = performance.now();
  const camPos = cam.pos, k = H / (2 * Math.tan(fovy(aspect) / 2));
  const planes = frustumPlanes(vp), camR = len(camPos);
  const hz = Math.sqrt(Math.max(camR * camR - A * A, 0));
  const isVisible = t => {
    t.bounds();
    if (sphereOut(planes, sub(t.center, camPos), t.radius)) return false;
    if (t.z >= 4) {         // 地平線の向こう
      if (!t.corners.some(p => len(sub(p, camPos)) < hz + t.radius * 0.5 + 2000 || dot(norm(p), sub(camPos, p)) > 0)) return false;
    }
    return true;
  };
  const visible = t => {    // 1 回の選び方で同じタイルを何度も聞くので、覚えておく
    if (t.visFrame !== frame) { t.visFrame = frame; t.gvis = isVisible(t); }
    return t.gvis;
  };
  const px = t => t.width * k / Math.max(1, len(sub(t.center, camPos)) - t.width * 0.71);
  const FULL = [0, 0, 1, 1];
  const covered = (t, d) => t.state === 'ready' || (d > 0 && !!t.kids && t.kids.every(c => !visible(c) || covered(c, d - 1)));
  const drawCovered = (t, d) => {
    if (t.state === 'ready') { t.used = frame; draw.push({ t, rect: FULL, fallback: false }); return; }
    for (const c of t.kids) if (visible(c)) drawCovered(c, d - 1);
  };
  const want = t => { t.used = frame; t.wantedAt = now; if (t.state === 'none') wantLoad.push(t); };
  const visit = t => {
    t.seen = frame;
    if (!visible(t)) return;
    if (t.z < MAX_Z && px(t) > REFINE_PX) { for (const c of t.children()) visit(c); return; }
    want(t);
    if (t.state === 'ready') { draw.push({ t, rect: FULL, fallback: false }); return; }
    if (covered(t, 2)) { drawCovered(t, 2); return; }
    let a = t.parent;
    while (a && a.state !== 'ready') a = a.parent;
    if (a) { a.used = frame; parents.add(a); }
    if (!a || t.z - a.z > 3) {
      let m = t;
      for (let i = 0; i < 3 && m.parent; i++) m = m.parent;
      want(m);
    }
  };
  for (const r of roots) want(r);
  for (const r of roots) visit(r);
  const dirC = cam.dir;
  // カメラに近いものから（画面の中央から離れるほど、距離を最大 1.8 倍ほどに見て後回しに）。?loadorder=center で前の
  // 画面の中央に近いものから
  const groundKey = t => {
    const v = sub(t.center, camPos), d = len(v), a = Math.acos(clamp(dot(v, dirC) / Math.max(d, 1e-6), -1, 1));
    return LOAD_CENTER ? -Math.cos(a) : d * (1 + a);
  };
  wantLoad.sort((a, b) => {
    if ((a.z === 1) !== (b.z === 1)) return a.z === 1 ? -1 : 1;
    return groundKey(a) - groundKey(b);
  });
  for (const t of wantLoad) { if (active >= MAX_ACTIVE) break; if (t.state === 'none') load(t); }
  for (const t of parents) draw.push({ t, rect: FULL, fallback: true });
  for (const c of caps) draw.push({ t: c, rect: FULL, fallback: false });
  // 捨てる: そのコマで使わなかったもの（ズーム 1 の 4 枚は残す）。読みかけは 4 秒要らなければ取りやめる
  const prune = t => {
    if (!t.kids) return;
    for (const c of t.kids) {
      prune(c);
      if (c.state === 'ready' && c.used !== frame) unload(c);
      else if (c.state === 'loading' && c.abort && now - c.wantedAt > 4000) c.abort.abort();
    }
    // 子がどれも空なら子を消す。ただしこのコマで見たタイルの子は残す（次のコマですぐ作り直すことになる）
    if (t.seen !== frame && t.kids.every(c => c.state === 'none' && !c.kids)) t.kids = null;
  };
  for (const r of roots) prune(r);
  return draw;
}

// ---------------------------------------------------------------- Flyover の 3D の建物

const FLY = { min: cfg.minZoom, max: cfg.maxZoom };
const SHOW_PX = 175 / devicePixelRatio;
const FLY_REFINE_PX = (Number(params.get('lodpx')) || 520) / devicePixelRatio;   // CSS px（?lodpx= で変えられる）
const FLY_ACTIVE = 48, KEEP_MS = 5000, MAX_MODELS = 150, UPLOADS_PER_FRAME = 4;
// カメラが止まっている間は、1 コマに UPLOADS_STILL まで載せる（コマが重くなっても目立たない。展開を同時にするようにしたら、
// 載せるのを待つようになった）。?upstill= で変えられる（4 で前と同じ）
const UPLOADS_STILL = Math.max(1, Math.round(Number(params.get('upstill')) || 16));
// ?raw=1: Flyover のタイルを、サーバーで glb にせず、Apple から受け取ったまま（/api/r3d/、/api/c3m/）受け取って、
// ブラウザの作業用のスレッド（c3m.js と r3d.js）で読み解く。--r3d のサーバーなら新しい Flyover（R3D。ないタイルと
// 読めないタイルは古い Flyover）、そうでなければ古い Flyover（C3M）。?c3m=1 はいつも古い Flyover。画像は HEVC のまま
// GPU で展開する。HEVC を GPU で展開できないときはふだんの glb。?light= のときは、R3D の日の当たり方とガラスの地図
// （白黒の HEVC で、ブラウザでは展開できない）だけを、サーバーで JPEG にして付けてもらう（/api/r3d/?shade=1）
const RAW_WANT = params.get('c3m') === '1' ? 'c3m' : params.get('raw') === '1' ? (cfg.r3d ? 'r3d' : 'c3m') : null;
// HEVC のまま受け取って GPU の専用回路で展開する（できないときと ?hevc=0 のときは JPEG）
let hevc = (cfg.r3d || RAW_WANT) && typeof VideoDecoder !== 'undefined' && params.get('hevc') !== '0'
  && (await VideoDecoder.isConfigSupported({ codec: 'hvc1.3.E.L120.B0', hardwareAcceleration: 'prefer-hardware' })
    .catch(() => ({}))).supported === true;
const RAW = RAW_WANT && hevc ? RAW_WANT : null;
if (RAW_WANT && !RAW) console.warn('HEVC を GPU で展開できないので、ふだんの glb で読み込む');
const C3M_WORKERS = RAW ? Array.from({ length: 2 }, () => ({ worker: new Worker('c3m.js'), jobs: new Map() })) : [];
let c3mId = 0;
for (const w of C3M_WORKERS) {
  w.worker.onmessage = ({ data }) => {
    const job = w.jobs.get(data.id);
    w.jobs.delete(data.id);
    for (const m of data.warnings || []) console.warn(job.kind.toUpperCase(), job.key, m);
    if (data.error) job.reject(new Error(data.error)); else job.resolve(data);
  };
  // スレッドごと落ちたら、待っているものを全部失敗にする（読み込み中のまま残らないよう）。スレッドは作り直す
  w.worker.onerror = e => {
    for (const job of w.jobs.values()) job.reject(new Error('c3m.js: ' + (e.message || 'エラー')));
    w.jobs.clear();
    w.worker.terminate();
    const onmessage = w.worker.onmessage, onerror = w.worker.onerror;
    w.worker = new Worker('c3m.js');
    Object.assign(w.worker, { onmessage, onerror });
  };
}
const rawDecode = (key, kind, raw) => new Promise((resolve, reject) => {
  const w = C3M_WORKERS.reduce((a, b) => (b.jobs.size < a.jobs.size ? b : a));
  const id = ++c3mId;
  w.jobs.set(id, { key, kind, resolve, reject });
  w.worker.postMessage({ id, raw, kind }, [raw]);
});
// そのまま受け取って読み解いたタイルの glb（Uint8Array）。データがなければ null。R3D がないか読めなければ C3M にする
async function rawTile(t, signal) {
  for (const kind of RAW === 'r3d' ? ['r3d', 'c3m'] : ['c3m']) {
    const q = kind === 'r3d' && light ? '?shade=1' + (NIGHT ? '&night=1' : '') : '';
    const r = await fetch(`${hostBase(t.x + t.y + 1)}/api/${kind}/${t.z}/${t.x}/${t.y}.bin${q}`, { signal });
    if (r.status === 204) continue;
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const d = await rawDecode(t.key, kind, await r.arrayBuffer());
    if (signal.aborted) throw new DOMException('要らなくなった', 'AbortError');
    if (d.fallback) continue;
    return d.empty ? null : d.glb;
  }
  return null;
}
// 展開は、カメラを動かしている間は 1 つずつ（同時にいくつも展開すると GPU の側が詰まり、画面が 100 ms 単位で止まる）。
// 止まっている間は、画面が止まっても目立たないので HEVC_WORKERS 個（既定 3）で同時に展開し、細かいタイルを早く出す
// （ページを開いたときに、近くの細かいタイルが揃うのが 0.5 秒ほど早くなる）。?hevcw= で数を変えられる（1 で前と同じ）
const HEVC_WORKERS = Math.max(1, Math.round(Number(params.get('hevcw')) || 3));
const hevcWorkers = hevc ? Array.from({ length: HEVC_WORKERS }, () => ({ worker: new Worker('hevc.js'), jobs: new Map() })) : [];
const hevcPending = [];
// コマをそのまま受け取るか（?hevcframe=0 で前と同じく RGB の画像で受け取る）
const HEVC_FRAME = params.get('hevcframe') !== '0';
// 前のタイルの展開を待たずに次のタイルを展開器に入れ、flush は待つものがなくなったときだけ（hevc.js の stream）。
// 1 つの展開器に同時に頼むタイルの数は HEVC_DEPTH まで（?hevcdepth=）。?hevcbatch=0 で前と同じく 1 枚ずつ flush
const HEVC_BATCH = params.get('hevcbatch') !== '0' && HEVC_FRAME && season === undefined;
const HEVC_DEPTH = HEVC_BATCH ? Math.max(1, Number(params.get('hevcdepth')) || 2) : 1;
let hevcId = 0;
// 展開にかかった時間（調べる用。GE.stats の hevcDecode）: タイルの数、画像の数、頼んでから全部届くまでの時間の合計、
// 最初に頼んでから最後に届くまで [ms]
const hevcStat = { tiles: 0, images: 0, ms: 0, first: 0, last: 0 };
// 展開は、コマを Y と UV にするパイプライン（upReady）ができる前から始める（専用回路の立ち上げに 0.25 秒ほどかかる。
// 前はパイプラインができてから頼み、最初のコマが出てくるまでさらに待っていた）。できるまでに届いたものは hevcEarly に
// 取っておき、できたら順に処理する。終わったことも取っておくので、それまでに頼むのは 1 つの展開器に HEVC_DEPTH 個まで
// （抱えるコマは多くてもその分だけ）
const hevcEarly = [];
for (const w of hevcWorkers) w.worker.onmessage = ({ data }) => {
  if (!upReady) { hevcEarly.push([w, data]); return; }
  hevcMsg(w, data);
};
upReadyP.then(() => { for (const [w, data] of hevcEarly.splice(0)) hevcMsg(w, data); hevcNext(); });
function hevcMsg(w, data) {
  const job = w.jobs.get(data.id);
  if (!job) { if (data.frame) data.frame.close(); return; }
  if (data.frame) {             // 1 枚ずつ届くコマは、すぐ GPU で Y と UV にする
    try { job.parts[data.part] = frameTextures(data.frame, 'fly', job.keys && job.keys[data.part]); } catch (e) { job.partError = e; }
    return;
  }
  w.jobs.delete(data.id);
  if (!data.error) {
    const now = performance.now();
    hevcStat.tiles++; hevcStat.images += data.out.length; hevcStat.ms += now - job.sent; hevcStat.last = now;
  }
  const err = data.error ? new Error(data.error) : job.partError;
  if (err) { dropFrames(job.parts); job.reject(err); }
  else job.resolve(data.out.map(o => o.part !== undefined ? job.parts[o.part] : o));
  hevcNext();
}
function hevcNext() {
  const now = performance.now();
  for (let i = hevcPending.length - 1; i >= 0; i--) {     // しばらく（4 秒）要らなかったものは展開しない
    if (now - hevcPending[i].t.wantedAt > 4000) hevcPending.splice(i, 1)[0].reject(new DOMException('要らなくなった', 'AbortError'));
  }
  const rank = ({ t }) => (t.vis && t.wanted === fframe ? 0 : 1e9) + t.pri;
  // 動かしている間（止まって STILL_MS たっていない）は 1 つ目の展開器だけに頼む。止まったら、次に展開が終わったときか
  // 次に頼まれたときに、ほかの展開器にも頼む
  const still = now - movedAt >= STILL_MS;
  for (const w of still ? hevcWorkers : hevcWorkers.slice(0, 1)) {
    while (w.jobs.size < HEVC_DEPTH && hevcPending.length) {
      let best = 0;
      for (let i = 1; i < hevcPending.length; i++) if (rank(hevcPending[i]) < rank(hevcPending[best])) best = i;
      const job = hevcPending.splice(best, 1)[0], id = ++hevcId;
      job.parts = []; job.sent = now;
      if (!hevcStat.first) hevcStat.first = now;
      w.jobs.set(id, job);
      // 季節の色では、写真の色を CPU で見る（gpu-season.js）ので、Y と UV を読み戻す
      w.worker.postMessage({ id, images: job.images, gpu: season !== undefined ? false : HEVC_FRAME ? 'frame' : true, batch: HEVC_BATCH });
    }
  }
}
// keys: 画像ごとの OPFS の鍵（あれば、BC に圧縮したものを OPFS に覚えておき、次に開いたときは展開しない）
const hevcDecode = (t, images, keys = null) => new Promise((resolve, reject) => { hevcPending.push({ t, images, keys, resolve, reject }); hevcNext(); });
// HEVC を展開できなかったタイルは、そのタイルだけ JPEG で取り直す（GPU の専用回路は、横長の小さい画像（384 x 96 や
// 480 x 128）を展開できないことがある。その 1 枚のためにページ全体を JPEG にすると、ほかのタイルまで遅くなる）。
// 1 つも展開できないまま HEVC_GIVE_UP 個のタイルで失敗したら、専用回路が使えないとみなして以後はすべて JPEG にする
const HEVC_GIVE_UP = 4;
let hevcFails = 0;

const flySphere = new Map();      // タイル -> 読んだときの建物の範囲の球（捨てても覚えておく）
class FTile {
  constructor(z, x, y, parent) {
    this.z = z; this.x = x; this.y = y; this.parent = parent; this.key = z + '/' + x + '/' + y;
    const n = 2 ** z;
    this.lonW = x / n * 360 - 180; this.lonE = (x + 1) / n * 360 - 180;
    this.latN = mercLat(y, n); this.latS = mercLat(y + 1, n);
    const latC = mercLat(y + 0.5, n), lonC = (this.lonW + this.lonE) / 2;
    this.width = (this.lonE - this.lonW) * RAD * A * Math.cos(latC * RAD);
    this.ground = ecef(latC * RAD, lonC * RAD, 0);
    const { east, north, up } = enu(this.ground);
    this.east = east; this.north = north; this.up = up;
    this.half = Math.hypot(this.width, (this.latN - this.latS) * RAD * A) / 2;
    this._range = null; this._sphere = null;
    this.state = 'none'; this.model = null; this.kids = null; this.abort = null;
    this.used = 0; this.usedAt = 0; this.wanted = 0; this.wantedAt = 0; this.pri = Infinity; this.failedAt = 0;
    this.sun0 = [0, 0, 0, 0];
  }
  // 見えるかどうかを調べる球。読んだことがあればそのときの建物の範囲、なければ同じ位置の地面のタイルで覚えた高さの
  // 範囲に建物の高さ（600 m）を足したもの。捨てても戻らないので、判断が行ったり来たりしない
  sphere() {
    const known = flySphere.get(this.key);
    if (known) return known;
    let z = this.z, x = this.x, y = this.y, r;
    while (z >= 1 && !(r = heightRange.get(z + '/' + x + '/' + y))) { z--; x >>= 1; y >>= 1; }
    r = r || UNKNOWN_RANGE;
    if (r !== this._range) {
      this._range = r;
      const lo = r[0], hi = r[1] + 600;
      this._sphere = { c: add(this.ground, mul(this.up, (lo + hi) / 2)), r: Math.hypot(this.half, (hi - lo) / 2) };
    }
    return this._sphere;
  }
  children() {
    if (!this.kids) {
      this.kids = [];
      for (let j = 0; j < 2; j++) for (let i = 0; i < 2; i++) this.kids.push(new FTile(this.z + 1, this.x * 2 + i, this.y * 2 + j, this));
    }
    return this.kids;
  }
}
const flyRoots = (cfg.coverage || []).map(([x, y]) => new FTile(9, x, y, null));
let fframe = 0, flyActive = 0, flyModels = 0, evictTimer = 0;
const uploads = [];
const flyLoading = new Set();

// 写真を撮った時刻（Unix 時刻）。ズーム 20 のタイルにしか入っていないので、ほかの所はその地点のズーム 20 のタイルの
// 時刻（読み込んであればそれ、なければサーバーに聞く /api/captured。結果は覚えておく）
const capturedKnown = new Map(), capturedWait = new Map();
function z20Key(latDeg, lonDeg) {
  const n = 2 ** FLY.max;
  return Math.floor((lonDeg + 180) / 360 * n) + '/' + Math.floor((1 - Math.asinh(Math.tan(latDeg * RAD)) / Math.PI) / 2 * n);
}
function capturedOf(key) {
  if (capturedKnown.has(key)) return Promise.resolve(capturedKnown.get(key));
  if (!capturedWait.has(key)) capturedWait.set(key, fetch(`/api/captured/${FLY.max}/${key}`)
    .then(r => r.ok ? r.json() : null).catch(() => null)
    .then(v => { capturedKnown.set(key, v); capturedWait.delete(key); return v; }));
  return capturedWait.get(key);
}
// ?light= で、タイルの写真を撮ったときの太陽（タイルの中心の時刻から）
function setSun0(t) {
  const latC = mercLat(t.y + 0.5, 2 ** t.z), lonC = (t.lonW + t.lonE) / 2;
  const use = ts => {
    if (!ts) return;
    const [az, el] = sunAt(ts, latC, lonC).map(d => d * RAD);
    if (el <= 0.05) return;
    t.sun0 = [Math.sin(az) * Math.cos(el), Math.cos(az) * Math.cos(el), Math.sin(el), 1];
    dirty = true;
  };
  if (t.captured) use(t.captured); else capturedOf(z20Key(latC, lonC)).then(use);
}

function glbParts(buf) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const jl = dv.getUint32(12, true);
  const json = JSON.parse(new TextDecoder().decode(buf.subarray(20, 20 + jl)));
  const bin = buf.subarray(28 + jl, 28 + jl + dv.getUint32(20 + jl, true));
  return { json, bin };
}
async function flyLoad(t) {
  t.state = 'loading'; flyActive++; flyLoading.add(t);
  const ac = t.abort = new AbortController();
  const useHevc = hevc && !t.noHevc;
  let frames = [], queued = false;
  const tm = { key: t.key, start: performance.now() };   // 段階ごとの時刻（調べる用。GE.flyLog）
  // 夜景の道路の画像（OpenStreetMap。取れなければ、道路は写真と高さから見当をつける）
  const roadsP = NIGHT || WATER ? fetch(`${hostBase(t.x + t.y + 1)}/api/roads/${t.z}/${t.x}/${t.y}.png?v=4`, { signal: ac.signal })
    .then(r => r.ok ? r.arrayBuffer() : null).then(b => b && decodeImage(new Uint8Array(b), 'image/png', false, true)).catch(() => null) : null;
  // 夜景の道路の向きの画像（車の流れと街灯の列）
  const dirsP = NIGHT ? fetch(`${hostBase(t.x + t.y + 3)}/api/roaddir/${t.z}/${t.x}/${t.y}.png?v=4`, { signal: ac.signal })
    .then(r => r.ok ? r.arrayBuffer() : null).then(b => b && decodeImage(new Uint8Array(b), 'image/png', false, true)).catch(() => null) : null;
  // 夜景の範囲の画像（水面・商業地・線路・競技場）
  const areasP = NIGHT || WATER ? fetch(`${hostBase(t.x + t.y + 2)}/api/areas/${t.z}/${t.x}/${t.y}.png?v=2`, { signal: ac.signal })
    .then(r => r.ok ? r.arrayBuffer() : null).then(b => b && decodeImage(new Uint8Array(b), 'image/png', false, true)).catch(() => null) : null;
  try {
    let buf;
    if (RAW) {                 // glb と同じ並びを、作業用のスレッドがメモリの上で作る
      buf = await rawTile(t, ac.signal);
      if (!buf) { t.state = 'empty'; return; }
    } else {
      const r = await fetch(`${hostBase(t.x + t.y + 1)}/api/flyover/${t.z}/${t.x}/${t.y}.glb${useHevc ? '?hevc=1' : '?hevc=0'}${NIGHT ? '&night=1' : ''}`, { signal: ac.signal });
      if (r.status === 204) { t.state = 'empty'; return; }
      if (!r.ok) throw new Error('HTTP ' + r.status);
      buf = new Uint8Array(await r.arrayBuffer());
    }
    tm.fetched = performance.now();
    let { json: g, bin } = glbParts(buf);
    const view = i => { const v = g.bufferViews[i]; return bin.subarray(v.byteOffset || 0, (v.byteOffset || 0) + v.byteLength); };
    t.captured = g.asset.extras && g.asset.extras.captured;
    if (t.z === FLY.max && t.captured !== undefined) capturedKnown.set(t.x + '/' + t.y, t.captured || null);
    // 画像: HEVC は展開する（展開できなければ、このタイルは JPEG で取り直す）。ほかは JPEG・PNG のまま
    const hv = g.materials.map(m => m.extras && m.extras.hevc).filter(Boolean).sort((a, b) => a.slab - b.slab);
    if (hv.length) {
      let cachedSlabs = null;
      const keys = opfsCache && season === undefined ? hv.map(h => `${t.key}_s${h.slab}_${h.data}`) : null;
      if (keys) {
        tm.opfs0 = performance.now();
        const got = await Promise.all(keys.map(k => opfsCache.get(k)));
        tm.opfs1 = performance.now();
        if (got.every(Boolean)) cachedSlabs = got;
      }
      if (cachedSlabs) {
        frames = cachedSlabs.map(c => ({ opfsBC: c }));
        tm.opfsHit = true;
      } else try {
        tm.dec0 = performance.now();
        frames = await hevcDecode(t, hv.map(h => ({ config: view(h.config).slice(), data: view(h.data).slice() })), keys);
        tm.dec1 = performance.now(); tm.images = hv.length;
      } catch (e) {
        if (e.name !== 'AbortError' && RAW) throw e;       // そのまま読むときは JPEG にできない
        if (e.name !== 'AbortError') {
          t.noHevc = true;
          if (++hevcFails >= HEVC_GIVE_UP && !hevcStat.tiles) { hevc = false; console.warn('HEVC を展開できないので、JPEG にする', e); }
          else console.warn('HEVC を展開できないので、このタイルは JPEG にする', t.key, e);
        }
        t.state = 'none';
        return;
      }
    }
    if (season !== undefined) {            // 季節の色: スプラットに木の葉かどうかの印を付ける（buf を書き換える）
      const ts = performance.now();
      if (seasonWorker) {
        const r = await seasonMark(buf, frames, t.z >= 19);
        buf = r.buf; frames = r.planes || frames;
        if (r.error) console.warn('季節の色の印', t.key, r.error);
      } else {
        try { await markTreeSplats(buf, frames, t.z >= 19); } catch (e) { console.warn('季節の色の印', t.key, e); }
      }
      const dt = performance.now() - ts;
      seasonStat.tiles++; seasonStat.ms += dt; seasonStat.max = Math.max(seasonStat.max, dt);
      ({ json: g, bin } = glbParts(buf));
    }
    // 使う画像だけを読む: HEVC でない材質の写真と、?light= のときは日の当たり方の画像
    const need = new Set();
    for (const m of g.materials) {
      const bt = m.pbrMetallicRoughness && m.pbrMetallicRoughness.baseColorTexture;
      if (bt && !(m.extras && m.extras.hevc)) need.add(g.textures[bt.index].source);
      if (light && m.occlusionTexture) need.add(g.textures[m.occlusionTexture.index].source);
    }
    const images = await Promise.all((g.images || []).map((im, i) => need.has(i)
      ? decodeImage(view(im.bufferView), im.mimeType, false) : null));
    const roads = roadsP && await roadsP, areas = areasP && await areasP, dirs = dirsP && await dirsP;
    tm.queued = performance.now();
    uploads.push({ t, g, bin, frames, images, roads, areas, dirs, tm });
    queued = true;
    if (light) setSun0(t);
  } catch (e) {
    if (e.name === 'AbortError') t.state = 'none';
    else { t.state = 'failed'; t.failedAt = performance.now(); console.warn('Flyover', t.key, e); }
  } finally {
    if (!queued) dropFrames(frames);
    flyActive--; flyLoading.delete(t); t.abort = null; dirty = true;
    flyRefill();
  }
}
// 読み込みに空きができたら、選び直すのを待たずに、前に選んだときの順で続きを読み始める（選び直すのは SEL_SOFT_MS〜
// SEL_MAX_MS ごとなので、前は空きが最大 0.4 秒ほど埋まらず、読み始めが FLY_ACTIVE 個ずつの波になっていた）。
// しばらく（1 秒）選ばれていないものは読まない
let flyQueue = [];
function flyRefill() {
  const now = performance.now();
  while (flyActive < FLY_ACTIVE && flyQueue.length) {
    const t = flyQueue.shift();
    if (t.state === 'none' && now - t.wantedAt < 1000) flyLoad(t);
  }
}
// 夜景の街灯用: タイルの地面の高さ（t.ground からの上向きの高さ [m]）。建物でないメッシュも入っているので、頂点の高さの
// 低いほうから 2% のところを地面とみなす（川底や地下への入口のような、ごく一部の低い所に引きずられないよう）。
// 粗いタイルには、継ぎ目を隠すために地面の数十 m 下まで垂れ下がった縁（スカート）があるので、真ん中の高さより 30 m 以上低い頂点は除く。
// t.ground は楕円体高 0 m の点なので、地形の高さはここで求める
function lowGround(t, g, bin, center, step) {
  // 地面の高さ（t.ground から上へ）: タイル全体の値と、4 x 4 の区画ごとの値（坂の街用）。頂点の高さの低いほうから 2%
  // （全体）、3%（区画）。区画は、頂点が少ないか大きな建物の屋根で埋まっていると高くなりすぎるので、隣の区画より 12 m
  // 以上高くしない（区画は幅 40〜75 m。それより急な坂はない）。頂点がなければ全体の値
  const hs = [], cells = Array.from({ length: 16 }, () => []);
  const base = dot(sub(center, t.ground), t.up);
  const off = sub(t.ground, center), W = t.width;
  for (const p of g.meshes[0].primitives) {
    if (g.materials[p.material].alphaMode === 'BLEND') continue;          // 木（スプラット）は使わない
    const ac = g.accessors[p.attributes.POSITION], bv = g.bufferViews[ac.bufferView];
    const v = new Int16Array(bin.buffer, bin.byteOffset + (bv.byteOffset || 0) + (ac.byteOffset || 0), ac.count * 4);
    const every = Math.max(1, Math.floor(ac.count / 16000));
    for (let i = 0; i < ac.count; i += every) {
      const x = step * v[i * 4], y = step * v[i * 4 + 1], z = step * v[i * 4 + 2];
      const h = base + x * t.up[0] + y * t.up[1] + z * t.up[2];
      hs.push(h);
      const dx = x - off[0], dy = y - off[1], dz = z - off[2];
      const cu = Math.floor((0.5 + (dx * t.east[0] + dy * t.east[1] + dz * t.east[2]) / W) * 4);
      const cv = Math.floor((0.5 - (dx * t.north[0] + dy * t.north[1] + dz * t.north[2]) / W) * 4);
      if (cu >= 0 && cu < 4 && cv >= 0 && cv < 4) cells[cv * 4 + cu].push(h);
    }
  }
  if (!hs.length) return { low: 0, grid: new Array(16).fill(0) };
  hs.sort((a, b) => a - b);
  const mid = hs[hs.length >> 1], ok = hs.filter(h => h > mid - 30);
  const low = ok[Math.floor(ok.length * 0.02)];
  const grid = cells.map(c => {
    if (c.length < 30) return NaN;
    c.sort((a, b) => a - b);
    const m = c.filter(h => h > low - 15);
    return m.length ? m[Math.floor(m.length * 0.03)] : NaN;
  });
  for (let k = 0; k < 16; k++) if (!Number.isFinite(grid[k])) grid[k] = Infinity;
  for (let pass = 0; pass < 4; pass++) {
    for (let k = 0; k < 16; k++) {
      const r = k >> 2, c = k & 3;
      let m = Infinity;
      for (const [dr, dc] of [[0, 1], [0, -1], [1, 0], [-1, 0]]) {
        const rr = r + dr, cc = c + dc;
        if (rr >= 0 && rr < 4 && cc >= 0 && cc < 4) m = Math.min(m, grid[rr * 4 + cc]);
      }
      grid[k] = Math.min(grid[k], m + 12);
    }
  }
  if (params.get('gnd') === '0') return { low, grid: new Array(16).fill(low) };   // 比べる用: タイル全体で 1 つ
  return { low, grid: grid.map(x => Number.isFinite(x) ? x : low) };
}
// glb の形（flyover/glb.py の tile_glb）: 位置は int16 x 4（4 つ目は HEVC の材質の番号）で、ノードの translation（中心）と
// scale（1 刻みの長さ）で戻す
function upload({ t, g, bin, frames, images, roads, areas, dirs, tm }) {
  const node = g.nodes[0], center = node.translation, step = node.scale[0];
  const used = new Set();
  for (const p of g.meshes[0].primitives) {
    for (const a of Object.values(p.attributes)) used.add(g.accessors[a].bufferView);
    if (p.indices !== undefined) used.add(g.accessors[p.indices].bufferView);
  }
  const offs = new Map();
  let size = 0;
  for (const v of used) { offs.set(v, size); size += (g.bufferViews[v].byteLength + 3) & ~3; }
  const gbuf = device.createBuffer({ size: Math.max(size, 4), usage: GPUBufferUsage.VERTEX | GPUBufferUsage.INDEX, mappedAtCreation: true });
  const dst = new Uint8Array(gbuf.getMappedRange());
  for (const v of used) { const bv = g.bufferViews[v]; dst.set(bin.subarray(bv.byteOffset || 0, (bv.byteOffset || 0) + bv.byteLength), offs.get(v)); }
  gbuf.unmap();
  const at = a => { const ac = g.accessors[a]; return { offset: offs.get(ac.bufferView) + (ac.byteOffset || 0), count: ac.count, ac }; };
  const texs = [];
  const hvSlabs = g.materials.map(m => m.extras && m.extras.hevc).filter(Boolean).sort((a, b) => a.slab - b.slab);
  const hevcTex = frames.map((f, idx) => {
    let tx;
    if (f.opfsBC) {
      const c = f.opfsBC;
      // UV は縦横が半分なので、ミップマップの段数は Y より少ない（photoTexture と同じ式で求める。OPFS には Y の段数しかない。
      // 前は Y の段数で作ろうとしてテクスチャが作れず、そのコマの描画が丸ごと無効になって画面が真っ黒になった）
      const uvLevels = Math.floor(Math.log2(Math.max(c.uvW, c.uvH))) + 1;
      tx = { y: bcTextureFromBytes(c.w, c.h, c.levels, 1, c.yBytes, 'fly'),
             uv: bcTextureFromBytes(c.uvW, c.uvH, uvLevels, 2, c.uvBytes, 'fly') };
    } else if (f.ready) {
      tx = f;
    } else {
      const rawTx = f.bitmap ? yuvTextures(f.bitmap, 'fly') : planeTextures(f, 'fly');
      const h = hvSlabs[idx];
      tx = (opfsCache && h && season === undefined && rawTx.y && rawTx.y.format === 'r8unorm')
        ? bcYuv(rawTx, `${t.key}_s${h.slab}_${h.data}`) : rawTx;
    }
    texs.push(tx.y, tx.uv);
    return tx;
  });
  const roadTex = roads ? bitmapTexture(roads, 'fly') : null;
  if (roadTex) texs.push(roadTex);
  const areaTex = areas ? bitmapTexture(areas, 'fly') : null;
  if (areaTex) texs.push(areaTex);
  const dirTex = dirs ? bitmapTexture(dirs, 'fly') : null;
  if (dirTex) texs.push(dirTex);
  const imgTex = images.map((b, i) => {
    if (!b) return null;
    const shadeOnly = g.materials.every(m => !(m.pbrMetallicRoughness && m.pbrMetallicRoughness.baseColorTexture
      && g.textures[m.pbrMetallicRoughness.baseColorTexture.index].source === i));
    const tx = bitmapTexture(b, 'fly', shadeOnly ? (NIGHT ? 'rg8unorm' : 'r8unorm') : 'rgba8unorm');
    texs.push(tx);
    return tx;
  });
  const prims = [];
  let lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (const p of g.meshes[0].primitives) {
    const m = g.materials[p.material], pos = at(p.attributes.POSITION), uv = at(p.attributes.TEXCOORD_0);
    for (let i = 0; i < 3; i++) { lo[i] = Math.min(lo[i], pos.ac.min[i]); hi[i] = Math.max(hi[i], pos.ac.max[i]); }
    let tex, samp = linear, yuv = null;
    if (m.extras && m.extras.hevc) { yuv = hevcTex[m.extras.hevc.slab]; tex = yuv && yuv.y; }
    else {
      const ti = g.textures[m.pbrMetallicRoughness.baseColorTexture.index];
      tex = imgTex[ti.source];
      if (ti.sampler === 1) samp = repeat;
    }
    if (!tex) continue;
    const shade = light && m.occlusionTexture ? imgTex[g.textures[m.occlusionTexture.index].source] : null;
    const bind = device.createBindGroup({ layout: flyLayout, entries: [
      { binding: 0, resource: { buffer: uniformBuffer, size: 224 } }, { binding: 1, resource: samp },
      { binding: 2, resource: tex.createView() }, { binding: 3, resource: (yuv ? yuv.uv : white).createView() },
      { binding: 4, resource: (shade || whiteR).createView() }, { binding: 5, resource: (roadTex || noRoad).createView() },
      { binding: 6, resource: (areaTex || noArea).createView() },
      { binding: 7, resource: waveView }, { binding: 8, resource: waveSampler }, { binding: 9, resource: (dirTex || noDir).createView() }] });
    if (m.alphaMode === 'BLEND') prims.push({ splat: true, pos, uv, col: at(p.attributes.COLOR_0), count: pos.count, bind });
    else {
      const ix = at(p.indices);
      prims.push({ splat: false, yuv: !!yuv, pos, uv, uvFloat: uv.ac.componentType === 5126, ix, ix32: ix.ac.componentType === 5125, bind });
    }
  }
  const mid = add(center, mul([(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2], step));
  flySphere.set(t.key, { c: mid, r: len(sub(hi, lo)) * step / 2 });
  t.model = { buf: gbuf, texs, prims, center, step, off: sub(t.ground, center), ground: NIGHT ? lowGround(t, g, bin, center, step) : { low: 0, grid: new Array(16).fill(0) },
    sea: WATER || NIGHT ? geoid(mercLat(t.y + 0.5, 2 ** t.z), (t.lonW + t.lonE) / 2) : 0,   // 水面の海抜用のジオイド高 [m]
    roads: !!roadTex };
  t.state = 'ready'; flyModels++;
  t.usedAt = performance.now();
  if (tm && flyLog.length < 5000) { tm.ready = t.usedAt; flyLog.push(tm); }
  if (readyLog.length < 5000) readyLog.push([t.usedAt, len(sub(t.ground, cam.pos))]);   // 調べる用（GE.readyLog）     // 載せたばかりのものを、まだ描いていないからと同じコマで捨てない
}
// Flyover のタイルが描けるようになった時刻 [ms] とカメラからの距離 [m]（読む順を比べる用）
const readyLog = [];
// Flyover のタイルの読み込みの段階ごとの時刻 [ms]（どこで待っているかを見る用）: start 読み始め、fetched 届いた、opfs0・opfs1
// OPFS を見に行った・答えが来た（opfsHit: あった）、dec0・dec1 HEVC の展開を頼んだ・届いた、queued GPU に載せる列に並んだ、ready 載せた
const flyLog = [];
function flyUnload(t) {
  t.model.buf.destroy(); t.model.texs.forEach(dropTexture);
  t.model = null; t.state = 'none'; flyModels--;
}
// 今のビューアの updateFlyover と同じ選び方。描くもの [{t, mask}] を返す
function selectFlyover(planes, cssH, aspect) {
  fframe++;
  const out = [], queue = [], now = performance.now();
  const [camLat, camLon, camH] = geodetic(cam.pos);
  if (!GE.mode2D && camH < 400e3 && flyRoots.length) {
    const k = cssH / (2 * Math.tan(fovy(aspect) / 2));
    const visible = t => { const s = t.sphere(); return !sphereOut(planes, sub(s.c, cam.pos), s.r); };
    const dist = t => {
      const la = clamp(camLat / RAD, t.latS, t.latN), lo = clamp(camLon / RAD, t.lonW, t.lonE);
      return Math.max(1, len(sub(cam.pos, ecef(la * RAD, lo * RAD, 0))));
    };
    const fromCenter = (t, d) => Math.max(0, Math.acos(clamp(dot(norm(sub(t.ground, cam.pos)), cam.dir), -1, 1)) - Math.atan(t.width * 0.71 / d));
    const want = (t, d) => {
      // 読む順（読み込み、HEVC の展開、GPU に載せるのも同じ順）: カメラに近いものから。画面の中央から離れるほど
      // 後回しに（中央からの角度 [rad] の分だけ距離を伸ばす）。前は中央からの角度だけで決めていて、斜めに見下ろすと、
      // 中央の遠くのタイルが先で、画面の下の手前のタイルが後になった。?loadorder=center で前の順
      t.wanted = fframe; t.wantedAt = now;
      t.pri = LOAD_CENTER ? fromCenter(t, d) : d * (1 + fromCenter(t, d));
      if (t.state === 'failed' && now - t.failedAt > 15000) t.state = 'none';
      if (t.state === 'none') queue.push(t);
    };
    const loadedCover = (t, depth) => {
      if (t.state === 'ready') return true;
      if (!depth || !t.kids) return false;
      return t.kids.every(c => !visible(c) || loadedCover(c, depth - 1));
    };
    const visit = t => {
      t.vis = visible(t); t.refine = false;
      if (!t.vis) return true;
      const d = dist(t);
      if (t.z < FLY.min) {
        t.refine = t.width / 2 ** (FLY.min - t.z) * k / d >= SHOW_PX;
        if (t.refine) for (const c of t.children()) visit(c);
        return true;
      }
      const px = t.width * k / d;
      if (t.z === FLY.min && px < SHOW_PX) { t.vis = false; return true; }
      const settledEmpty = t.state === 'empty' || t.state === 'failed';
      t.refine = t.z < FLY.max && px > FLY_REFINE_PX && !settledEmpty;
      if (!t.refine) want(t, d);
      let kidsCov = true;
      if (t.refine) for (const c of t.children()) kidsCov = visit(c) && kidsCov;
      t.kidsCov = kidsCov;
      t.descCov = !t.refine && t.state !== 'ready' && loadedCover(t, 3);
      t.cov = (t.refine && kidsCov) || t.state === 'ready' || t.descCov;
      return t.cov;
    };
    const show = (t, mask) => { t.used = fframe; t.usedAt = now; out.push({ t, mask }); };
    const drawLoaded = (t, depth = 3) => {
      if (t.state === 'ready') show(t, 0);
      else if (depth > 0 && t.kids) t.kids.forEach(c => { if (visible(c)) drawLoaded(c, depth - 1); });
    };
    const draw = t => {
      if (!t.vis) return;
      const kids = t.refine ? t.children() : [];
      if (t.z < FLY.min || t.refine && t.kidsCov) { kids.forEach(draw); return; }
      if (!t.refine && t.state !== 'ready') { drawLoaded(t); return; }
      if (t.refine && t.state === 'ready') {
        let mask = 0;
        kids.forEach((c, i) => { if (c.vis && !c.cov) mask |= 1 << i; });
        if (mask === 15 || mask === 6 || mask === 9) { show(t, 0); return; }
        show(t, mask);
      } else if (t.state === 'ready') { show(t, 0); return; }
      kids.forEach(c => { if (c.vis && (c.cov || t.state !== 'ready')) draw(c); });
    };
    const far = Math.max(80000, 6000 * k / SHOW_PX * 4);
    for (const r of flyRoots) {
      if (len(sub(r.ground, cam.pos)) - r.width > far) { r.vis = false; continue; }
      visit(r); draw(r);
    }
  }
  queue.sort((a, b) => a.pri - b.pri);
  flyQueue = queue;
  flyRefill();
  // 描く順もカメラに近いものから（手前の建物の深さが先に入り、奥の隠れる所を早く捨てられる）
  for (const o of out) o.d = len(sub(o.t.ground, cam.pos));
  out.sort((a, b) => a.d - b.d);
  // 読みかけは、しばらく（4 秒）要らなかったら取りやめる（回している間に取りやめると、戻ったときに初めからになる）
  for (const t of flyLoading) if (now - t.wantedAt > 4000 && t.abort) t.abort.abort();
  // 捨てる: 描かなくなって KEEP_MS たったものと、MAX_MODELS を超えた分。止まっていると描かないので、残したものは
  // KEEP_MS たったら選び直して捨てる
  const idle = [];
  const walk = t => { if (t.model && t.used !== fframe) idle.push(t); if (t.kids) t.kids.forEach(walk); };
  flyRoots.forEach(walk);
  idle.sort((a, b) => a.usedAt - b.usedAt);
  idle.forEach((t, i) => { if (now - t.usedAt >= KEEP_MS || flyModels - i > MAX_MODELS) flyUnload(t); });
  if (flyModels > out.length && !evictTimer) evictTimer = setTimeout(() => { evictTimer = 0; selStale = dirty = true; }, KEEP_MS + 50);
  return out;
}
// GPU に載せる（1 コマに UPLOADS_PER_FRAME、止まっている間は UPLOADS_STILL まで。見えているもの・中央に近いものから）。しばらく要らなかったものは捨てる。
// 選び直さないコマでも、描くたびに進める
function flyUploads() {
  const now = performance.now();
  for (let i = uploads.length - 1; i >= 0; i--) {
    const u = uploads[i];
    if (now - u.t.wantedAt > 4000) {
      uploads.splice(i, 1);
      dropFrames(u.frames); u.images.forEach(b => b && b.close && b.close());
      u.t.state = 'none';
    }
  }
  if (!uploads.length) return;
  uploads.sort((a, b) => ((a.t.wanted === fframe ? 0 : 1e9) + a.t.pri) - ((b.t.wanted === fframe ? 0 : 1e9) + b.t.pri));
  // 1 コマが重いときは 1 枚だけ。止まっているときは多めに
  const lim = cpuMs > 14 ? 1 : now - movedAt >= STILL_MS ? UPLOADS_STILL : UPLOADS_PER_FRAME;
  for (const u of uploads.splice(0, lim)) upload(u);
  selStale = true;
  if (uploads.length) dirty = true;
}

// ---------------------------------------------------------------- 描く

// 目に見える範囲。W, H は描く画素、cssH は CSS の高さ（Flyover の細かさは CSS px で決める）
function viewProj(W, H, wide = 1) {
  const aspect = W / H, f = 1 / Math.tan(fovy(aspect) / 2) / wide;
  const near = clamp(geodetic(cam.pos)[2] * 0.001, 0.5, 1000);
  // reversed-Z の無限遠の透視投影（深度は手前 1、無限遠 0）
  const P = new Float64Array([f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, 0, -1, 0, 0, near, 0]);
  const r = norm(cross(cam.dir, cam.up)), u = cam.up, d = cam.dir;
  const V = new Float64Array([r[0], u[0], -d[0], 0, r[1], u[1], -d[1], 0, r[2], u[2], -d[2], 0, 0, 0, 0, 1]);
  return { vp: mat4mul(P, V), near };
}
// 選んで、1 回分の描く中身（uniform を書き、描く関数を返す）
// タイル選びは毎コマやらない。視野を SEL_WIDE 倍に広げて選んでおき、カメラがその余白の中で動いている間は前の結果を
// 使う。選び直すのは、余白を出たとき、地面までの距離が SEL_DIST より変わったとき（細かさが変わる）、画面の大きさや
// 2D/3D が変わったとき、タイルが届いて SEL_SOFT_MS たったとき、前に選んでから SEL_MAX_MS たったとき（読みかけの
// 取りやめと、使わなくなったものを捨てるのを進める）。?reuse=0 で毎コマ選ぶ
const SEL_WIDE = 1.2, SEL_DIST = 0.05, SEL_SOFT_MS = 100, SEL_MAX_MS = 500, REUSE = params.get('reuse') !== '0';
let sel = null, selCount = 0, selMs = 0, selSplit = [0, 0], upMs = 0;
const angle = (a, b) => Math.acos(clamp(dot(a, b), -1, 1));
function groundDist() {
  const [lat, lon, h] = geodetic(cam.pos), g = heightAt(lat / RAD, lon / RAD);
  return Math.max(10, h - (g === undefined ? 0 : g));
}
function mustSelect(W, H, cssH, now) {
  if (!REUSE || !sel || sel.W !== W || sel.H !== H || sel.cssH !== cssH || sel.mode2D !== GE.mode2D) return true;
  const age = now - sel.at;
  if (age >= SEL_MAX_MS || (selStale && age >= SEL_SOFT_MS)) return true;
  const d = groundDist();
  if (Math.abs(d / sel.dist - 1) > SEL_DIST) return true;
  // 向きの変わり（見る向き + 傾き）と、動いた距離を地面までの距離で割ったもの（近くのものが見える向きの変わり）
  return angle(sel.dir, cam.dir) + angle(sel.up, cam.up) + len(sub(cam.pos, sel.pos)) / Math.min(d, sel.dist) > sel.margin;
}
let lastUniSel = null, lastUniCam = null, lastUniVp = null;
function prepare(W, H, cssH, force = false, fast = false) {
  const { vp, near } = viewProj(W, H);
  const t0 = performance.now();
  if (force || mustSelect(W, H, cssH, t0)) {
    const aspect = W / H, h = Math.tan(fovy(aspect) / 2);
    const wvp = viewProj(W, H, SEL_WIDE).vp;
    const list = selectGround(wvp, H, aspect);
    const t1 = performance.now();
    const fly = selectFlyover(frustumPlanes(wvp), cssH, aspect);
    selSplit = [t1 - t0, performance.now() - t1];
    // 余白の角度（縦と横の狭いほう）
    const margin = Math.min(Math.atan(h * SEL_WIDE) - Math.atan(h), Math.atan(h * aspect * SEL_WIDE) - Math.atan(h * aspect));
    sel = { list, fly, W, H, cssH, mode2D: GE.mode2D, at: t0, pos: cam.pos.slice(), dir: cam.dir.slice(), up: cam.up.slice(),
      dist: groundDist(), margin };
    selStale = false; selCount++;
    selMs = performance.now() - t0;
  }
  const t2 = performance.now();
  flyUploads();
  if (groundUploads.length) {
    for (const u of groundUploads.splice(0, GROUND_UPLOADS_PER_FRAME)) groundUpload(u);
    selStale = true; dirty = true;
  }
  flushUploads();
  upMs = performance.now() - t2;
  const { list, fly } = sel;
  const n = Math.min(list.length, MAX_DRAW), nf = Math.min(fly.length, MAX_DRAW - n);
  let uniSame = lastUniSel === sel && lastUniCam && lastUniVp &&
    lastUniCam[0] === cam.pos[0] && lastUniCam[1] === cam.pos[1] && lastUniCam[2] === cam.pos[2];
  if (uniSame) for (let i = 0; i < 16; i++) if (lastUniVp[i] !== vp[i]) { uniSame = false; break; }
  if (!uniSame && (n + nf)) {
    const cx = cam.pos[0], cy = cam.pos[1], cz = cam.pos[2];
    const putMvp = (i, ox, oy, oz) => {
      const b = i * U_STRIDE / 4;
      for (let c = 0; c < 12; c++) uniformData[b + c] = vp[c];
      uniformData[b + 12] = vp[0] * ox + vp[4] * oy + vp[8] * oz + vp[12];
      uniformData[b + 13] = vp[1] * ox + vp[5] * oy + vp[9] * oz + vp[13];
      uniformData[b + 14] = vp[2] * ox + vp[6] * oy + vp[10] * oz + vp[14];
      uniformData[b + 15] = vp[3] * ox + vp[7] * oy + vp[11] * oz + vp[15];
      return b;
    };
    for (let i = 0; i < n; i++) {
      const mc = list[i].t.meshCenter, ox = mc[0] - cx, oy = mc[1] - cy, oz = mc[2] - cz;
      const b = putMvp(i, ox, oy, oz), rc = list[i].rect;
      uniformData[b + 16] = ox; uniformData[b + 17] = oy; uniformData[b + 18] = oz;
      uniformData[b + 20] = rc[0]; uniformData[b + 21] = rc[1]; uniformData[b + 22] = rc[2]; uniformData[b + 23] = rc[3];
    }
    for (let j = 0; j < nf; j++) {
      const { t, mask } = fly[j], md = t.model, mc = md.center;
      const ox = mc[0] - cx, oy = mc[1] - cy, oz = mc[2] - cz;
      const b = putMvp(n + j, ox, oy, oz);
      const ea = t.east, no = t.north, of = md.off, s0 = t.sun0, gg = md.ground.grid;
      uniformData[b + 16] = md.step; uniformData[b + 17] = mask; uniformData[b + 18] = t.width; uniformData[b + 19] = md.roads ? 1 : 0;
      uniformData[b + 20] = ea[0]; uniformData[b + 21] = ea[1]; uniformData[b + 22] = ea[2]; uniformData[b + 23] = 0;
      uniformData[b + 24] = no[0]; uniformData[b + 25] = no[1]; uniformData[b + 26] = no[2]; uniformData[b + 27] = 0;
      uniformData[b + 28] = of[0]; uniformData[b + 29] = of[1]; uniformData[b + 30] = of[2]; uniformData[b + 31] = md.ground.low;
      uniformData[b + 32] = ox; uniformData[b + 33] = oy; uniformData[b + 34] = oz; uniformData[b + 35] = md.sea;
      uniformData[b + 36] = s0[0]; uniformData[b + 37] = s0[1]; uniformData[b + 38] = s0[2]; uniformData[b + 39] = s0[3];
      for (let g = 0; g < 16; g++) uniformData[b + 40 + g] = gg[g];
    }
    device.queue.writeBuffer(uniformBuffer, 0, uniformData, 0, (n + nf) * U_STRIDE / 4);
    lastUniSel = sel;
    if (!lastUniCam) lastUniCam = new Float64Array(3);
    lastUniCam[0] = cx; lastUniCam[1] = cy; lastUniCam[2] = cz;
    if (!lastUniVp) lastUniVp = new Float64Array(16);
    lastUniVp.set(vp);
  }
  sunShadowFit(fly, nf, fast);
  // pass に描く。pipes: パイプラインの組、group: 画面ごとの値、sky: 空、opaque: 地面と建物、splats: 木（重みつきでためる）
  const recordGeom = (pass, pipes, group, opaque, splats) => {
    pass.setBindGroup(0, emptyGroup);
    pass.setBindGroup(1, group);
    if (pass.setStencilReference) pass.setStencilReference(1);
    // 建物の深さだけを先に（ZPRE）。地面もこの深さで隠れる所は描かない
    if (opaque && pipes.depthOnly) {
      pass.setPipeline(pipes.depthOnly);
      for (let j = 0; j < nf; j++) {
        const md = fly[j].t.model;
        for (const p of md.prims) {
          if (p.splat) continue;
          pass.setBindGroup(0, p.bind, [(n + j) * U_STRIDE]);
          pass.setVertexBuffer(0, md.buf, p.pos.offset);
          pass.setIndexBuffer(md.buf, p.ix32 ? 'uint32' : 'uint16', p.ix.offset);
          for (const part of quadParts(fly[j].mask)) pass.drawIndexed(p.ix.count, 1, 0, 0, part);
        }
      }
    }
    for (const fb of opaque ? [false, true] : []) {
      pass.setPipeline(fb ? pipes.groundFb : pipes.ground);
      for (let i = 0; i < n; i++) {
        const e = list[i];
        if (e.fallback !== fb) continue;
        pass.setBindGroup(0, e.t.bind, [i * U_STRIDE]);
        pass.setVertexBuffer(0, e.t.vbuf);
        if (e.t.cap) { pass.setIndexBuffer(e.t.ibuf, 'uint16'); pass.drawIndexed(e.t.count); }
        else { pass.setIndexBuffer(indexBuffer, 'uint16'); pass.drawIndexed(indices.length); }
      }
    }
    for (const splat of [...(opaque ? [false] : []), ...(splats ? [true] : [])]) {
      for (let j = 0; j < nf; j++) {
        const md = fly[j].t.model;
        for (const p of md.prims) {
          if (p.splat !== splat) continue;
          pass.setPipeline(splat ? pipes.splat : p.yuv ? (p.uvFloat ? pipes.yuvF32 : pipes.yuvU16) : p.uvFloat ? pipes.meshF32 : pipes.meshU16);
          pass.setBindGroup(0, p.bind, [(n + j) * U_STRIDE]);
          pass.setVertexBuffer(0, md.buf, p.pos.offset);
          if (splat) {
            pass.setVertexBuffer(1, md.buf, p.col.offset);
            pass.setVertexBuffer(2, md.buf, p.uv.offset);
            pass.draw(p.count);
          } else {
            pass.setVertexBuffer(1, md.buf, p.uv.offset);
            pass.setIndexBuffer(md.buf, p.ix32 ? 'uint32' : 'uint16', p.ix.offset);
            for (const part of quadParts(fly[j].mask)) pass.drawIndexed(p.ix.count, 1, 0, 0, part);
          }
        }
      }
    }
    // 空: 地面と建物のあと、何も描かれていない所だけ
  };
  const encode = (pass, pipes, group, { sky = true, opaque = true, splats = false } = {}) => {
    // 同じタイル集合（sel）とパイプライン組の間は GPURenderBundle を使って CPU 描画コマンド発行を 1 コールに圧縮
    const canBundle = typeof device.createRenderBundleEncoder === 'function' && (group === groupMain);
    if (canBundle) {
      sel._bundles = sel._bundles || new Map();
      const bkey = (pipes === pipesMain ? 'M' : '1') + (opaque ? 'O' : '') + (splats ? 'S' : '');
      let bundle = sel._bundles.get(bkey);
      if (!bundle) {
        const isMs = pipes === pipesMain && SAMPLES > 1;
        const desc = splats && !opaque
          ? { colorFormats: ['rgba16float', 'r16float'], depthStencilFormat: DEPTH, depthReadOnly: true, stencilReadOnly: true, sampleCount: isMs ? SAMPLES : 1 }
          : { colorFormats: [SCENE_FMT], depthStencilFormat: DEPTH, sampleCount: isMs ? SAMPLES : 1 };
        const enc = device.createRenderBundleEncoder(desc);
        recordGeom(enc, pipes, group, opaque, splats);
        bundle = enc.finish();
        sel._bundles.set(bkey, bundle);
      }
      if (pass.setStencilReference) pass.setStencilReference(1);
      pass.executeBundles([bundle]);
    } else {
      recordGeom(pass, pipes, group, opaque, splats);
    }
    if (sky) { pass.setBindGroup(0, skyGroup); pass.setBindGroup(1, group); pass.setPipeline(pipes.sky); pass.draw(3); }
  };
  return { vp, near, n, nf, encode, shadow: (enc, ts) => sunShadowDraw(enc, fly, n, nf, ts) };
}

// 画面の描画用のテクスチャ
// 動かしている間は MSAA を使わず 1 倍で描く（GPU の時間が 2〜4 ms 減る）。カメラが止まって STILL_MS たったら、
// 4 倍で描き直す（止まった画面は今までどおり）
const STILL_MS = 150;
let msaaTex = null, msaaView = null, depthTex = null, depthView = null, depthOnlyView = null, sceneTex = null, sceneView = null, W = 0, H = 0;
// 動かしている間は、縦横 MOVE_SCALE 倍（既定 0.75。画素は 56%）で描いて画面に引き伸ばす（描く画素の数がほぼそのまま
// 効く。1600 x 1000 の夜景で 1 コマ 39 ms → 25 ms ほど）。止まったら元の大きさで描き直す。?scale=1 で縮めない
const MOVE_SCALE = Math.min(Math.max(num('scale', 0.75), 0.25), 1);
let fastTex = null;        // 動かしている間に描くテクスチャ（resize で作る）
// 波だけが動いている間（カメラは止まっている）は、元の大きさのまま MSAA を使わず 1 倍で描く（止まった画面を MSAA 4 倍で
// 描き続けると、東京タワーのまわりの夕方で 1 コマ 50 ms ほどかかり、GPU が休めなかった）。テクスチャは初めて使うときに作る
let animTex = null;
const godrays = GODRAYS > 0 ? makeGodrays(device, HDR ? SCENE_FMT : format, HDR) : null;
// 夜景と、昼の google・?light= のときに画面に足す効果（gpu-look-passes.js: 光のにじみ、浮動小数点の画面を画面の色に戻す
// パイプライン、夜景の間接光、水面の映り込み、3D の霧、点の明かりのきらめき）。読み込んでいなければ使わない
const wavesWGSL = WATER_WGSL.slice(WATER_WGSL.indexOf('fn waterWaves('), WATER_WGSL.indexOf('// Beckmann'));
const looks = typeof makeLookPasses === 'function'
  ? makeLookPasses(device, { format, sceneFmt: SCENE_FMT, params, num, wavesWGSL, waveView, waveSampler,
    settings: { NIGHT, NIGHTLIKE, HDR, HDR_NIGHT, WATER, BLOOM, BLOOM_EXPLICIT, DUSK_K, ATMO } })
  : { bloom: null, hdrTonePipe: null, any: false, activeBloom: () => false, apply: (enc, src) => src, applyOnce: (enc, src) => ({ src, chains: [] }) };
const { bloom, hdrTonePipe } = looks;
// 画面に足す効果に渡す値（frameData と同じ区切りの点と時刻、カメラのまわりの夜の明るさ、カメラの高さ）
function screenU(frame, w, h) {
  const grid = cam.pos.map(v => Math.round(v / 20000) * 20000);
  return { vp: new Float32Array(frame.vp), ivp: new Float32Array(mat4inv(frame.vp)),
    nup: [...norm(grid), waveTimeNow],
    ngrid: [...sub(cam.pos, grid), 2 * Math.tan(fovy(w / h) / 2) / h], near: frame.near, cityGlow, camAlt: Math.max(geodetic(cam.pos)[2], 0) };
}
// 光芒の太陽: 画面の位置 [u, v] と強さ。太陽が画面の外へ出るほど（画面の端から縦横の半分ほどで 0）、地平線の下 3° より低いほど弱め、
// カメラの後ろなら 0
function godraySun(vp) {
  if (!godrays || !atmoReady) return null;
  const { east, north, up } = enu(cam.pos);
  const [az, el] = atmoSun.map(d => d * RAD);
  const d = add(add(mul(east, Math.sin(az) * Math.cos(el)), mul(north, Math.cos(az) * Math.cos(el))), mul(up, Math.sin(el)));
  const c = [0, 1, 3].map(r => vp[r] * d[0] + vp[4 + r] * d[1] + vp[8 + r] * d[2]);
  if (c[2] <= 1e-6) return null;
  const x = c[0] / c[2], y = c[1] / c[2];
  const out = Math.max(Math.abs(x), Math.abs(y)) - 1;
  const ss = (a, b, t) => { const k = clamp((t - a) / (b - a), 0, 1); return k * k * (3 - 2 * k); };
  const k = GODRAYS * (1 - ss(0, 1, out)) * ss(-3, 1, el / RAD);
  return k > 0 ? [x * 0.5 + 0.5, 0.5 - y * 0.5, k] : null;
}
if (SAMPLES > 1 && !bloom && !HDR) pipeFor(format, 'fs');   // 引き伸ばすパイプラインは先に作っておく（動かし始めのコマが重くならないよう）
let oitMain = null;        // 木をためるテクスチャ（resize で作る）
let lastCam = '', movedAt = -Infinity, stillTimer = 0;
function resize() {
  const dpr = devicePixelRatio || 1;
  const w = Math.max(1, Math.round(canvas.clientWidth * dpr)), h = Math.max(1, Math.round(canvas.clientHeight * dpr));
  if (w === W && h === H) return;
  W = canvas.width = w; H = canvas.height = h;
  if (msaaTex) msaaTex.destroy();
  if (depthTex) depthTex.destroy();
  if (fastTex) fastTex.destroy();
  if (animTex) { animTex.destroy(); animTex = null; }
  if (sceneTex) sceneTex.destroy();
  // にじみや明るさの曲線などを足すときは、いったんこの画像に描いてから画面に重ねる
  sceneTex = HDR || godrays || looks.any ? device.createTexture({ size: [W, H], format: SCENE_FMT, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING }) : null;
  sceneView = sceneTex ? sceneTex.createView() : null;
  fastTex = SAMPLES > 1 ? fastTextures(W, H) : null;
  msaaTex = SAMPLES > 1 ? device.createTexture({ size: [W, H], format: SCENE_FMT, sampleCount: SAMPLES, usage: GPUTextureUsage.RENDER_ATTACHMENT }) : null;
  msaaView = msaaTex ? msaaTex.createView() : null;
  depthTex = device.createTexture({ size: [W, H], format: DEPTH, sampleCount: SAMPLES, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
  depthView = depthTex.createView();
  depthOnlyView = depthTex.createView({ aspect: 'depth-only' });
  if (oitMain) oitMain.destroy();
  oitMain = oitTextures(W, H, SAMPLES);
  dirty = true;
}
// 動かしている間のテクスチャ: 縮めた大きさの色（あとで画面に引き伸ばす）・奥行き・木をためるもの
function fastTextures(w0, h0, scale = MOVE_SCALE) {
  const w = Math.max(1, Math.round(w0 * scale)), h = Math.max(1, Math.round(h0 * scale));
  const color = device.createTexture({ size: [w, h], format: SCENE_FMT, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
  const depth = device.createTexture({ size: [w, h], format: DEPTH, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
  const oit = oitTextures(w, h, 1);
  return { w, h, color, depth, colorView: color.createView(), depthView: depth.createView(), depthOnlyView: depth.createView({ aspect: 'depth-only' }), oit, destroy: () => { color.destroy(); depth.destroy(); oit.destroy(); } };
}
// 木をためるテクスチャ: 1 倍のもの（重ねるときに読む）と、MSAA のもの（samples > 1 のとき。1 倍に解決する）
function oitTextures(w, h, samples) {
  const mk = (fmt, n) => device.createTexture({ size: [w, h], format: fmt, sampleCount: n,
    usage: GPUTextureUsage.RENDER_ATTACHMENT | (n === 1 ? GPUTextureUsage.TEXTURE_BINDING : 0) });
  const o = { accum: mk('rgba16float', 1), reveal: mk('r16float', 1) };
  if (samples > 1) { o.accumMS = mk('rgba16float', samples); o.revealMS = mk('r16float', samples); }
  o.accumView = o.accum.createView(); o.revealView = o.reveal.createView();
  if (samples > 1) { o.accumMSView = o.accumMS.createView(); o.revealMSView = o.revealMS.createView(); }
  o.bind = device.createBindGroup({ layout: oitPipe.getBindGroupLayout(0), entries: [
    { binding: 0, resource: o.accumView }, { binding: 1, resource: o.revealView }] });
  o.destroy = () => [o.accum, o.reveal, o.accumMS, o.revealMS].forEach(t => t && t.destroy());
  return o;
}
// 1 回分を描く: 空・地面・建物 → 木を重みつきでためる → 木を重ねる。
// t: { pipes, color, resolve（MSAA のとき画面）, depth, oit, ms（MSAA で描くか）, out（できあがりを書く所）, size（[幅, 高さ]） }
let aerialKey = '';       // 前にかすみの表を計算したときの条件（drawScene）
function drawScene(enc, frame, t, timestamps) {
  // 建物の影の地図（SHADOWS のとき）。描いたら、GPU の時間の測り始めはこのパスで
  let tsBegin = frame.shadow(enc, timestamps) ? null : timestamps;
  // かすみの表（fr は frameMain。画面の向きは同じなので、カーソルの下の点を探すときもこれを使う）。表はカメラ・
  // 太陽・色合い・雲（と雲の影の地図）だけで決まるので、それが前と同じなら計算しない（カメラを止めて波や夜景の車だけが
  // 動いている間は、毎コマ同じ表を計算し直していた）。計算したら、GPU の時間の測り始めはこのパスで
  const ak = frame.vp.join() + cam.pos.join() + atmoReady + look + (CN && cloudsOn && cloudReady) + shadowKey;
  if (ak !== aerialKey) {
    aerialKey = ak;
    const cp = enc.beginComputePass(tsBegin ? { timestampWrites: { querySet: tsBegin, beginningOfPassWriteIndex: 0 } } : undefined);
    cp.setPipeline(aerialPipe); cp.setBindGroup(0, lutGroup); cp.setBindGroup(1, groupAer);
    cp.dispatchWorkgroups(LUT / 4, LUT / 4, LUT / 4);
    cp.end();
    tsBegin = null;
  }
  const cloudsNow = CN && cloudsOn && cloudReady;
  if (CN && !cloudsNow) { skyGroup = noCloudGroup; cloudOverNow = null; }
  if (cloudsNow) {
    // 影の地図（カメラが 1 km 動いたときだけ）
    const anchor = shadowAnchor().join() + (atmoReady ? 'a' : '');
    if (anchor !== shadowKey) {
      shadowKey = anchor;
      const sp = enc.beginComputePass();
      sp.setPipeline(shadowPipe); sp.setBindGroup(0, shadowGroup); sp.setBindGroup(1, groupLut);
      sp.dispatchWorkgroups(512 / 8, 512 / 8);
      sp.end();
    }
    const c = cloudTarget(t.size[0], t.size[1]);
    const ready = atmoReady ? 'a' : '';
    const camKey = Array.from(frame.vp).join() + cam.pos.join() + ready;
    const sk = cloudAccumStep(c.sky, camKey, frame.vp, cam.pos, ready);
    const pc = enc.beginRenderPass({ colorAttachments: [{ view: sk.write, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }],
      timestampWrites: tsBegin ? { querySet: tsBegin, beginningOfPassWriteIndex: 0 } : undefined });
    pc.setPipeline(cloudPipe);
    c.sky._pcBG = c.sky._pcBG || [0, 1].map(idx => device.createBindGroup({ layout: cloudPassLayout, entries: [...noiseResources,
      { binding: 16, resource: c.sky.views[idx] }, { binding: 17, resource: { buffer: c.sky.uni } }] }));
    c.sky._skyBG = c.sky._skyBG || [0, 1].map(idx => device.createBindGroup({ layout: cloudLayout, entries: [
      { binding: 10, resource: c.sky.views[idx] }, { binding: 11, resource: cloudSampler }] }));
    const skIdx = sk.write === c.sky.views[0] ? 0 : 1;
    pc.setBindGroup(0, c.sky._pcBG[1 - skIdx]);
    pc.setBindGroup(1, groupMain); pc.draw(3);
    pc.end();
    skyGroup = c.sky._skyBG[skIdx];
    // カメラが地上 600 m（いちばん低い雲の層の底の少し下）より高いときは、地面や建物の手前の雲も
    cloudOverNow = geodetic(cam.pos)[2] > 600 ? { c, camKey, ready } : null;
  }
  const p1 = enc.beginRenderPass({
    colorAttachments: [{ view: t.color, resolveTarget: t.resolve, loadOp: 'clear', storeOp: t.resolve ? 'discard' : 'store',
      clearValue: [0, 0, 0, 1] }],
    depthStencilAttachment: { view: t.depth, depthLoadOp: 'clear', depthStoreOp: 'store', depthClearValue: 0,
      stencilLoadOp: 'clear', stencilStoreOp: 'store', stencilClearValue: 0 },
    // 描き始めの時刻は、雲を描くときは雲の画像のパスで記録する
    timestampWrites: tsBegin && !cloudsNow ? { querySet: tsBegin, beginningOfPassWriteIndex: 0 } : undefined,
  });
  frame.encode(p1, t.pipes, groupMain);
  p1.end();
  let overView = null;
  if (cloudsNow && cloudOverNow) {
    const { c, camKey, ready } = cloudOverNow, ov = cloudAccumStep(c.over, camKey, frame.vp, cam.pos, ready), k = t.ms ? 0 : 1;
    const po = enc.beginRenderPass({ colorAttachments: [{ view: ov.write, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }] });
    po.setPipeline(overPipes[k]);
    c.over._poBG = c.over._poBG || [new WeakMap(), new WeakMap()];
    let poPair = c.over._poBG[k].get(t.depthTex);
    if (!poPair) {
      const dv = t.depthOnlyView || t.depthTex.createView({ aspect: 'depth-only' });
      poPair = [0, 1].map(idx => device.createBindGroup({ layout: overLayouts[k], entries: [...noiseResources,
        { binding: 16, resource: c.over.views[idx] }, { binding: 17, resource: { buffer: c.over.uni } },
        { binding: t.ms ? 18 : 19, resource: dv }] }));
      c.over._poBG[k].set(t.depthTex, poPair);
    }
    po.setBindGroup(0, poPair[ov.hist === c.over.views[0] ? 0 : 1]);
    po.setBindGroup(1, groupMain); po.draw(3);
    po.end();
    overView = ov.write;
  }
  const o = t.oit, ms = t.ms;
  const p2 = enc.beginRenderPass({
    colorAttachments: [
      { view: ms ? o.accumMSView : o.accumView, resolveTarget: ms ? o.accumView : undefined,
        loadOp: 'clear', storeOp: ms ? 'discard' : 'store', clearValue: [0, 0, 0, 1] },
      { view: ms ? o.revealMSView : o.revealView, resolveTarget: ms ? o.revealView : undefined,
        loadOp: 'clear', storeOp: ms ? 'discard' : 'store', clearValue: [0, 0, 0, 0] }],
    depthStencilAttachment: { view: t.depth, depthReadOnly: true, stencilReadOnly: true },
  });
  frame.encode(p2, t.pipes, groupMain, { sky: false, opaque: false, splats: true });
  p2.end();
  const p3 = enc.beginRenderPass({ colorAttachments: [{ view: t.out, loadOp: 'load', storeOp: 'store' }],
    timestampWrites: timestamps ? { querySet: timestamps, endOfPassWriteIndex: 1 } : undefined });
  p3.setPipeline(oitPipe); p3.setBindGroup(0, o.bind); p3.draw(3);
  p3.end();
  if (overView) {
    const p4 = enc.beginRenderPass({ colorAttachments: [{ view: t.out, loadOp: 'load', storeOp: 'store' }] });
    p4.setPipeline(cloudCompPipe);
    const ovc = cloudOverNow.c.over;
    ovc._compBG = ovc._compBG || [0, 1].map(idx => device.createBindGroup({ layout: cloudCompLayout, entries: [
      { binding: 20, resource: ovc.views[idx] }, { binding: 11, resource: cloudSampler }] }));
    p4.setBindGroup(0, ovc._compBG[overView === ovc.views[0] ? 0 : 1]);
    p4.setBindGroup(1, groupMain); p4.draw(3);
    p4.end();
  }
}

// GPU の描画時間（timestamp-query）
let gpuMs = NaN;
const query = timing && {
  set: device.createQuerySet({ type: 'timestamp', count: 2 }),
  resolve: device.createBuffer({ size: 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC }),
  read: [0, 1, 2].map(() => ({ buf: device.createBuffer({ size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }), busy: false })),
};

// カーソルの下の点（建物も含める）: その 1 画素だけを 1 x 1 の的に描き直し（pickM で画面全体に広げる）、深度をバッファに
// 写して、GPU を待たずに届いたら使う。depth32float-stencil8 でないと深度を写せないので、そのときは地形だけ
const canPick = stencil32;
const pickColor = device.createTexture({ size: [1, 1], format: SCENE_FMT, usage: GPUTextureUsage.RENDER_ATTACHMENT });
const pickDepth = device.createTexture({ size: [1, 1], format: DEPTH, usage: GPUTextureUsage.RENDER_ATTACHMENT | (canPick ? GPUTextureUsage.COPY_SRC : 0) });
const pickBuf = device.createBuffer({ size: 256, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
let pickReq = null, pickBusy = false;
function rayAt(x, y, Wc, Hc) {         // CSS px
  const aspect = Wc / Hc, t = Math.tan(fovy(aspect) / 2);
  const nx = x / Wc * 2 - 1, ny = 1 - y / Hc * 2;
  const r = norm(cross(cam.dir, cam.up));
  return norm(add(add(cam.dir, mul(r, nx * t * aspect)), mul(cam.up, ny * t)));
}
// 地形だけの点（CPU で。地形の高さで、楕円体をふくらませて当て直す）
function pickTerrain(x, y) {
  const o = cam.pos, d = rayAt(x, y, canvas.clientWidth, canvas.clientHeight);
  let p = hitEllipsoid(o, d, 0);
  if (!p) return null;
  for (let i = 0; i < 4; i++) {
    const [lat, lon] = geodetic(p);
    const h = heightAt(lat / RAD, lon / RAD);
    if (h === undefined) break;
    const q = hitEllipsoid(o, d, h);
    if (!q) break;
    p = q;
  }
  return p;
}
function encodePick(enc, frame) {
  const { x, y } = pickReq.req, dpr = devicePixelRatio || 1;
  const nx = (2 * (x * dpr + 0.5)) / W - 1, ny = 1 - (2 * (y * dpr + 0.5)) / H;
  const PM = new Float64Array([W, 0, 0, 0, 0, H, 0, 0, 0, 0, 1, 0, -nx * W, -ny * H, 0, 1]);
  device.queue.writeBuffer(framePick, 0, frameData(frame.vp, PM));
  const pass = enc.beginRenderPass({
    colorAttachments: [{ view: pickColor.createView(), loadOp: 'clear', storeOp: 'discard', clearValue: [0, 0, 0, 0] }],
    depthStencilAttachment: { view: pickDepth.createView(), depthLoadOp: 'clear', depthStoreOp: 'store', depthClearValue: 0,
      stencilLoadOp: 'clear', stencilStoreOp: 'discard', stencilClearValue: 0 },
  });
  frame.encode(pass, pipesOne, groupPick, { sky: false });
  pass.end();
  enc.copyTextureToBuffer({ texture: pickDepth, aspect: 'depth-only' }, { buffer: pickBuf, bytesPerRow: 256 }, [1, 1]);
}
function finishPick(frame) {
  const r = pickReq; pickReq = null; pickBusy = true;
  const { x, y } = r.req, d = rayAt(x, y, canvas.clientWidth, canvas.clientHeight), pos = cam.pos.slice(), fwd = cam.dir.slice();
  pickBuf.mapAsync(GPUMapMode.READ).then(() => {
    const z = new Float32Array(pickBuf.getMappedRange(0, 4))[0];
    pickBuf.unmap(); pickBusy = false;
    let out = null;
    if (z > 0) {
      const dist = frame.near / z / dot(d, fwd);
      out = { p: add(pos, mul(d, dist)), onGlobe: false };
      const tp = pickTerrain(x, y);
      if (tp && len(sub(tp, pos)) <= dist + 0.5) out = { p: tp, onGlobe: true };
    } else {
      const tp = pickTerrain(x, y);
      out = tp ? { p: tp, onGlobe: true } : null;
    }
    lastPick = { x, y, at: performance.now(), r: out };
    r.resolve(out);
    if (pickReq) dirty = true;
  }, () => { pickBusy = false; r.resolve(null); });
}
let lastPick = null;
// 建物も含めたカーソルの下の点を、次に描くときに探す（Promise）
function pickAsync(x, y) {
  if (!canPick) { const p = pickTerrain(x, y); return Promise.resolve(p ? { p, onGlobe: true } : null); }
  // 同じ位置の要求がまだ待っていれば、それに相乗りする（打ち切らない）。gpu-ui.js はカーソルの下の点を、表示用と
  // ドラッグ用（requestHover）に同じ位置で続けて頼むので、前の要求を null で打ち切ると、ドラッグ用の点がいつも
  // null になり、建物の上でも地形だけで探していた
  return new Promise(resolve => {
    if (pickReq && pickReq.req.x === x && pickReq.req.y === y) { pickReq.all.push(resolve); return; }
    if (pickReq) pickReq.resolve(null);
    const all = [resolve];
    pickReq = { req: { x, y }, all, resolve: v => { for (const f of all) f(v); } };
    dirty = true;
  });
}

// カメラのまわりの夜の明るさ（夜景のとき）: カメラのいる所のズーム 10 の夜の明るさのタイル（/api/lights/。Black Marble。
// 1 画素 100 m ほど）を読み、カメラの位置のまわり半径 8 km ほどを重み付きで平均する（0〜1）。かすみの光（nightHaze）と、
// 雲の底の照り返し（gpu-clouds.js）に使う。カメラが 1.5 km ほど動いたら読み直す
let cityGlow = 0.6, cityKey = '';
const CITY_CLOUD = num('cityCloud', 0.1);   // ?cityCloud= で強さ（0.5 では夕焼けのようになった）
function updateCityGlow() {
  if (!NIGHT) return;
  const [lat, lon] = geodetic(cam.pos), n = 1 << 10;
  const fx = (lon / RAD + 180) / 360 * n, fy = (1 - Math.asinh(Math.tan(lat)) / Math.PI) / 2 * n;
  const x = Math.floor(fx), y = Math.floor(fy), px = (fx - x) * 256, py = (fy - y) * 256;
  const key = `${x}/${y}/${Math.round(px / 12)}/${Math.round(py / 12)}`;
  if (key === cityKey) return;
  cityKey = key;
  fetch(`/api/lights/10/${x}/${y}.png`).then(r => r.ok ? r.blob() : null).then(b => b && createImageBitmap(b)).then(bm => {
    if (!bm) return;
    if (cityKey !== key) { bm.close(); return; }
    const c = new OffscreenCanvas(256, 256), g = c.getContext('2d');
    try { g.drawImage(bm, 0, 0); } finally { bm.close(); }
    const d = g.getImageData(0, 0, 256, 256).data;
    let sum = 0, wsum = 0;
    for (let j = 0; j < 256; j += 2) for (let i = 0; i < 256; i += 2) {
      const r2 = ((i - px) ** 2 + (j - py) ** 2) / (40 * 40);
      if (r2 > 4) continue;
      const w = Math.exp(-r2);
      sum += w * d[(j * 256 + i) * 4]; wsum += w;
    }
    if (wsum > 0) { cityGlow = Math.min(1, sum / wsum / 200); dirty = true; }
  }).catch(() => {});
}

// 画面に描く
let stats = { draw: 0, fly: 0 }, cpuMs = 0, drawMode = '';   // drawMode: 最後のコマの描き方（move・waves・still）
function render() {
  const t0 = performance.now();
  resize();
  // 雲のノイズ: 雲を出すとき、できるまで毎コマ少しずつ作る
  if (CN && cloudsOn && !cloudReady && cloudPipesReady) cloudGenTick();
  const now = performance.now(), key = cam.pos.join() + cam.dir.join() + cam.up.join();
  if (key !== lastCam) { lastCam = key; movedAt = now; }
  const fast = SAMPLES > 1 && now - movedAt < STILL_MS;
  const frame = prepare(W, H, canvas.clientHeight, false, fast);
  updateCityGlow();
  device.queue.writeBuffer(frameMain, 0, frameData(frame.vp));
  const waves = SAMPLES > 1 && !fast && waveAnim();     // 波だけが動いている（animTex に 1 倍で描く）
  drawMode = fast ? 'move' : waves ? 'waves' : 'still';
  if (fast) { clearTimeout(stillTimer); stillTimer = setTimeout(() => { dirty = true; }, STILL_MS + 10); }
  const ms = fast ? null : msaaTex;
  const enc = device.createCommandEncoder();
  const screen = ctx.getCurrentTexture().createView();
  if (fast || waves) {
    // 縮めて描き、にじみを足しながら（にじみがなければそのまま）画面に引き伸ばす（波だけのときは元の大きさで）
    if (waves && !animTex) animTex = fastTextures(W, H, 1);
    const f = waves ? animTex : fastTex, view = f.colorView;
    drawScene(enc, frame, { pipes: pipesOne, color: view, depth: f.depthView, depthOnlyView: f.depthOnlyView, oit: f.oit, ms: false, out: view, size: [f.w, f.h], depthTex: f.depth }, query && query.set);
    // 光芒を足し（足した画面は光芒の側のテクスチャ）、にじみを足しながら（なければそのまま）画面に引き伸ばす
    const sunR = godraySun(frame.vp), useBloom = looks.activeBloom(look);
    const base = looks.apply(enc, f.color, f.depth, false, f.w, f.h, screenU(frame, f.w, f.h), f.color, look, light);
    const src = (godrays && godrays.apply(enc, base, f.depth, false, f.w, f.h, sunR)) || base;
    if (useBloom) bloom.apply(enc, src, screen, f.w, f.h, BLOOM_THRESHOLD, BLOOM_STRENGTH);
    else blit(enc, HDR ? hdrTonePipe : pipeFor(format, 'fs'), src === f.color ? f.colorView : src.createView(), screen);
  } else {
    const target = sceneView || screen;
    drawScene(enc, frame, { pipes: pipesMain, color: ms ? msaaView : target, resolve: ms ? target : undefined,
      depth: depthView, depthOnlyView, oit: oitMain, ms: SAMPLES > 1 && !!ms, out: target, size: [W, H], depthTex }, query && query.set);
    if (sceneTex) {
      // 光芒を足す（にじみもあれば、光芒を足した画面ににじみを足す）
      const sunR = godraySun(frame.vp), useBloom = looks.activeBloom(look);
      // 夜景の間接光・水面の映り込み・3D の霧・点の明かりのきらめき
      let src = looks.apply(enc, sceneTex, depthTex, SAMPLES > 1, W, H, screenU(frame, W, H), sceneTex, look, light);
      if (godrays) {
        if (HDR || useBloom) src = godrays.apply(enc, src, depthTex, SAMPLES > 1, W, H, sunR) || src;
        else if (godrays.apply(enc, src, depthTex, SAMPLES > 1, W, H, sunR, screen)) src = null;
      }
      if (useBloom) bloom.apply(enc, src, screen, W, H, BLOOM_THRESHOLD, BLOOM_STRENGTH);
      else if (src) blit(enc, HDR ? hdrTonePipe : pipeFor(format, 'fs'), src === sceneTex ? sceneView : src.createView(), screen);
    }
  }
  const picking = pickReq && !pickBusy && canPick;
  if (picking) encodePick(enc, frame);
  let rb = null;
  if (query) {
    enc.resolveQuerySet(query.set, 0, 2, query.resolve, 0);
    rb = query.read.find(r => !r.busy);
    if (rb) enc.copyBufferToBuffer(query.resolve, 0, rb.buf, 0, 16);
  }
  device.queue.submit([enc.finish()]);
  if (picking) finishPick(frame);
  if (rb) {
    rb.busy = true;
    rb.buf.mapAsync(GPUMapMode.READ).then(() => {
      const t = new BigUint64Array(rb.buf.getMappedRange());
      gpuMs = Number(t[1] - t[0]) / 1e6;
      rb.buf.unmap(); rb.busy = false;
    }, () => { rb.busy = false; });
  }
  stats = { msaa: fast ? 1 : SAMPLES, draw: frame.n, fly: frame.nf, selMs, selCount, selGround: selSplit[0], selFly: selSplit[1], upMs };
  cpuMs = performance.now() - t0;
  rendered++;
}

// スクリーンショット: 画面とは別に、W x H（アンチエイリアスなし。4K を 4 倍で描くと GPU のメモリが足りなくなる）に描いて
// 読み戻す。タイルの細かさは写す大きさに合わせる（ただし今の画面の 2 倍の細かさまで。4K だと細かいタイルを 800 枚近く
// 読もうとして、1 分以上かかった）。読み終えて落ち着く（0.1 秒ごとに 3 回続けて読み込みがない）まで待つ。読み込みが
// 進まなくなったら（2.5 秒、残りが減らない）待たずに撮る（最大 12 秒。間に合わない所は、読んである粗いタイルで写す）
let shooting = null;
async function shot(SW, SH) {
  const lim = device.limits.maxTextureDimension2D, f = Math.min(1, lim / Math.max(SW, SH));
  SW = Math.round(SW * f); SH = Math.round(SH * f);
  const color = device.createTexture({ size: [SW, SH], format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
  const depth = device.createTexture({ size: [SW, SH], format: DEPTH, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
  const dpr = devicePixelRatio || 1;
  let oit = null, scene = null, chain = null, gchain = null, extra = null;
  const cssH = Math.min(SH / dpr, canvas.clientHeight * 2);
  shooting = { SW, SH, cssH };
  try {
    const t0 = performance.now();
    let calm = 0;
    let best = Infinity, stall = 0;
    while (performance.now() - t0 < 12000) {
      prepare(SW, SH, cssH, true);       // 選んで読む（描かない）
      const left = active + flyActive + uploads.length;
      calm = left === 0 ? calm + 1 : 0;
      if (calm >= 3) break;
      // 読み込みが進まなくなった（2.5 秒、残りが減らない）ら、待たずに撮る
      if (left < best) { best = left; stall = 0; } else if (++stall >= 25) break;
      await new Promise(r => setTimeout(r, 100));
    }
    const frame = prepare(SW, SH, cssH, true);
    device.queue.writeBuffer(frameMain, 0, frameData(frame.vp));
    const enc = device.createCommandEncoder();
    oit = oitTextures(SW, SH, 1);
    if (HDR || godrays || looks.any) scene = device.createTexture({ size: [SW, SH], format: SCENE_FMT, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
    const view = (scene || color).createView();
    drawScene(enc, frame, { pipes: pipesOne, color: view, depth: depth.createView(), oit, ms: false, out: view, size: [SW, SH], depthTex: depth });
    if (scene) {
      const useBloom = looks.activeBloom(look);
      extra = looks.applyOnce(enc, scene, depth, SW, SH, screenU(frame, SW, SH), scene, look, light);
      let src = extra.src;
      const sunR = godraySun(frame.vp);
      if (godrays) {
        gchain = godrays.applyOnce(enc, src, depth, false, SW, SH, sunR, (HDR || useBloom) ? undefined : color.createView());
        if (gchain && (HDR || useBloom)) src = gchain.out;
      }
      if (useBloom) chain = bloom.applyOnce(enc, src, color.createView(), SW, SH, BLOOM_THRESHOLD, BLOOM_STRENGTH);
      else if (!gchain || HDR) blit(enc, HDR ? hdrTonePipe : pipeFor(format, 'fs'), src.createView(), color.createView());
    }
    const bpr = Math.ceil(SW * 4 / 256) * 256;
    const buf = device.createBuffer({ size: bpr * SH, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    enc.copyTextureToBuffer({ texture: color }, { buffer: buf, bytesPerRow: bpr }, [SW, SH]);
    device.queue.submit([enc.finish()]);
    await buf.mapAsync(GPUMapMode.READ);
    const src = new Uint8Array(buf.getMappedRange()), img = new ImageData(SW, SH), bgra = format === 'bgra8unorm';
    for (let y = 0; y < SH; y++) {
      for (let x = 0; x < SW; x++) {
        const s = y * bpr + x * 4, d = (y * SW + x) * 4;
        img.data[d] = src[s + (bgra ? 2 : 0)]; img.data[d + 1] = src[s + 1]; img.data[d + 2] = src[s + (bgra ? 0 : 2)]; img.data[d + 3] = 255;
      }
    }
    buf.unmap(); buf.destroy();
    const c = document.createElement('canvas');
    c.width = SW; c.height = SH;
    c.getContext('2d').putImageData(img, 0, 0);
    return c;
  } finally {
    color.destroy(); depth.destroy(); if (oit) oit.destroy(); if (scene) scene.destroy(); if (chain) chain.destroy(); if (gchain) gchain.destroy(); if (extra) extra.chains.forEach(c => c.destroy());
    shooting = null; sel = null; dirty = true;
  }
}

// ---------------------------------------------------------------- 毎コマ

// 動き（操作や読み込み）があるときだけ描く。読み込みだけが進んでいるときは 100 ms ごとに間引く（毎コマ描くと GPU が
// 埋まり、HEVC の展開が進まない）
let last = performance.now(), lastLoadFrame = 0, rendered = 0;
// 描くパイプラインができるまでの間: 描かずに、0.1 秒ごとにタイルを選んで読み始めるだけ（GPU に載せて描くのはできてから）
let prefetchAt = -Infinity;
function prefetch(now) {
  if (now - prefetchAt < 100) return;
  prefetchAt = now;
  const dpr = devicePixelRatio || 1;
  const w = Math.max(1, Math.round(canvas.clientWidth * dpr)), h = Math.max(1, Math.round(canvas.clientHeight * dpr));
  const aspect = w / h, wvp = viewProj(w, h, SEL_WIDE).vp;
  selectGround(wvp, h, aspect);
  selectFlyover(frustumPlanes(wvp), canvas.clientHeight, aspect);
}
function tick(now) {
  if (!pipesMain || !upReady) {
    try {
      prefetch(now);
      // 載せるのに使うパイプラインができていれば、描けるようになる前から、届いたタイルを GPU に載せておく（画面に描く
      // パイプラインができるのは 1 秒ほどたってから。前はそれまで載せずに待ち、できてから 0.6 秒ほど載せ続けていた）
      if (upReady) {
        flyUploads();
        for (const u of groundUploads.splice(0, GROUND_UPLOADS_PER_FRAME)) groundUpload(u);
        flushUploads();
      }
    } catch (e) { console.error(e); }
    requestAnimationFrame(tick);
    return;
  }
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  const busy = GE.beforeFrame ? GE.beforeFrame(dt) : false;
  // 選び直すべきなのに、まだ選び直していないとき（selStale）も、読み込み中と同じに 0.1 秒おきに描く（タイルが届いても、
  // 前に選んでから SEL_SOFT_MS たっていないと選び直さない。そのまま何も起きないと描くのが止まり、遠くの地面が粗いまま残った）
  const loading = active > 0 || flyActive > 0 || uploads.length > 0 || selStale;
  if (!shooting && (dirty || busy || (loading && now - lastLoadFrame > 100))) {
    dirty = false;
    if (loading) lastLoadFrame = now;
    try { render(); } catch (e) { console.error(e); }
  }
  requestAnimationFrame(tick);
}

Object.assign(GE, {
  cfg, cam, setView, fovy, geoid, heightAt, pickTerrain, pickAsync, canvas, rayAt,
  lastPick: () => lastPick, readyLog: () => readyLog, flyLog: () => flyLog,
  // 調べる用: Flyover のタイルの状態ごとの数（読み込み中・失敗・空・載せた など）
  flyStates: () => { const n = {}; const walk = t => { n[t.state] = (n[t.state] || 0) + 1; if (t.kids) t.kids.forEach(walk); }; flyRoots.forEach(walk); return n; }, capturedOf, capturedKnown, z20Key, shot, rawMode: RAW,
  redraw: () => { dirty = true; }, rendered: () => rendered,
  cloudsAvailable: CN, clouds: () => cloudsOn,
  setClouds: on => { cloudsOn = on; try { localStorage.setItem('clouds', on ? '1' : '0'); } catch (e) { /* */ } dirty = true; },
  look: () => look, appleOnly: APPLE_ONLY, setLook: name => {
    if (APPLE_ONLY) return;
    look = name; try { localStorage.setItem('look', name); } catch (e) { /* */ }
    // apple と google で画面の形式（HDR）が変わるときは、読み込み直して描き方を作り直す（?look= があれば書き換える）
    if (params.get('hdr') !== '0' && !light && ATMOSPHERE && (name === 'google') !== HDR) {
      // （?look= がないときは同じ URL になり、# の後ろだけの移動とみなされて読み込み直さないので reload）
      const u = new URL(location.href);
      if (u.searchParams.has('look')) { u.searchParams.set('look', name); location.replace(u.href); } else location.reload();
      return;
    }
    dirty = true;
  },
  atmosphere: ATMOSPHERE, mode2D: false,
  pending: () => active + flyActive + uploads.length + groundUploads.length, shooting: () => !!shooting,
  stats: () => ({ gpuMs, cpuMs, drawMode, atmo: atmoInfo, clouds: cloudInfo, season: { ...seasonStat }, hevcDecode: { ...hevcStat }, ...stats, groundTiles: loadedCount, flyModels, flyActive, uploads: uploads.length, groundUploads: groundUploads.length, upSubmits, active,
    memMB: { ground: mem.ground / 1048576, fly: mem.fly / 1048576 }, hevc, bc: BC, opfs: opfsCache ? opfsCache.stats() : null }),
});
// 夜景では車の光を動かすので、止まっていても 0.1 秒ごとに描き直す（?traffic=0 で止める）
if (NIGHT && TRAFFIC) setInterval(() => { dirty = true; }, 100);
// 水面の波を動かす（google のとき）。毎秒 20 コマ（波はゆっくりなので、30 コマと見分けにくく、GPU の時間が 3 分の 2 になる）
if (WATER) setInterval(() => { if (waveAnim() && !document.hidden) dirty = true; }, 50);
const pipesP = upReadyP.then(startPipes);
requestAnimationFrame(tick);
await pipesP;
return GE;
})();
