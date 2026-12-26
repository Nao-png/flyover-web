// WebGPU 版のビューア（gpu.html）の描画。Cesium を使わずに、Apple の衛星画像を貼った地球儀の地面、新しい Flyover の
// 3D の建物とスプラット、空と大気を描く。操作と画面の部品は gpu-ui.js（ここが用意する GE を使う）。
// シェーダーの文字列は gpu-shaders.js、写真のテクスチャは gpu-textures.js、地面のタイルは gpu-ground.js、Flyover の建物の
// タイルは gpu-flyover.js に分けてあり、ここはそれらを呼んで、パイプラインを作り、毎コマ描く。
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
let dirty = true, carsDirty = false;       // carsDirty: 車と電車が動いただけ（動かないものは描き直さなくてよい。下の sameScene）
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
// 画面の 1 CSS px を、縦横何画素で描くか。?res=0.75 などで、画面の解像度の何倍で描くか（0.25〜1、既定 1。小さくすると軽くなり、
// ブラウザーが画面の大きさに引き伸ばす）。スクリーンショット（shot）は縮めない
const RES = Math.min(Math.max(num('res', 1), 0.25), 1);
const pixelRatio = () => (devicePixelRatio || 1) * RES;
// 読む順（Flyover と地面のタイル）。?loadorder=center で前の順（画面の中央に近いものから）。ふだんはカメラに近いものから
const LOAD_CENTER = params.get('loadorder') === 'center';

// ---------------------------------------------------------------- シェーダー（gpu-shaders.js）

// 昼の google と ?light= のために足した描き方（gpu-day-look.js）を読み込んでいるか（apple 専用のページでは読み込まない）
const DAY_LOOK = typeof dayAerial === 'function';
// 空の雲（gpu-clouds.js。takram の three-geospatial の雲を移したもの）。?clouds=0.4 などで雲の量（0〜1、既定 0.3）、
// ?clouds=0 で雲の仕組みごとなし。apple 専用のページでは雲を出さない（gpu-clouds.js も読み込まない）
const CLOUDS = APPLE_ONLY ? 0 : Math.min(Math.max(num('clouds', 0.3), 0), 1);
// 雲を出すか（設定画面と C キーで切り替える。選んだものはブラウザーに取っておく）
let cloudsOn = (() => { try { return localStorage.getItem('clouds') !== '0'; } catch (e) { return true; } })();
// 水面の波を動かすか（波の作り方と水面の描き方は gpu-water.js）。
// ?light= の光で色合いが google のときは波が動く（fr.ngrid.w が時刻。描き続けるので重い）。?light= のない昼は止めておく（水面が画面に
// なくても描き直し続け、その間は MSAA を使わないので、止まった画面の建物の縁がぎざぎざになった）。?waveAnim=1 で昼や apple でも動かし、?waveAnim=0 で
// 止める。
const WAVE_WIND = num('wind', 3), WAVE_ANIM_PARAM = params.get('waveAnim');
const waveAnim = () => WATER && (WAVE_ANIM_PARAM === '1' || (WAVE_ANIM_PARAM !== '0' && look === 'google' && !!light));
const { LUT, CLOUD, ATMO_BASE_WGSL, ATMO_WGSL, AERIAL_CS, GLOBE_WGSL, WATER_WGSL, FLY_WGSL, OIT_WGSL, MIP_WGSL, EXT_WGSL } = gpuRenderWGSL({
  light, NIGHT, NIGHTLIKE, DUSK_K, WATER, SHADOWS, SHADOW_N, WINDOWS_ON, NIGHT_T, HDR, HDR_NIGHT, ATMO, HAZE_LOBES, season,
  CLIPD, DAY_LOOK, CLOUDS, WAVE_WIND, num,
  // 雲の見た目（gpu-clouds.js）: ?cloudstyle=takram で前の見た目（apple の昼も新しい見た目）
  CLOUD_STYLE: params.get('cloudstyle') || '' });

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
  { binding: 9, visibility: FR, texture: {} }, { binding: 10, visibility: FR, texture: {} }] });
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
// 雲の画像（縦横 1/3。?clouddiv=2 で細かく、?clouddiv=4 で粗く）。空の分（sky）と、地面や建物の手前の分（over）。どちらも 2 枚を交互に使い（前のコマの画像を
// 読んで、もう 1 枚に書く）、カメラが止まっている間はコマを重ねて平均する
const CLOUD_DIV = Math.min(Math.max(num('clouddiv', 3), 1), 8);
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
        { format: 'r16float', blend: { color: { srcFactor: 'one', dstFactor: 'one' }, alpha: { srcFactor: 'one', dstFactor: 'one' } } },
        { format: 'rg16float', blend: { color: { srcFactor: 'one', dstFactor: 'one' }, alpha: { srcFactor: 'one', dstFactor: 'one' } } }] },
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
//
// 順番: 止まった画面のもの（pipesMain）ができたら描き始め、動かしている間に使う MSAA なしのもの（pipesOne）と雲は、そのあとに
// 作る。pipesOne ができるまでは、動かしている間も pipesMain で描く
let pipesMain = null, oitPipe = null, pipesOne = null;
const startPipes = () => Promise.all([makePipes(SAMPLES),
  device.createRenderPipelineAsync({ layout: 'auto', vertex: { module: oitModule, entryPoint: 'vs' },
    fragment: { module: oitModule, entryPoint: 'fs', targets: [{ format: SCENE_FMT, blend: {
      color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha' }, alpha: { srcFactor: 'zero', dstFactor: 'one' } } }] },
    primitive: { topology: 'triangle-list' } })])
  .then(([main, oit]) => { oitPipe = oit; pipesMain = main; if (SAMPLES === 1) pipesOne = main; });
const startPipesOne = () => SAMPLES === 1 ? null : makePipes(1).then(one => { pipesOne = one; dirty = true; });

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
// 地図の置き方 w から、今のカメラを原点にした位置で引く行列を作る
function sunShadowM(w) {
  const { lx, ly, s, R, cx, cy, zr, zTop } = w;
  const m = new Float32Array(16);
  for (let c = 0; c < 3; c++) { m[c * 4] = lx[c] / R; m[c * 4 + 1] = ly[c] / R; m[c * 4 + 2] = -s[c] / zr; }
  m[12] = (dot(cam.pos, lx) - cx) / R; m[13] = (dot(cam.pos, ly) - cy) / R; m[14] = (zTop - dot(cam.pos, s) + 0.5) / zr; m[15] = 1;
  return m;
}
// 影の地図の行列（カメラを原点にした位置から。x・y は -1〜1、深さは太陽に近いほど 0）を決める。fly: 描くタイル
function sunShadowFit(fly, nf, fast = false) {
  if (!SHADOWS || !nf) { sunShadow.m = null; return; }
  // 操作中（fast）はカメラが大きく動くまで前回の 4096x4096 シャドウマップを再利用し、静止時に高精度更新する
  if (fast && sunShadow._lastM && sunShadow._lastSun === atmoSun[0] + ',' + atmoSun[1] && sunShadow._lastCam) {
    const dx = cam.pos[0] - sunShadow._lastCam[0], dy = cam.pos[1] - sunShadow._lastCam[1], dz = cam.pos[2] - sunShadow._lastCam[2];
    if (dx * dx + dy * dy + dz * dz < (sunShadow._lastR * 0.2) ** 2) {
      // 行列はカメラを原点にした位置から引くので、前の行列をそのまま使うと、カメラの動いた分だけ影の地図を引く所がずれる
      // （ズームで数百 m ずれ、街じゅうが影に入って一瞬暗くなった）。地図はそのままで、行列の平行移動だけ今のカメラで作り直す
      sunShadow.m = sunShadowM(sunShadow._w);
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
  // 地図の置き方（地球に固定した値。zTop: 太陽の向きにいちばん手前の深さ。カメラからの深さ + カメラの深さ）
  const w = { lx, ly, s, R, cx, cy, zr: zmax - zmin + 1, zTop: zmax + dot(cam.pos, s) };
  const m = sunShadowM(w);
  sunShadow.m = m; sunShadow.texel = texel;
  sunShadow._w = w; sunShadow._lastM = m; sunShadow._lastTexel = texel; sunShadow._lastR = R;
  sunShadow._lastSun = atmoSun[0] + ',' + atmoSun[1];
  sunShadow._lastCam = cam.pos.slice();
}
// 影の地図を描く（行列と描くタイルが前と同じなら描かない）。n: 地面のタイルの数（一様な値の並びで建物はその後ろ）
function sunShadowDraw(enc, fly, n, nf, ts) {
  if (!sunShadowPipe || !sunShadow.m) return false;
  // 地図の置き方（地球に固定した値）が前と同じなら描き直さない（カメラが動くと行列の平行移動は変わるが、地図の中身は同じ）
  const w = sunShadow._w, wk = [w.R, w.cx, w.cy, w.zr, w.zTop, ...w.s].join();
  let same = sunShadow._wk === wk && sunShadow._nf === nf;
  if (same && sunShadow._tk) for (let j = 0; j < nf; j++) {
    const o = j * 3;
    if (sunShadow._tk[o] !== fly[j].t.key || sunShadow._tk[o + 1] !== fly[j].mask || sunShadow._tk[o + 2] !== fly[j].t.model.prims.length) { same = false; break; }
  }
  if (same) return false;
  sunShadow._wk = wk; sunShadow._nf = nf;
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

// ---------------------------------------------------------------- テクスチャ（gpu-textures.js）

const TX = makePhotoTextures(device, { params, BC, NIGHT, mipModule, extModule, mipSampler });
const { mem, flushUploads, dropTexture, decodeImage, pipeFor, blit, makeMips, bitmapTexture, upReadyP, opfsCache,
  bcTextureFromBytes, bcYuv, yuvTextures, frameTextures, dropFrames, planeTextures, tex1,
  noRoad, noArea, noDir, noLight, white, whiteR } = TX;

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
// 雲のパイプラインを裏で作る。作るのに時間がかかり、同時に作るとほかのパイプラインが待たされるので、建物などを描く
// パイプラインができてから呼ぶ（下の pipesOneP）
function startCloudPipes() {
  if (!CN) return;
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
    if (light && light.sun && !light.check && !light.fixed) Object.assign(lightNow, SUNLIGHT.light(data, light.sun[1]));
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

// ---------------------------------------------------------------- 地面のタイル（gpu-ground.js）

const MAX_DRAW = 4096, U_STRIDE = 256;
const uniformBuffer = device.createBuffer({ size: MAX_DRAW * U_STRIDE, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
const uniformData = new Float32Array(MAX_DRAW * U_STRIDE / 4);

const GR = makeGround(device, { cam, fovy, hostBase, NIGHT, LOAD_CENTER, groundLayout, linear, uniformBuffer, TERRAIN_MAX, geoTile, sampleHeight,
  dropTexture, decodeImage, bitmapTexture, yuvTextures, tex1, noLight, changed: () => { dirty = true; selStale = true; } });
const { indices, indexBuffer, heightRange, UNKNOWN_RANGE, GROUND_UPLOADS_PER_FRAME, groundUploads, groundUpload,
  frustumPlanes, sphereOut, selectGround } = GR;

// ---------------------------------------------------------------- Flyover の 3D の建物（gpu-flyover.js）

const FL = await makeFlyover(device, { cfg, params, cam, fovy, hostBase, geoid, light, NIGHT, WATER, season, seasonStat, seasonWorker, seasonMark,
  LOAD_CENTER, flyLayout, linear, repeat, uniformBuffer, waveView, waveSampler, TX, GR,
  redraw: () => { dirty = true; }, restale: () => { selStale = true; }, changed: () => { selStale = dirty = true; },
  isStill: now => now - movedAt >= STILL_MS });
// 走る車と電車（gpu-traffic.js。高岡専用のビューア takaoka.html のように、ページが読み込んだときだけ）。形を作るのに 0.2 秒ほど
// かかるので、タイルを読み始めてから作る（下の「毎コマ」）
let TF = null;
const { RAW, hevcStat, flySphere, flyRoots, uploads, capturedKnown, z20Key, capturedOf, readyLog, flyLog, selectFlyover, flyUploads } = FL;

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
  // 道路や水面の画像があとから付いたら（FL.mapsRev）、描く命令の束と、タイルごとの値と、取っておいた絵を作り直す
  if (sel.maps !== FL.mapsRev) {
    if (sel.maps !== undefined) { sel._bundles = null; lastUniSel = null; }
    sel.maps = FL.mapsRev;
    if (kept.maps !== sel.maps) { kept.maps = sel.maps; kept.data = null; }
  }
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
          ? { colorFormats: ['rgba16float', 'r16float', 'rg16float'], depthStencilFormat: DEPTH, depthReadOnly: true, stencilReadOnly: true, sampleCount: isMs ? SAMPLES : 1 }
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
  return { vp, near, n, nf, list, fly, encode, shadow: (enc, ts) => sunShadowDraw(enc, fly, n, nf, ts) };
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
// 被写界深度（gpu-dof.js）: ?dof=1 などで強さ（最大のぼけの半径。1 で画面の高さの 1.2%）、?focus= でピントの距離 [m]（なければ
// 画面の真ん中に合わせる）。F キーか設定画面で入れる・切る。切っても強さ（dofSize）は覚えておき、入れると元の強さに戻る。
// ?dofoff=1 なら、強さだけ ?dof= で決めて、切った状態で始める（設定画面が使う）
const dofPass = typeof makeDof === 'function' ? makeDof(device, HDR ? SCENE_FMT : format, HDR) : null;
let dofSize = num('dof', 0) > 0 ? num('dof', 0) : 1;
let dofK = dofPass && num('dof', 0) > 0 && params.get('dofoff') !== '1' ? dofSize : 0;
const DOF_FOCUS = Math.max(num('focus', 0), 0);
const dofU = (near, oit) => ({ strength: dofK * 0.012, focus: DOF_FOCUS, near, splat: oit.sdepthView });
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
  const dpr = pixelRatio();
  const w = Math.max(1, Math.round(canvas.clientWidth * dpr)), h = Math.max(1, Math.round(canvas.clientHeight * dpr));
  if (w === W && h === H) return;
  W = canvas.width = w; H = canvas.height = h;
  if (msaaTex) msaaTex.destroy();
  dropKept();
  if (depthTex) depthTex.destroy();
  if (fastTex) fastTex.destroy();
  if (animTex) { animTex.destroy(); animTex = null; }
  if (sceneTex) sceneTex.destroy();
  // にじみや明るさの曲線などを足すときは、いったんこの画像に描いてから画面に重ねる
  sceneTex = HDR || godrays || looks.any || dofK > 0 ? device.createTexture({ size: [W, H], format: SCENE_FMT, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING }) : null;
  sceneView = sceneTex ? sceneTex.createView() : null;
  fastTex = SAMPLES > 1 ? fastTextures(W, H) : null;
  msaaTex = SAMPLES > 1 ? device.createTexture({ size: [W, H], format: SCENE_FMT, sampleCount: SAMPLES,
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST }) : null;
  msaaView = msaaTex ? msaaTex.createView() : null;
  depthTex = device.createTexture({ size: [W, H], format: DEPTH, sampleCount: SAMPLES,
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST });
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
  // sdepth: 木の奥行き（被写界深度が使う）
  const o = { accum: mk('rgba16float', 1), reveal: mk('r16float', 1), sdepth: mk('rg16float', 1) };
  if (samples > 1) { o.accumMS = mk('rgba16float', samples); o.revealMS = mk('r16float', samples); o.sdepthMS = mk('rg16float', samples); }
  o.accumView = o.accum.createView(); o.revealView = o.reveal.createView(); o.sdepthView = o.sdepth.createView();
  if (samples > 1) { o.accumMSView = o.accumMS.createView(); o.revealMSView = o.revealMS.createView(); o.sdepthMSView = o.sdepthMS.createView(); }
  o.bind = device.createBindGroup({ layout: oitPipe.getBindGroupLayout(0), entries: [
    { binding: 0, resource: o.accumView }, { binding: 1, resource: o.revealView }] });
  o.destroy = () => [o.accum, o.reveal, o.sdepth, o.accumMS, o.revealMS, o.sdepthMS].forEach(t => t && t.destroy());
  return o;
}
// 1 回分を描く: 空・地面・建物 → 木を重みつきでためる → 木を重ねる。
// t: { pipes, color, resolve（MSAA のとき画面）, depth, oit, ms（MSAA で描くか）, out（できあがりを書く所）, size（[幅, 高さ]） }
let aerialKey = '';       // 前にかすみの表を計算したときの条件（drawScene）
// 動かないもの（空・地面・建物）を描いた結果を取っておく。車と電車だけが動いている間は、毎コマそれを写して、車だけを
// 描き足す（前は、変わらない建物と地面を毎コマ描き直していて、GPU の時間の 6 割ほどを使っていた）。取っておくのは
// MSAA の色と深さそのままなので、できる絵は全部描いたときと同じ。使うのは、画面ごとの値（カメラ・明るさなど）・描く
// タイル・影・かすみの表が前のコマと同じで、雲の平均も取り終えたときだけ。画面が大きいときはメモリを使いすぎるので
// しない（1 画素 48 バイトほど）。?keep=0 でしない
const KEEP = params.get('keep') !== '0' && SAMPLES > 1, KEEP_MAX_PX = 4.2e6;
const kept = { color: null, depth: null, ready: false, data: null, list: null, fly: null, group: null, hits: 0 };
let sceneChanged = true, frameNow = null;    // sceneChanged: 車と電車のほかに描き直すわけがあった、frameNow: このコマの画面ごとの値
function dropKept() {
  if (kept.color) { kept.color.destroy(); kept.depth.destroy(); }
  Object.assign(kept, { color: null, depth: null, ready: false, data: null });
}
// 動かないものが前のコマと同じか（同じでなければ、このコマのものを覚える）
function sameScene(frame) {
  const list = [], fly = [];
  for (let i = 0; i < frame.n; i++) { const e = frame.list[i]; list.push(e.t.bind, e.t.vbuf, e.fallback, ...e.rect); }
  for (let j = 0; j < frame.nf; j++) fly.push(frame.fly[j].t.model, frame.fly[j].mask);
  const eq = (a, b) => !!a && a.length === b.length && a.every((v, i) => v === b[i]);
  const same = !sceneChanged && kept.group === groupMain && eq(kept.data, frameNow) && eq(kept.list, list) && eq(kept.fly, fly);
  Object.assign(kept, { data: frameNow, list, fly, group: groupMain });
  if (!same) kept.ready = false;
  return same;
}
function drawScene(enc, frame, t, timestamps) {
  // 建物の影の地図（SHADOWS のとき）。描いたら、GPU の時間の測り始めはこのパスで
  let tsBegin = frame.shadow(enc, timestamps) ? null : timestamps;
  // 動かないものを取っておいてよいか（keep）、取っておいたものを使えるか（hit）
  let keep = !!t.keep && sameScene(frame) && tsBegin === timestamps;
  // かすみの表（fr は frameMain。画面の向きは同じなので、カーソルの下の点を探すときもこれを使う）。表はカメラ・
  // 太陽・色合い・雲（と雲の影の地図）だけで決まるので、それが前と同じなら計算しない（カメラを止めて波や夜景の車だけが
  // 動いている間は、毎コマ同じ表を計算し直していた）。計算したら、GPU の時間の測り始めはこのパスで
  const ak = frame.vp.join() + cam.pos.join() + atmoReady + look + (CN && cloudsOn && cloudReady) + shadowKey;
  if (ak !== aerialKey) {
    aerialKey = ak; keep = false;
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
      shadowKey = anchor; keep = false;
      const sp = enc.beginComputePass();
      sp.setPipeline(shadowPipe); sp.setBindGroup(0, shadowGroup); sp.setBindGroup(1, groupLut);
      sp.dispatchWorkgroups(512 / 8, 512 / 8);
      sp.end();
    }
    const c = cloudTarget(t.size[0], t.size[1]);
    const ready = atmoReady ? 'a' : '';
    const camKey = Array.from(frame.vp).join() + cam.pos.join() + ready;
    if (!(keep && kept.ready)) {      // 取っておいたものには、平均し終えた雲の空も入っている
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
      if (c.sky.n < 64) keep = false;
    }
    // カメラが地上 600 m（いちばん低い雲の層の底の少し下）より高いときは、地面や建物の手前の雲も
    cloudOverNow = geodetic(cam.pos)[2] > 600 ? { c, camKey, ready } : null;
  }
  if (!keep) kept.ready = false;
  const depthLoad = { view: t.depth, depthLoadOp: 'load', depthStoreOp: 'store', stencilLoadOp: 'load', stencilStoreOp: 'store' };
  const hit = keep && kept.ready, whole = { width: t.size[0], height: t.size[1] };
  if (hit) {
    kept.hits++;
    // 写す時間も測るよう、空のパスで測り始めを記録する
    if (tsBegin) enc.beginComputePass({ timestampWrites: { querySet: tsBegin, beginningOfPassWriteIndex: 0 } }).end();
    enc.copyTextureToTexture({ texture: kept.color }, { texture: t.colorTex }, whole);
    enc.copyTextureToTexture({ texture: kept.depth }, { texture: t.depthTex }, whole);
  } else {
    const p1 = enc.beginRenderPass({
      colorAttachments: [{ view: t.color, resolveTarget: keep ? undefined : t.resolve, loadOp: 'clear', storeOp: t.resolve && !keep ? 'discard' : 'store',
        clearValue: [0, 0, 0, 1] }],
      depthStencilAttachment: { view: t.depth, depthLoadOp: 'clear', depthStoreOp: 'store', depthClearValue: 0,
        stencilLoadOp: 'clear', stencilStoreOp: 'store', stencilClearValue: 0 },
      // 描き始めの時刻は、雲を描くときは雲の画像のパスで記録する
      timestampWrites: tsBegin && !cloudsNow ? { querySet: tsBegin, beginningOfPassWriteIndex: 0 } : undefined,
    });
    frame.encode(p1, t.pipes, groupMain);
    if (TF && !keep) TF.draw(p1, frame.vp, t.ms ? SAMPLES : 1, groupMain, t.size[1]);
    p1.end();
    if (keep) {
      if (!kept.color) {
        const make = fmt => device.createTexture({ size: t.size, format: fmt, sampleCount: SAMPLES,
          usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST });
        kept.color = make(SCENE_FMT); kept.depth = make(DEPTH);
      }
      enc.copyTextureToTexture({ texture: t.colorTex }, { texture: kept.color }, whole);
      enc.copyTextureToTexture({ texture: t.depthTex }, { texture: kept.depth }, whole);
      kept.ready = true;
    }
  }
  if (keep) {
    const pc = enc.beginRenderPass({ colorAttachments: [{ view: t.color, resolveTarget: t.resolve, loadOp: 'load', storeOp: 'discard' }],
      depthStencilAttachment: depthLoad });
    if (TF) TF.draw(pc, frame.vp, SAMPLES, groupMain, t.size[1]);
    pc.end();
  }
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
        loadOp: 'clear', storeOp: ms ? 'discard' : 'store', clearValue: [0, 0, 0, 0] },
      { view: ms ? o.sdepthMSView : o.sdepthView, resolveTarget: ms ? o.sdepthView : undefined,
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
  const { x, y } = pickReq.req, dpr = pixelRatio();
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
  const fast = SAMPLES > 1 && pipesOne && now - movedAt < STILL_MS;
  const frame = prepare(W, H, canvas.clientHeight, false, fast);
  updateCityGlow();
  frameNow = frameData(frame.vp).slice();
  device.queue.writeBuffer(frameMain, 0, frameNow);
  // 車と電車を進める。車と電車だけが動いている間も、止まった画面と同じく MSAA で描く（1 倍で描くと、小さな灯火や車の縁が
  // 画素の格子をまたぐたびにちらついた）
  if (TF) TF.update(now);
  const waves = SAMPLES > 1 && pipesOne && !fast && waveAnim();     // 波だけが動いている（animTex に 1 倍で描く）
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
    let src = (godrays && godrays.apply(enc, base, f.depth, false, f.w, f.h, sunR)) || base;
    if (dofK > 0) src = dofPass.apply(enc, src, f.depth, false, f.w, f.h, dofU(frame.near, f.oit));
    if (useBloom) bloom.apply(enc, src, screen, f.w, f.h, BLOOM_THRESHOLD, BLOOM_STRENGTH);
    else blit(enc, HDR ? hdrTonePipe : pipeFor(format, 'fs'), src === f.color ? f.colorView : src.createView(), screen);
  } else {
    const target = sceneView || screen;
    drawScene(enc, frame, { pipes: pipesMain, color: ms ? msaaView : target, resolve: ms ? target : undefined,
      depth: depthView, depthOnlyView, oit: oitMain, ms: SAMPLES > 1 && !!ms, out: target, size: [W, H], depthTex,
      colorTex: msaaTex, keep: KEEP && !!ms && !!TF && TF.active && W * H <= KEEP_MAX_PX }, query && query.set);
    if (sceneTex) {
      // 光芒を足す（にじみもあれば、光芒を足した画面ににじみを足す）
      const sunR = godraySun(frame.vp), useBloom = looks.activeBloom(look);
      // 夜景の間接光・水面の映り込み・3D の霧・点の明かりのきらめき
      let src = looks.apply(enc, sceneTex, depthTex, SAMPLES > 1, W, H, screenU(frame, W, H), sceneTex, look, light);
      if (godrays) {
        if (HDR || useBloom || dofK > 0) src = godrays.apply(enc, src, depthTex, SAMPLES > 1, W, H, sunR) || src;
        else if (godrays.apply(enc, src, depthTex, SAMPLES > 1, W, H, sunR, screen)) src = null;
      }
      if (dofK > 0) src = dofPass.apply(enc, src, depthTex, SAMPLES > 1, W, H, dofU(frame.near, oitMain));
      if (useBloom) bloom.apply(enc, src, screen, W, H, BLOOM_THRESHOLD, BLOOM_STRENGTH);
      else if (src) blit(enc, HDR ? hdrTonePipe : pipeFor(format, 'fs'), src === sceneTex ? sceneView : src.createView(), screen);
    }
  }
  const picking = pickReq && !pickBusy && canPick && pipesOne;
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
  await pipesOneP;
  const lim = device.limits.maxTextureDimension2D, f = Math.min(1, lim / Math.max(SW, SH));
  SW = Math.round(SW * f); SH = Math.round(SH * f);
  const color = device.createTexture({ size: [SW, SH], format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
  const depth = device.createTexture({ size: [SW, SH], format: DEPTH, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
  const dpr = devicePixelRatio || 1;
  let oit = null, scene = null, chain = null, gchain = null, extra = null, dchain = null;
  const cssH = Math.min(SH / dpr, canvas.clientHeight * 2);
  shooting = { SW, SH, cssH };
  try {
    const t0 = performance.now();
    let calm = 0;
    let best = Infinity, stall = 0;
    while (performance.now() - t0 < 12000) {
      prepare(SW, SH, cssH, true);       // 選んで読む（描かない）
      const left = GR.active + FL.flyActive + uploads.length;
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
    if (HDR || godrays || looks.any || dofK > 0) scene = device.createTexture({ size: [SW, SH], format: SCENE_FMT, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
    const view = (scene || color).createView();
    drawScene(enc, frame, { pipes: pipesOne, color: view, depth: depth.createView(), oit, ms: false, out: view, size: [SW, SH], depthTex: depth });
    if (scene) {
      const useBloom = looks.activeBloom(look);
      extra = looks.applyOnce(enc, scene, depth, SW, SH, screenU(frame, SW, SH), scene, look, light);
      let src = extra.src;
      const sunR = godraySun(frame.vp);
      if (godrays) {
        gchain = godrays.applyOnce(enc, src, depth, false, SW, SH, sunR, (HDR || useBloom || dofK > 0) ? undefined : color.createView());
        if (gchain && (HDR || useBloom || dofK > 0)) src = gchain.out;
      }
      if (dofK > 0) { const d = dofPass.applyOnce(enc, src, depth, false, SW, SH, dofU(frame.near, oit)); dchain = d.chain; src = d.out; }
      if (useBloom) chain = bloom.applyOnce(enc, src, color.createView(), SW, SH, BLOOM_THRESHOLD, BLOOM_STRENGTH);
      else if (!gchain || HDR || dofK > 0) blit(enc, HDR ? hdrTonePipe : pipeFor(format, 'fs'), src.createView(), color.createView());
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
    color.destroy(); depth.destroy(); if (oit) oit.destroy(); if (scene) scene.destroy(); if (chain) chain.destroy(); if (gchain) gchain.destroy(); if (dchain) dchain.destroy(); if (extra) extra.chains.forEach(c => c.destroy());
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
  const dpr = pixelRatio();
  const w = Math.max(1, Math.round(canvas.clientWidth * dpr)), h = Math.max(1, Math.round(canvas.clientHeight * dpr));
  const aspect = w / h, wvp = viewProj(w, h, SEL_WIDE).vp;
  selectGround(wvp, h, aspect);
  selectFlyover(frustumPlanes(wvp), canvas.clientHeight, aspect);
  if (TF) TF.prefetch();
}
function tick(now) {
  if (!pipesMain || !TX.upReady) {
    try {
      prefetch(now);
      // 載せるのに使うパイプラインができていれば、描けるようになる前から、届いたタイルを GPU に載せておく（画面に描く
      // パイプラインができるのは 1 秒ほどたってから。前はそれまで載せずに待ち、できてから 0.6 秒ほど載せ続けていた）
      if (TX.upReady) {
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
  const loading = GR.active > 0 || FL.flyActive > 0 || uploads.length > 0 || selStale;
  if (!shooting && (dirty || carsDirty || busy || (loading && now - lastLoadFrame > 100))) {
    sceneChanged = dirty || !!busy;
    dirty = carsDirty = false;
    if (loading) lastLoadFrame = now;
    try { render(); } catch (e) { console.error(e); }
  }
  requestAnimationFrame(tick);
}

// 描くパイプラインを作り始め、タイルを読み始めてから、それを待つ間に、車と電車の形を作る
const pipesP = upReadyP.then(startPipes);
const pipesOneP = pipesP.then(() => { const one = startPipesOne(); startCloudPipes(); return one; });
pipesOneP.catch(e => console.error(e));
prefetch(performance.now());
await Promise.resolve();
if (typeof makeTraffic === 'function') TF = makeTraffic(device, { params, cam, hostBase, FL, heightAt, ATMO_WGSL, frameLayout,
  SCENE_FMT, DEPTH, SAMPLES, NIGHT, NIGHTLIKE, DUSK_K, HDR, fovy, pipesAfter: samples => samples === 1 && SAMPLES > 1 ? pipesP : upReadyP });

Object.assign(GE, {
  cfg, cam, setView, fovy, geoid, heightAt, traffic: TF, pickTerrain, pickAsync, canvas, rayAt,
  lastPick: () => lastPick, readyLog: () => readyLog, flyLog: () => flyLog,
  // 調べる用: Flyover のタイルの状態ごとの数（読み込み中・失敗・空・載せた など）
  flyStates: () => { const n = {}; const walk = t => { n[t.state] = (n[t.state] || 0) + 1; if (t.kids) t.kids.forEach(walk); }; flyRoots.forEach(walk); return n; }, capturedOf, capturedKnown, z20Key, shot, rawMode: RAW,
  redraw: () => { dirty = true; }, rendered: () => rendered,
  // 被写界深度: dof() で今の強さ（0 なら切ってある）、setDof(k) で強さを変える（0 で切る）、
  // dofSize() は切っていても覚えている強さ、toggleDof() で、その強さのまま入れる・切る
  dofAvailable: !!dofPass, dof: () => dofK, dofSize: () => dofSize, toggleDof: () => GE.setDof(dofK > 0 ? 0 : dofSize),
  setDof: k => { if (!dofPass) return; const had = dofK > 0; dofK = Math.max(k, 0); if (dofK > 0) dofSize = dofK; if (!had && dofK > 0 && !sceneTex) W = 0; dirty = true; },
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
  pending: () => GR.active + FL.flyActive + uploads.length + groundUploads.length, shooting: () => !!shooting,
  stats: () => ({ gpuMs, cpuMs, kept: kept.hits, drawMode, atmo: atmoInfo, clouds: cloudInfo, season: { ...seasonStat }, hevcDecode: { ...hevcStat }, ...stats, groundTiles: GR.loadedCount, flyModels: FL.flyModels, flyActive: FL.flyActive, uploads: uploads.length, groundUploads: groundUploads.length, upSubmits: TX.upSubmits, active: GR.active,
    memMB: { ground: mem.ground / 1048576, fly: mem.fly / 1048576 }, hevc: FL.hevc, traffic: TF && TF.stats(), bc: BC, opfs: opfsCache ? opfsCache.stats() : null }),
});
// 夜景では車の光を動かすので、止まっていても 0.1 秒ごとに描き直す（?traffic=0 で止める）
if (NIGHT && TRAFFIC) setInterval(() => { dirty = true; }, 100);
// 水面の波を動かす（google のとき）。毎秒 20 コマ（波はゆっくりなので、30 コマと見分けにくく、GPU の時間が 3 分の 2 になる）
if (WATER) setInterval(() => { if (waveAnim() && !document.hidden) dirty = true; }, 50);
// 車と電車を動かす（近くに走っているものがあるときと、道路と線路を読んでいる間だけ、毎秒 30 コマ）
if (TF && TF.on) setInterval(() => { if (!document.hidden && (TF.active || TF.pending)) carsDirty = true; }, 33);
requestAnimationFrame(tick);
await pipesP;
return GE;
})();
