// WebGPU 版のビューアに、走る車と電車を足す（高岡専用のビューア takaoka.html で使う。ページが TRAFFIC_CONFIG を決めたときだけ動く）。
// 1. 道路と線路: 画面の真ん中に見える地面のまわりの、ズーム 14 のタイル 2 x 2 枚（1 枚は 2 km ほど）の道路・線路・駅を
//    サーバーから受け取る（/api/ways。osm.py の ways。OpenStreetMap のデータ）。線を交わる点で切って、道のつながり（グラフ）にする。
//    タイルの端で切れた線は 3 m 以内の端どうしを継ぎ、道の途中に突き当たる行き止まりの端は 3 m 以内の道へ継ぐ
//    （ベクタータイルでは、まっすぐな道の途中の交差点の点が間引かれていることがある）。折れ線の角は丸める
// 2. 車: 一方通行と車線（左側通行かどうかはサーバーが教える）を守り、交差点では、まっすぐ進む向きと太い道を選びやすくして
//    ランダムに曲がる（一方通行の行き止まりなど、入ると出られない道には入らない）。曲がり角は、入る車線と出る車線の線を
//    曲がり具合が少しずつ変わる曲線でつなぎ（実際の右左折の跡の、直線・クロソイド・円弧の形に近いもの）、その半径で決まる
//    速さ（横向きの加速度 A_LAT）まで落として曲がる。車体の向きは、前の車軸が車線の上を進み、後ろの車軸が横へすべらずに
//    ついていく動きで決める（後ろの車輪が内側を通る）。大きめの道が 3 方向以上から集まる交差点には信号（2 組の向きが
//    交互に青）、細い道から太い道へ出るところは一時停止。加速度は IDM（前の車や停止線とのすき間と速さの差から、早めに
//    少しずつブレーキをかける）で決め、さらに少しずつ変える。交差点で横から来る車はよけない。区画の端から出ていった車は、
//    区画の端から入ってくる車になる。進む先に電車の車体があれば（路面電車の後ろや、踏切に来る電車）その手前で止まり、
//    踏切は、渡った先に空きがなければ手前で待つ
// 3. 電車: 側線や車庫の線を除いた線路の網の上を、先の辺を決めながら走る。分かれ目のあいだの区間ごとに、入っている電車と
//    その向きを数え、単線の区間へは、その先の行き違いのできる所まで入れると決まってから入る。複線は左側を走り、終点には
//    1 編成だけ入って折り返す。区画の端では外へ出ていき、複線の反対側の線路を戻ってくる。駅（路面電車は停留場）の
//    近くでは、少しずつ速度を落として止まる。路面電車は、線路の上を同じ向きに走る前の車にもついて走る。地図の複線は
//    間隔が狭いので、描くときに少し離す。どの電車を走らせるかは TRAFFIC_CONFIG.train
// 4. 高さ: 写真の 3D の地面の高さ（gpu-flyover.js の groundAt。ズーム FINE_Z 以上のタイルで分かる所だけ描く）。
//    橋の上は、橋の両端の地面の高さをつなぐ（下の川面に沈まないよう）。トンネルの中は描かない。
//    電車は、サーバーが写真の 3D から線路ごとに測った高さ（/api/rails、flyover/rails.py）を使う。地面の高さは区切りの
//    中の低い所なので、盛り土や高架の上では沈み、読み込んだタイルの細かさでも変わる。測ったものが届くまでと、ない所だけ使う
// 5. 描く: 形は gpu-vehicles.js（箱などを組み合わせたもの）。電車は、写真の 3D に写っている止まった電車を切り出したもの
//    （TRAFFIC_CONFIG.carved。/api/carve.bin、flyover/carve.py）があれば、それに写真を貼って描き、夜の灯火と、写真の欠けた
//    運転台だけを組み立てた形で重ねる（その赤い面とガラスには、側面の写真から切り取った絵を貼る）。駐車場の車を切り出した
//    ものも同じ。形ごとにインスタンスでまとめて描く。色の仕上げ（かすみ・HDR・夜）は
//    建物の写真と同じ関数（ATMO_WGSL）を通す。夜は進む向きの前照灯と後ろの尾灯、電車とバスの窓が光る。
//    遠くて 1 画素より小さい灯火は弱める（画素の格子をまたぐたびに見えたり消えたりして、ちらつくので）
// makeTraffic の o: params（URL の値）、cam（カメラ）、hostBase（サーバー）、FL（gpu-flyover.js。groundAt を使う）、heightAt（地形の高さ）、
// ATMO_WGSL・frameLayout（色の仕上げのシェーダーと、その画面ごとの値の形）、SCENE_FMT・DEPTH・SAMPLES（描く先の形）、
// NIGHT・NIGHTLIKE・DUSK_K・HDR（見た目の設定）、fovy（縦の画角）、pipesAfter（パイプラインを作り始める時。写真を載せるものや建物を描くものを
// 待たせないよう、MSAA の数ごとの Promise）。返す active は「近くに走っているものがある」（描き直し続ける）で、そのつど読む。
// V キー（gpu-ui.js）で出す・消す（toggle）。?cars=0 で、消した状態で始める。?ncars= で車の数の上限（既定 1200）
'use strict';
function makeTraffic(device, o) {
const { RAD, sub, add, mul, cross, norm, len, ecef, geodetic, hitEllipsoid } = GM;
const { params, cam, hostBase, FL, heightAt, ATMO_WGSL, frameLayout, SCENE_FMT, DEPTH, SAMPLES, NIGHT, NIGHTLIKE, DUSK_K, HDR, fovy, pipesAfter } = o;
const CFG = typeof TRAFFIC_CONFIG !== 'undefined' ? TRAFFIC_CONFIG : null;
if (!CFG || typeof makeVehicleMeshes !== 'function') return { on: false, active: false, pending: false, prefetch() {}, update() {}, draw() {}, toggle() {}, stats: () => null };

const Z = 14;                 // 道路と線路のタイルのズーム
const MAX_ALT = 4000;         // カメラが地面からこれより高いときは読まない・描かない [m]
const DRAW_R = 2500;          // カメラからこの距離までのものを描く [m]
const FINE_Z = 17;            // 高さがこのズーム以上の Flyover のタイルで分かる所だけ描く
const MAX_INST = 4096;
const MAX_CARS = Math.max(0, Number(params.get('ncars')) || 1200);
const LANE_W = 3.2;

// ---------------------------------------------------------------- 形
const { MAT, meshes } = makeVehicleMeshes();
// 写真から切り出した形（CFG.carved。形の名前 -> 切り出し方か、同じ切り出し方を使うほかの名前）を使う形には、重ねて描く形
// （名前#lamp）も作る: 夜の灯火（前照灯と尾灯）だけを抜き出したもの。写真の端を切り落とした（trim）ときは、その端の
// 運転台を組み立てたもの（灯火も含む）。under [m] があれば、組み立てた形のその高さより下（台車と床下）。それと、車体の内側の板
const CARVED = CFG.carved || {};
const LAMP_ONLY = 16;
// 細かい形（gpu-models.js。車体の面と、窓や塗り分けの絵）。ここの meshes には、夜の灯火だけを入れる
const MODELS = typeof makeVehicleModels === 'function' ? makeVehicleModels(MAT, LAMP_ONLY) : null;
if (MODELS) Object.assign(meshes, MODELS.meshes);
const PHOTO_PAINT = 32;   // 写真と同じく、光の向きで暗くしない印（写真に足す運転台。色は写真の側面から取ったもの）
// 三角形 v（頂点 3 つ x 7 個の値）の s * x >= x1 の側を out に足す（面で切る。法線と材質はそのまま。ax = 2 なら高さ z で）
function clipX(v, s, x1, out, ax = 0) {
  const P = [0, 7, 14].map(o => v.slice(o, o + 7)), d = P.map(p => s * p[ax] - x1);
  const poly = [];
  for (let i = 0; i < 3; i++) {
    const a = P[i], b = P[(i + 1) % 3], da = d[i], db = d[(i + 1) % 3];
    if (da >= 0) poly.push(a);
    if ((da >= 0) !== (db >= 0)) { const t = da / (da - db); poly.push(a.map((x, k) => k < 3 ? x + (b[k] - x) * t : x)); }
  }
  for (let i = 1; i + 1 < poly.length; i++) out.push(...poly[0], ...poly[i], ...poly[i + 1]);
}
const carvedSpec = n => typeof CARVED[n] === 'string' ? CARVED[CARVED[n]] : CARVED[n];
// 組み立てた形のない名前（写真から切り出した車など）は、base の形を実物の大きさ L・W・H に伸び縮みさせて作る
// （写真を読めないときに描く形と、灯火を抜き出す元）
for (const n of Object.keys(CARVED)) {
  const spec = carvedSpec(n), b = spec && spec.base && meshes[spec.base];
  if (meshes[n] || !b) continue;
  const k = [spec.L / b.len, spec.W / b.wid, spec.H / b.hgt], v = b.verts.slice();
  for (let i = 0; i < v.length; i += 7) { for (let j = 0; j < 3; j++) { v[i + j] *= k[j]; v[i + 3 + j] /= k[j]; } const l = Math.hypot(v[i + 3], v[i + 4], v[i + 5]) || 1; for (let j = 3; j < 6; j++) v[i + j] /= l; }
  meshes[n] = { verts: v, count: b.count, len: spec.L, wid: spec.W, hgt: spec.H };
}
for (const n of Object.keys(CARVED)) {
  const m = meshes[n], spec = carvedSpec(n);
  if (!m || !spec) continue;
  const keep = [], x1 = m.len / 2 - (spec.trim || 0);
  for (let t = 0; t < m.count; t += 3) {
    const v = m.verts.slice(t * 7, t * 7 + 21), mat = v[6];
    if (spec.trim) {
      if (mat === MAT.GREY && Math.min(v[2], v[9], v[16]) >= m.hgt - 0.05) continue;   // 屋根の機器（写真にあるので足さない）
      if (mat === MAT.PAINT || mat === MAT.ACCENT) for (let k = 6; k < 21; k += 7) v[k] = MAT.PAINT + PHOTO_PAINT;
      clipX(v, 1, x1, keep);                     // 前の端
      if (!spec.half) clipX(v, -1, x1, keep);    // 後ろの端（2 車体の 1 車体なら、後ろはつなぎ目なので写真のまま）
    } else if (mat === MAT.HEAD || mat === MAT.TAIL) {
      for (let k = 6; k < 21; k += 7) v[k] += LAMP_ONLY;       // 光っていないときは描かない印
      keep.push(...v);
    } else if (spec.under && Math.max(v[2], v[9], v[16]) <= spec.under) {
      keep.push(...v);         // 床の下（台車と車輪、床下の機器。写真の 3D では写っていない）
    } else if (spec.under && spec.hug && Math.min(v[2], v[9], v[16]) < spec.under) {
      clipX(v, -1, -spec.under, keep, 2);   // hug なら、under をまたぐ三角形も under で切って足す（写真の下の端まで届くよう）
    }
  }
  // 車体の少し内側に板（写真の面の穴から、向こうが透けて見えないよう）: 両側面と、端（2 車体の 1 車体なら、つなぎ目の
  // 側だけ。運転台を組み立てたものにした端には付けない）
  // （写真の側面は、キハ 40 では真ん中から 1.25 m ほどの所にあり、外から 0.2 m ほど内側。板はそれよりさらに内側に置く）
  const z0 = 0.5, z1 = m.hgt - 0.45, hw = m.wid / 2 - 0.4;
  const quad = (a, b, c, d, n, mat) => { const q = [a, b, c, d].map(p => [...p, ...n, mat]); keep.push(...q[0], ...q[1], ...q[2], ...q[0], ...q[2], ...q[3]); };
  // （spec.nose: 前の細くなる鼻の長さ [m]。板は鼻の始めまで）
  const xa = spec.half ? -m.len / 2 + 0.15 : -m.len / 2 + 0.3, xb = spec.trim ? m.len / 2 - spec.trim : m.len / 2 - (spec.nose || 0.3);
  // 側面は車体の色（小さな穴が目立たないよう）、端は暗い色
  if (!spec.base && spec.panels !== false) {      // 電車だけ（車は丸く、トラックは運転台が荷台より低くて、板が形からはみ出すので付けない）
    for (const s of [1, -1]) quad([xa, s * hw, z0], [xb, s * hw, z0], [xb, s * hw, z1], [xa, s * hw, z1], [0, s, 0], MAT.PAINT + PHOTO_PAINT);
    quad([xa, -hw, z0], [xa, hw, z0], [xa, hw, z1], [xa, -hw, z1], [-1, 0, 0], MAT.DARK);
    if (!spec.trim) quad([xb, -hw, z0], [xb, hw, z0], [xb, hw, z1], [xb, -hw, z1], [1, 0, 0], MAT.DARK);
  }
  meshes[n + '#lamp'] = { verts: new Float32Array(keep), count: keep.length / 7, len: m.len, wid: m.wid, hgt: m.hgt };
  // 運転台や車体の下に側面の写真を切り貼りするとき（spec.parts）に重ねる形: 車体の色の面とガラスを除いたもの（灯火や
  // 黒い枠など）
  if (spec.parts) {
    const rest = [];
    for (let i = 0; i < keep.length; i += 21) {
      const mt = keep[i + 6] % LAMP_ONLY;
      if (mt !== MAT.PAINT && mt !== MAT.GLASS && !(mt === MAT.DARK && spec.parts.black)) rest.push(...keep.slice(i, i + 21));
    }
    meshes[n + '#lampx'] = { verts: new Float32Array(rest), count: rest.length / 7, len: m.len, wid: m.wid, hgt: m.hgt };
  }
}
const names = Object.keys(meshes), meshIx = new Map(names.map((n, i) => [n, i]));
let total = 0;
const first = names.map(n => { const f = total; total += meshes[n].count; return f; });
const all = new Float32Array(total * 7);
names.forEach((n, i) => all.set(meshes[n].verts, first[i] * 7));
const vbuf = device.createBuffer({ size: all.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
device.queue.writeBuffer(vbuf, 0, all);

// インスタンス: pos（カメラを原点に）, rear（後ろの端の灯火: 1 前照灯、-1 尾灯、0 なし）, fwd, kind（0 車、1 電車）, up, 長さ,
// color（車体の色）, 幅, accent（帯などの色）, front（前の端の灯火）
const INST_F = 20;
const instData = new Float32Array(MAX_INST * INST_F);
const instBuf = device.createBuffer({ size: instData.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
const uniBuf = device.createBuffer({ size: 80, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
const layout = device.createBindGroupLayout({ entries: [
  { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
  { binding: 1, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } }] });
const group = device.createBindGroup({ layout, entries: [{ binding: 0, resource: { buffer: instBuf } }, { binding: 1, resource: { buffer: uniBuf } }] });
const NK = NIGHT ? 1 : NIGHTLIKE ? DUSK_K : 0;     // 夜らしさ（明かりをつけ、車体を暗くする）

const WGSL = /* wgsl */`${ATMO_WGSL}
struct Inst { pos: vec3f, rear: f32, fwd: vec3f, kind: f32, up: vec3f, pad0: f32, color: vec3f, pad1: f32, accent: vec3f, front: f32 };
struct TU { vp: mat4x4f, px: vec4f };      // px.x: 距離 1 m での 1 画素の大きさ [m]
@group(0) @binding(0) var<storage, read> inst: array<Inst>;
@group(0) @binding(1) var<uniform> tu: TU;
struct V { @builtin(position) pos: vec4f, @location(0) lp: vec3f, @location(1) n: vec3f, @location(2) rel: vec3f,
  @location(3) at: vec3f, @location(4) as_: vec3f, @location(5) @interpolate(flat) id: u32, @location(6) @interpolate(flat) mat: u32 };
@vertex fn vs(@location(0) p: vec3f, @location(1) n0: vec3f, @location(2) mat: f32, @builtin(instance_index) ii: u32) -> V {
  let I = inst[ii];
  let left = cross(I.up, I.fwd);
  let rel = I.pos + I.fwd * p.x + left * p.y + I.up * p.z;
  var o: V;
  let clip = tu.vp * vec4f(rel, 1.0);
  o.pos = fr.pickM * clip;
  o.lp = p; o.n = I.fwd * n0.x + left * n0.y + I.up * n0.z; o.rel = rel; o.id = ii; o.mat = u32(mat + 0.5);
  let a = aerialLut(clip, rel);
  o.at = a.t; o.as_ = a.s;
  return o;
}
fn toLin(c: vec3f) -> vec3f { return pow(c, vec3f(2.2)); }
@fragment fn fs(i: V) -> @location(0) vec4f {
  let I = inst[i.id];
  let n = normalize(i.n);
  let m = i.mat % ${LAMP_ONLY}u;
  let photoPaint = (i.mat & ${PHOTO_PAINT}u) != 0u;
  var paint = I.color;
  var glass = false;
  var lamp = vec3f(0.0);
  // 灯火の状態: この面のある端（前 +x か後ろ -x）が、進む向きの先頭（1）か最後尾（-1）か
  let endState = select(I.rear, I.front, i.lp.x > 0.0);
  let fp = length(i.rel) * tu.px.x;                        // 1 画素の大きさ [m]
  let lampK = clamp(0.12 / max(fp, 1e-4), 0.0, 1.0);        // 灯火（10 cm ほど）が 1 画素より小さいほど弱く
  switch m {
    case ${MAT.GLASS}u: { glass = true; }
    case ${MAT.WIN}u: { glass = true; if (I.kind > 0.5) { lamp = vec3f(1.5, 1.25, 0.85) * 0.35; } }
    case ${MAT.DARK}u: { paint = vec3f(0.045, 0.047, 0.05); }
    case ${MAT.GREY}u: { paint = vec3f(0.42, 0.43, 0.45); }
    case ${MAT.HUB}u: { paint = vec3f(0.55, 0.56, 0.58); }
    case ${MAT.WHITE}u: { paint = vec3f(0.86, 0.87, 0.88); }
    case ${MAT.ACCENT}u: { paint = I.accent; }
    case ${MAT.COPPER}u: { paint = vec3f(0.55, 0.33, 0.18); }     // 銅色（E7 系の鼻の線）
    case ${MAT.SIGN}u: { paint = vec3f(0.03); lamp = vec3f(1.6, 0.9, 0.2) * 0.5; }
    case ${MAT.HEAD}u: {
      paint = vec3f(0.78, 0.8, 0.82);
      if (endState > 0.5) { lamp = vec3f(3.0, 2.9, 2.5) * lampK; }
    }
    case ${MAT.TAIL}u: {
      paint = vec3f(0.42, 0.05, 0.04);
      if (endState < -0.5) { lamp = vec3f(2.0, 0.1, 0.04) * lampK; }
    }
    default: {}
  }
  let up = normalize(i.rel + fr.camPos.xyz);
  let sun = normalize(fr.sun.xyz);
  let ndl = max(dot(n, sun), 0.0);
  let sky = 0.3 + 0.16 * dot(n, up);
  let v = -normalize(i.rel);
  let h = normalize(sun + v);
  let spec = pow(max(dot(n, h), 0.0), 40.0) * ndl;
  var lin = toLin(paint) * (sky + 0.85 * ndl) + vec3f(0.06) * spec;
  // 写真の側面の色は日の光がもう入っているので、そのまま（形が分かるよう、少しだけ向きで変える）
  if (photoPaint && m == ${MAT.PAINT}u) { lin = toLin(paint) * (0.88 + 0.12 * dot(n, up)) + vec3f(0.06) * spec; }
  if (glass) {
    let fres = 0.04 + 0.6 * pow(1.0 - max(dot(n, v), 0.0), 5.0);
    lin = vec3f(0.01, 0.012, 0.016) * (sky + ndl) + vec3f(0.32, 0.36, 0.42) * fres * sky + vec3f(0.5) * spec;
  }
  let nk = ${NK.toFixed(3)};
  // 写真の形に重ねる灯火は、光っているときだけ描く
  if ((i.mat & ${LAMP_ONLY}u) != 0u && (nk <= 0.0 || dot(lamp, lamp) == 0.0)) { discard; }
  lin = lin * mix(1.0, 0.035, nk) + lamp * nk;
  ${NIGHTLIKE ? 'return vec4f(atmoApplyLin(lin, i.at, i.as_ + nightHaze() * (1.0 - i.at)), 1.0);'
    : HDR ? 'return vec4f(atmoApplyHdr(untone(lin), i.at, i.as_), 1.0);'
      : 'return vec4f(atmoApplyLin(lin, i.at, i.as_), 1.0);'}
}`;
const module = device.createShaderModule({ code: WGSL });
const pipes = new Map();
const pipeFor = samples => {
  if (!pipes.has(samples)) {
    pipes.set(samples, null);
    pipesAfter(samples).then(() => device.createRenderPipelineAsync({
      layout: device.createPipelineLayout({ bindGroupLayouts: [layout, frameLayout] }),
      vertex: { module, entryPoint: 'vs', buffers: [{ arrayStride: 28, attributes: [
        { shaderLocation: 0, offset: 0, format: 'float32x3' }, { shaderLocation: 1, offset: 12, format: 'float32x3' },
        { shaderLocation: 2, offset: 24, format: 'float32' }] }] },
      fragment: { module, entryPoint: 'fs', targets: [{ format: SCENE_FMT }] },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'greater' },
      multisample: { count: samples },
    })).then(p => pipes.set(samples, p)).catch(e => console.warn('車のパイプラインを作れない:', e));
  }
  return pipes.get(samples);
};
pipeFor(SAMPLES); pipeFor(1);

// ---------------------------------------------------------------- 細かい形（gpu-models.js）と、車の下の影
// 形の番号 -> [最初の頂点, 数]。頂点は位置 3・法線 3・絵の位置 2。絵は 2 枚の層（色と、性質: 赤 ガラス、緑 夜に灯る窓、青 車の色）
const models = new Map();
let modelBuf = null, modelGroup = null;
const modelPipes = new Map(), shadePipes = new Map();
const modelLayout = device.createBindGroupLayout({ entries: [
  { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { viewDimension: '2d-array' } },
  { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: {} }] });
const MODEL_WGSL = WGSL.slice(0, WGSL.indexOf('struct V {')) + /* wgsl */`
@group(2) @binding(0) var art: texture_2d_array<f32>;
@group(2) @binding(1) var asamp: sampler;
struct V { @builtin(position) pos: vec4f, @location(0) uv: vec2f, @location(1) n: vec3f, @location(2) rel: vec3f,
  @location(3) at: vec3f, @location(4) as_: vec3f, @location(5) @interpolate(flat) id: u32 };
@vertex fn vs(@location(0) p: vec3f, @location(1) n0: vec3f, @location(2) uv: vec2f, @builtin(instance_index) ii: u32) -> V {
  let I = inst[ii];
  let left = cross(I.up, I.fwd);
  let rel = I.pos + I.fwd * p.x + left * p.y + I.up * p.z;
  var o: V;
  let clip = tu.vp * vec4f(rel, 1.0);
  o.pos = fr.pickM * clip;
  o.uv = uv; o.n = I.fwd * n0.x + left * n0.y + I.up * n0.z; o.rel = rel; o.id = ii;
  let a = aerialLut(clip, rel);
  o.at = a.t; o.as_ = a.s;
  return o;
}
@fragment fn fs(i: V) -> @location(0) vec4f {
  let I = inst[i.id];
  let kind = textureSample(art, asamp, i.uv, 1).rgb;
  let base = textureSample(art, asamp, i.uv, 0).rgb * mix(vec3f(1.0), I.color, kind.b);
  let n = normalize(i.n);
  let v = -normalize(i.rel);
  let up = normalize(i.rel + fr.camPos.xyz);
  let sun = normalize(fr.sun.xyz);
  let ndl = max(dot(n, sun), 0.0);
  // 空からの光は上を向くほど強い。地面に近い所は暗い
  let sky = 0.36 + 0.2 * dot(n, up);
  var lin = pow(base, vec3f(2.2)) * (sky + 0.72 * ndl);
  // 映り込み: 上は空、下は道の色。ガラスは強く、塗装は斜めに見たときだけ
  let r = reflect(-v, n);
  let e = dot(r, up);
  let env = mix(vec3f(0.07, 0.068, 0.065), mix(vec3f(0.5, 0.57, 0.65), vec3f(0.17, 0.29, 0.5), clamp(e * 1.4, 0.0, 1.0)), smoothstep(-0.06, 0.12, e));
  let fres = pow(1.0 - max(dot(n, v), 0.0), 5.0);
  lin += env * mix(0.03 + 0.28 * fres, 0.13 + 0.8 * fres, kind.r);
  lin += vec3f(1.0, 0.95, 0.86) * pow(max(dot(r, sun), 0.0), 220.0) * mix(0.35, 0.9, kind.r);
  let nk = ${NK.toFixed(3)};
  lin = lin * mix(1.0, 0.035, nk) + (pow(base, vec3f(2.2)) * 0.8 + vec3f(1.5, 1.2, 0.75) * 0.2 * kind.r) * kind.g * nk;
  ${NIGHTLIKE ? 'return vec4f(atmoApplyLin(lin, i.at, i.as_ + nightHaze() * (1.0 - i.at)), 1.0);'
    : HDR ? 'return vec4f(atmoApplyHdr(untone(lin), i.at, i.as_), 1.0);'
      : 'return vec4f(atmoApplyLin(lin, i.at, i.as_), 1.0);'}
}`;
// 影: 車体より少し広い四角を、ふちをぼかして暗くする。地面のでこぼこに隠れないよう、深さを 1% だけ手前にする
const SHADE_WGSL = WGSL.slice(0, WGSL.indexOf('struct V {')) + /* wgsl */`
struct V { @builtin(position) pos: vec4f, @location(0) q: vec2f, @location(1) @interpolate(flat) h: vec2f };
@vertex fn vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> V {
  let I = inst[ii];
  let c = array<vec2f, 6>(vec2f(-1, -1), vec2f(1, -1), vec2f(1, 1), vec2f(-1, -1), vec2f(1, 1), vec2f(-1, 1))[vi];
  let h = vec2f(I.pad0, I.pad1) * 0.5;
  let p = c * (h + 0.55);
  let rel = I.pos + I.fwd * p.x + cross(I.up, I.fwd) * p.y + I.up * 0.02;
  var o: V;
  o.pos = fr.pickM * (tu.vp * vec4f(rel, 1.0));
  o.pos.z *= 1.01;
  o.q = p; o.h = h;
  return o;
}
@fragment fn fs(i: V) -> @location(0) vec4f {
  let d = abs(i.q) - i.h + 0.35;
  let s = length(max(d, vec2f(0.0))) + min(max(d.x, d.y), 0.0);
  return vec4f(0.0, 0.0, 0.0, ${(0.62 - 0.3 * NK).toFixed(2)} * (1.0 - smoothstep(-0.15, 0.8, s)));
}`;
const lazyPipe = (map, samples, desc, what) => {
  if (!map.has(samples)) {
    map.set(samples, null);
    pipesAfter(samples).then(() => device.createRenderPipelineAsync({ primitive: { topology: 'triangle-list', cullMode: 'none' }, multisample: { count: samples }, ...desc }))
      .then(p => map.set(samples, p)).catch(e => console.warn(what + 'のパイプラインを作れない:', e));
  }
  return map.get(samples);
};
const modelModule = MODELS && device.createShaderModule({ code: MODEL_WGSL }), shadeModule = device.createShaderModule({ code: SHADE_WGSL });
const modelPipeFor = samples => lazyPipe(modelPipes, samples, {
  layout: device.createPipelineLayout({ bindGroupLayouts: [layout, frameLayout, modelLayout] }),
  vertex: { module: modelModule, entryPoint: 'vs', buffers: [{ arrayStride: 32, attributes: [
    { shaderLocation: 0, offset: 0, format: 'float32x3' }, { shaderLocation: 1, offset: 12, format: 'float32x3' }, { shaderLocation: 2, offset: 24, format: 'float32x2' }] }] },
  fragment: { module: modelModule, entryPoint: 'fs', targets: [{ format: SCENE_FMT }] },
  depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'greater' } }, '細かい車');
const shadePipeFor = samples => lazyPipe(shadePipes, samples, {
  layout: device.createPipelineLayout({ bindGroupLayouts: [layout, frameLayout] }),
  vertex: { module: shadeModule, entryPoint: 'vs' },
  fragment: { module: shadeModule, entryPoint: 'fs', targets: [{ format: SCENE_FMT, writeMask: GPUColorWrite.RED | GPUColorWrite.GREEN | GPUColorWrite.BLUE,
    blend: { color: { srcFactor: 'zero', dstFactor: 'one-minus-src-alpha' }, alpha: { srcFactor: 'zero', dstFactor: 'one' } } }] },
  depthStencil: { format: DEPTH, depthWriteEnabled: false, depthCompare: 'greater' } }, '車の影');
for (const s of [SAMPLES, 1]) shadePipeFor(s);
if (MODELS) {
  let n = 0;
  for (const [k, m] of Object.entries(MODELS.meshes)) { models.set(meshIx.get(k), [n, m.body.length / 8]); n += m.body.length / 8; }
  modelBuf = device.createBuffer({ size: n * 32, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
  for (const [k, m] of Object.entries(MODELS.meshes)) { device.queue.writeBuffer(modelBuf, models.get(meshIx.get(k))[0] * 32, m.body); m.body = null; }
  const LV = 5, tex = device.createTexture({ size: [...MODELS.size, 2], format: 'rgba8unorm', mipLevelCount: LV,
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT });
  [MODELS.color, MODELS.mask].forEach((cv, layer) => {
    let src = cv;
    for (let l = 0; l < LV; l++) {
      const [w, h] = MODELS.size.map(v => v >> l);
      if (l) { const c = new OffscreenCanvas(w, h), x = c.getContext('2d'); x.imageSmoothingQuality = 'medium'; x.drawImage(src, 0, 0, w, h); src = c; }
      device.queue.copyExternalImageToTexture({ source: src }, { texture: tex, mipLevel: l, origin: [0, 0, layer] }, [w, h]);
    }
  });
  modelGroup = device.createBindGroup({ layout: modelLayout, entries: [{ binding: 0, resource: tex.createView({ dimension: '2d-array' }) },
    { binding: 1, resource: device.createSampler({ magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', maxAnisotropy: 8 }) }] });
  for (const s of [SAMPLES, 1]) modelPipeFor(s);
}

// ---------------------------------------------------------------- 写真から切り出した形
// サーバー（/api/carve.bin。flyover/carve.py）が、写真の 3D に写っている止まった電車を切り出す。頂点は位置と UV、画像は JPEG。
// 色は建物の写真と同じく、写真の色をそのまま（明るさの線形に直して）使う。夜は暗くし、側面の窓（床より上の暗い所）を灯す
const photoLayout = device.createBindGroupLayout({ entries: [
  { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: {} },
  { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: {} }] });
const photoSamp = device.createSampler({ magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', maxAnisotropy: 4 });
const photoSampRep = device.createSampler({ magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', maxAnisotropy: 4,
  addressModeU: 'repeat', addressModeV: 'repeat' });     // くり返して貼る絵（運転台の赤い面）
const photoSampMir = device.createSampler({ magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', maxAnisotropy: 4,
  addressModeU: 'mirror-repeat', addressModeV: 'mirror-repeat' });     // 裏返しながらくり返す絵（つなぎ目が出ない。spec.tile）
const PHOTO_WGSL = /* wgsl */`${ATMO_WGSL}
struct Inst { pos: vec3f, rear: f32, fwd: vec3f, kind: f32, up: vec3f, pad0: f32, color: vec3f, pad1: f32, accent: vec3f, front: f32 };
struct TU { vp: mat4x4f, px: vec4f };
@group(0) @binding(0) var<storage, read> inst: array<Inst>;
@group(0) @binding(1) var<uniform> tu: TU;
@group(2) @binding(0) var ptex: texture_2d<f32>;
@group(2) @binding(1) var psamp: sampler;
struct V { @builtin(position) pos: vec4f, @location(0) lp: vec3f, @location(1) uv: vec2f, @location(2) rel: vec3f,
  @location(3) at: vec3f, @location(4) as_: vec3f, @location(5) @interpolate(flat) id: u32 };
@vertex fn vs(@location(0) p: vec3f, @location(1) uv: vec2f, @builtin(instance_index) ii: u32) -> V {
  let I = inst[ii];
  let left = cross(I.up, I.fwd);
  let rel = I.pos + I.fwd * p.x + left * p.y + I.up * p.z;
  var o: V;
  let clip = tu.vp * vec4f(rel, 1.0);
  o.pos = fr.pickM * clip;
  o.lp = p; o.uv = uv; o.rel = rel; o.id = ii;
  let a = aerialLut(clip, rel);
  o.at = a.t; o.as_ = a.s;
  return o;
}
@fragment fn fs(i: V) -> @location(0) vec4f {
  let base = textureSample(ptex, psamp, i.uv).rgb;
  var lin = pow(base, vec3f(2.2));
  let nk = ${NK.toFixed(3)};
  if (nk > 0.0) {
    // 側面（面の向きが横）で、床より上・屋根より下の暗い所を窓とみなして灯す
    let I = inst[i.id];
    let left = cross(I.up, I.fwd);
    let n = normalize(cross(dpdx(i.rel), dpdy(i.rel)));
    let sideFace = abs(dot(n, left)) > 0.6;
    let lum = dot(base, vec3f(0.3, 0.55, 0.15));
    let win = select(0.0, 1.0, sideFace && i.lp.z > 1.5 && i.lp.z < 2.7) * smoothstep(0.2, 0.07, lum);
    lin = lin * mix(1.0, 0.035, nk) + vec3f(1.5, 1.25, 0.85) * 0.22 * win * nk;
  }
  ${NIGHTLIKE ? 'return vec4f(atmoApplyLin(lin, i.at, i.as_ + nightHaze() * (1.0 - i.at)), 1.0);'
    : HDR ? 'return vec4f(atmoApplyHdr(untone(lin), i.at, i.as_), 1.0);'
      : 'return vec4f(atmoApplyLin(lin, i.at, i.as_), 1.0);'}
}`;
const photoModule = device.createShaderModule({ code: PHOTO_WGSL });
const photoPipes = new Map();
const photoPipeFor = samples => {
  if (!photoPipes.has(samples)) {
    photoPipes.set(samples, null);
    pipesAfter(samples).then(() => device.createRenderPipelineAsync({
      layout: device.createPipelineLayout({ bindGroupLayouts: [layout, frameLayout, photoLayout] }),
      vertex: { module: photoModule, entryPoint: 'vs', buffers: [{ arrayStride: 20, attributes: [
        { shaderLocation: 0, offset: 0, format: 'float32x3' }, { shaderLocation: 1, offset: 12, format: 'float32x2' }] }] },
      fragment: { module: photoModule, entryPoint: 'fs', targets: [{ format: SCENE_FMT }] },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'greater' },
      multisample: { count: samples },
    })).then(p => photoPipes.set(samples, p)).catch(e => console.warn('写真の電車のパイプラインを作れない:', e));
  }
  return photoPipes.get(samples);
};
// JPEG からミップマップ付きのテクスチャ（遠くで模様がちらつかないよう）
// gray: 色を除いて明るさだけにする（側面の窓枠の黒は、まわりの赤が写り込んで赤みがかっているので）
// mode: 'gray' なら色を抜く。'row' なら縦を平均した 1 行にし、横に少しぼかす（くり返して貼る絵の、縞やすじを消す）
async function photoTexture(bytes, mode = '') {
  let blob = new Blob([bytes], { type: 'image/jpeg' });
  let img = await createImageBitmap(blob);
  if (mode === 'gray') {
    const cv = new OffscreenCanvas(img.width, img.height), cx = cv.getContext('2d');
    cx.filter = 'grayscale(1)'; cx.drawImage(img, 0, 0);
    blob = await cv.convertToBlob({ type: 'image/png' });
    img = await createImageBitmap(blob);
  } else if (mode === 'row') {
    const row = await createImageBitmap(blob, { resizeWidth: img.width, resizeHeight: 1, resizeQuality: 'high' });
    const cv = new OffscreenCanvas(img.width, 1), cx = cv.getContext('2d');
    // 横に 13 画素の平均（端はそのまま）
    const tmp = new OffscreenCanvas(img.width, 1), tx = tmp.getContext('2d');
    tx.drawImage(row, 0, 0);
    const src = tx.getImageData(0, 0, img.width, 1).data, out = cx.createImageData(img.width, 1);
    for (let i = 0; i < img.width; i++) for (let c = 0; c < 4; c++) {
      let sum = 0, n = 0;
      for (let k = Math.max(0, i - 6); k <= Math.min(img.width - 1, i + 6); k++) { sum += src[k * 4 + c]; n++; }
      out.data[i * 4 + c] = sum / n;
    }
    cx.putImageData(out, 0, 0);
    blob = await cv.convertToBlob({ type: 'image/png' });
    img = await createImageBitmap(blob);
  }
  const levels = Math.max(1, Math.min(5, Math.floor(Math.log2(Math.min(img.width, img.height))) - 2));
  const tex = device.createTexture({ size: [img.width, img.height], format: 'rgba8unorm', mipLevelCount: levels,
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT });
  for (let l = 0; l < levels; l++) {
    const w = Math.max(1, img.width >> l), h = Math.max(1, img.height >> l);
    const src = l ? await createImageBitmap(blob, { resizeWidth: w, resizeHeight: h, resizeQuality: 'medium' }) : img;
    device.queue.copyExternalImageToTexture({ source: src }, { texture: tex, mipLevel: l }, [w, h]);
  }
  return tex;
}
// 形の番号 -> { vbuf, groups: [[最初の頂点, 数, bind group]], lamp: 灯火の形の番号 }（読めたものだけ）
const photos = new Map();
const carveStat = {};
async function loadCarved(name, spec) {
  const q = new URLSearchParams();
  for (const k of ['L', 'W', 'H', 'keep', 'end', 'side', 'trim', 'z0', 'roof', 'bottom', 'nose', 'shift']) if (spec[k] !== undefined) q.set(k, spec[k]);
  q.set('a', spec.a.join(',')); q.set('b', spec.b.join(','));
  if (spec.half) q.set('half', '1');
  if (spec.mirror) q.set('mirror', '1');
  if (spec.fit) q.set('fit', '1');
  if (spec.fill) q.set('fill', spec.fill.join(','));
  if (spec.parts) q.set('parts', Object.entries(spec.parts).map(([k, v]) => k + ':' + v.join(',')).join(';'));
  try {
    const r = await fetch(`${hostBase(0)}/api/carve.bin?${q}`);
    if (r.status === 204) { carveStat[name] = 'なし'; return null; }
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const buf = new Uint8Array(await r.arrayBuffer());
    const dv = new DataView(buf.buffer);
    if (new TextDecoder().decode(buf.subarray(0, 4)) !== 'CRV1') throw new Error('形式が違う');
    const jl = dv.getUint32(4, true), head = JSON.parse(new TextDecoder().decode(buf.subarray(8, 8 + jl)));
    const body = buf.subarray(8 + jl);
    const verts = new Float32Array(body.slice(0, head.verts[1] * 20).buffer);
    const vbuf = device.createBuffer({ size: verts.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(vbuf, 0, verts);
    const texs = await Promise.all(head.images.map(([o, l]) => photoTexture(body.subarray(o, o + l))));
    const groups = head.groups.map(([f, n, k]) => [f, n, device.createBindGroup({ layout: photoLayout, entries: [
      { binding: 0, resource: texs[k].createView() }, { binding: 1, resource: photoSamp }] })]);
    carveStat[name] = `${head.verts[1] / 3} 三角形`;
    const parts = {};
    for (const [k, [ix, w, h]] of Object.entries(head.parts || {})) {
      const [o, l] = head.images[ix];
      parts[k] = { tex: k === 'black' || spec.tile ? await photoTexture(body.subarray(o, o + l), k === 'black' ? 'gray' : 'row') : texs[ix], w, h };
    }
    return { vbuf, groups, paint: spec.paint || head.paint, accent: spec.accent, parts, verts };
  } catch (e) {
    carveStat[name] = '読めない';
    console.warn('写真の電車を読めない', name, e);
    return null;
  }
}
// 組み立てた運転台（や、E7 系の車体の下の部分）の車体の色の面とガラスに、側面の写真から切り取った絵（parts: top 窓の
// 上の赤、glass 窓枠とガラス、low 窓の下の赤）を貼った形 { vbuf, groups }。ガラスは窓の絵を、前と横の窓のそれぞれの範囲いっぱいに 1 枚（ふちが窓枠になる）。
// 赤い面は、窓より下は low、上は top の絵を、横（前の面なら幅の向き、横の面なら前後の向き）にくり返して貼る
function photoCab(n, spec, parts) {
  const src = meshes[n + '#lamp'].verts, box = spec.parts, tris = [];
  for (let i = 0; i < src.length; i += 21) {
    const mt = src[i + 6] % LAMP_ONLY;
    if (mt !== MAT.PAINT && mt !== MAT.GLASS && !(mt === MAT.DARK && parts.black)) continue;
    const P = [0, 7, 14].map(o => [src[i + o], src[i + o + 1], src[i + o + 2]]);
    const e1 = P[1].map((x, k) => x - P[0][k]), e2 = P[2].map((x, k) => x - P[0][k]);
    const nm = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
    const l = Math.hypot(...nm) || 1;
    tris.push({ P, glass: mt === MAT.GLASS, dark: mt === MAT.DARK, front: Math.abs(nm[0]) >= Math.abs(nm[1]), up: nm[2] / l > 0.7 });
  }
  // 窓の範囲（前の窓は y、横の窓は x の向き。高さは両方とも）
  const span = (sel, f) => { let a = Infinity, b = -Infinity; for (const t of tris) if (sel(t)) for (const p of t.P) { a = Math.min(a, f(p)); b = Math.max(b, f(p)); } return [a, b]; };
  const fy = span(t => t.glass && t.front, p => p[1]), sx = span(t => t.glass && !t.front, p => p[0]);
  const gz = span(t => t.glass, p => p[2]);
  // 黒い所（black: 前の窓と、その下の黒い面）は、側面の窓枠の黒い所の絵をくり返して貼る
  const out = { top: [], glass: [], low: [], black: [] }, cl = v => Math.min(Math.max(v, 0.03), 0.97);
  for (const t of tris) {
    const zc = (t.P[0][2] + t.P[1][2] + t.P[2][2]) / 3;
    const blk = parts.black && (t.dark || (t.glass && t.front));
    const k = blk ? 'black' : t.glass ? 'glass' : zc < 1.25 ? 'low' : 'top', b = box[k], pt = parts[k];
    if (!pt) continue;
    for (const p of t.P) {
      let u, v;
      if (blk) {
        u = (t.front && !t.up ? p[1] : p[0]) / pt.w;
        v = t.up ? 0.5 : (b[3] - p[2]) / pt.h;
      } else if (t.glass) {
        u = t.front ? (p[1] - fy[0]) / (fy[1] - fy[0]) : (p[0] - sx[0]) / (sx[1] - sx[0]);
        if (!t.front && p[1] < 0) u = 1 - u;
        v = (gz[1] - p[2]) / (gz[1] - gz[0]);
      } else {
        u = (t.front && !t.up ? p[1] : p[0]) / pt.w;
        v = t.up || spec.tile ? 0.5 : cl((b[3] - p[2]) / pt.h);   // tile: 絵は縦を平均した 1 行（くり返すと横縞になるので）
      }
      out[k].push(p[0], p[1], p[2], u, v);
    }
  }
  const all = [], groups = [];
  for (const k of ['top', 'glass', 'low', 'black']) {
    if (!out[k].length || !parts[k]) continue;
    groups.push([all.length / 5, out[k].length / 5, device.createBindGroup({ layout: photoLayout, entries: [
      { binding: 0, resource: parts[k].tex.createView() }, { binding: 1, resource: k === 'glass' ? photoSamp : spec.tile ? photoSampMir : photoSampRep }] })]);
    all.push(...out[k]);
  }
  const data = new Float32Array(all);
  const vbuf = device.createBuffer({ size: Math.max(data.byteLength, 20), usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
  device.queue.writeBuffer(vbuf, 0, data);
  return { vbuf, groups };
}
// 三角形（頂点ごとに st 個の値、x y z が先頭）が高さ zc を横切る所の点 [x, y] を集める
function slice(v, st, zc) {
  const out = [];
  for (let i = 0; i + 3 * st <= v.length; i += 3 * st) for (let a = 0; a < 3; a++) {
    const p = i + a * st, q = i + (a + 1) % 3 * st, da = v[p + 2] - zc, db = v[q + 2] - zc;
    if ((da >= 0) !== (db >= 0)) { const t = da / (da - db); out.push([v[p] + (v[q] - v[p]) * t, v[p + 1] + (v[q + 1] - v[p + 1]) * t]); }
  }
  return out;
}
// 点 [x, y] から、両側（s = 1, -1）の 0.5 m ごとのいちばん外の |y|。点のない所は前後から補う
function sideWidth(pts, len) {
  const n = Math.ceil(len / 0.5), res = {};
  for (const s of [1, -1]) {
    const w = new Array(n).fill(0);
    for (const [x, y] of pts) if (s * y > 0) { const i = Math.min(n - 1, Math.max(0, Math.floor((x + len / 2) / 0.5))); w[i] = Math.max(w[i], s * y); }
    const has = w.map((x, i) => x > 0 ? i : -1).filter(i => i >= 0);
    if (!has.length) return null;
    for (let i = 0; i < n; i++) if (!w[i]) {
      const a = has.filter(j => j < i).pop(), b = has.find(j => j > i);
      w[i] = a === undefined ? w[b] : b === undefined ? w[a] : w[a] + (w[b] - w[a]) * (i - a) / (b - a);
    }
    res[s] = w;
    res['ends' + s] = [has[0], has[has.length - 1]];    // 点のあった、いちばん前と後ろ
  }
  return res;
}
// spec.hug: 組み立てた下の部分（under より下）の幅を、写真の下の端（bottom）の幅に 0.5 m ごとに合わせる（鼻の形も合い、
// 写真との段差が出ない）。台車と車輪は動かさない。形の頂点を変えて、GPU の頂点の入れ物にも書き直す
function hugUnder(n, spec, photo) {
  const m = meshes[n + '#lamp'], v0 = m.verts, body = [];
  const moved = i => !(v0[i + 2] > spec.under + 1e-3 || (v0[i + 2] < 0.9 && Math.abs(v0[i + 1]) < 1.12));   // 帯より上と、台車は動かさない
  for (let i = 0; i < v0.length; i += 7) if (moved(i)) body.push([v0[i], v0[i + 1]]);
  // 写真は下の端を横切る所（鼻の先の、ほとんど幅のない所は使わない）、組み立てた形はその所のいちばん外
  // （鼻の先のほうで、写真の上の端が下の端から 0.4 m もない所は、丸い屋根の頂を切っていて幅が狭く出るので使わない）
  const top = new Map(), zb = (spec.bottom || 0) + 0.03;
  for (let i = 0; i < photo.length; i += 5) { const k = Math.floor(photo[i] / 0.5); top.set(k, Math.max(top.get(k) ?? -1e9, photo[i + 2])); }
  const tall = x => (top.get(Math.floor(x / 0.5)) ?? -1e9) > zb + 0.4;
  const want = sideWidth(slice(photo, 5, zb).filter(p => Math.abs(p[1]) > 0.3 && tall(p[0])), m.len), have = sideWidth(body, m.len);
  if (!want || !have) return;
  for (const s of [1, -1]) want[s] = want[s].map((w, i, a) => [a[i - 1] ?? w, w, a[i + 1] ?? w].sort((p, q) => p - q)[1]);   // 3 つの真ん中（ぎざぎざを消す）
  const k = (x, s) => {
    const f = Math.min(want[s].length - 1, Math.max(0, (x + m.len / 2) / 0.5 - 0.5)), i = Math.floor(f), j = Math.min(i + 1, want[s].length - 1);
    const [i0, i1] = want['ends' + s];      // 写真のない所（鼻の先など）は、写真のあるいちばん端と同じ割合
    const r = i2 => { i2 = Math.min(i1, Math.max(i0, i2)); return Math.min(1.6, Math.max(0.6, want[s][i2] / have[s][i2])); };
    return r(i) + (r(j) - r(i)) * (f - i);
  };
  for (const nm of [n + '#lamp', n + '#lampx']) {
    const mm = meshes[nm];
    if (!mm) continue;
    const v = mm.verts;
    for (let i = 0; i < v.length; i += 7) {
      if (v[i + 2] > spec.under + 1e-3 || (v[i + 2] < 0.9 && Math.abs(v[i + 1]) < 1.12)) continue;
      v[i + 1] *= k(v[i], v[i + 1] >= 0 ? 1 : -1);
    }
    device.queue.writeBuffer(vbuf, first[meshIx.get(nm)] * 28, v);
  }
}
if (Object.keys(CARVED).length) {
  photoPipeFor(SAMPLES); photoPipeFor(1);
  const got = new Map();
  for (const [n, spec] of Object.entries(CARVED)) {
    if (typeof spec === 'string' || !meshIx.has(n)) continue;
    got.set(n, loadCarved(n, spec));
  }
  for (const [n, spec] of Object.entries(CARVED)) {
    const src = typeof spec === 'string' ? spec : n;
    if (!got.has(src) || !meshIx.has(n)) continue;
    got.get(src).then(ph => {
      if (!ph) return;
      const sp = carvedSpec(n);
      if (sp.hug && sp.under && meshIx.has(n + '#lamp')) hugUnder(n, sp, ph.verts);
      const cab = meshIx.has(n + '#lampx') && ph.parts && Object.keys(ph.parts).length ? photoCab(n, carvedSpec(n), ph.parts) : null;
      photos.set(meshIx.get(n), { ...ph, cab, lamp: meshIx.get(n + (cab ? '#lampx' : '#lamp')) });
      justLoaded = true;
    });
  }
}

// ---------------------------------------------------------------- 道路と線路を読む
let block = null;      // makeWorld の返すもの
let loadingKey = '', justLoaded = false;
const tileFrac = (lat, lon) => {
  const n = 2 ** Z;
  return [(lon + 180) / 360 * n, (1 - Math.asinh(Math.tan(lat * RAD)) / Math.PI) / 2 * n];
};
// 地面のうち、画面の真ん中に見える所（遠すぎれば真下）。カメラが高すぎれば null
function viewPoint() {
  const g = geodetic(cam.pos), lat = g[0] / RAD, lon = g[1] / RAD;
  const gh = heightAt(lat, lon);
  const ground = gh === undefined ? 0 : gh;
  if (g[2] - ground > MAX_ALT) return null;
  const hit = hitEllipsoid(cam.pos, cam.dir, ground);
  const q = hit && len(sub(hit, cam.pos)) < 3000 ? geodetic(hit) : g;
  return [q[0] / RAD, q[1] / RAD];
}
// 真ん中に見える所のまわりの 2 x 2 枚を [左上の x, y, 鍵] で。今の区画のままでよければ null
function blockAt() {
  const vpnt = viewPoint();
  if (!vpnt) return null;
  const [fx, fy] = tileFrac(vpnt[0], vpnt[1]);
  if (block && fx > block.x0 + 0.2 && fx < block.x0 + 1.8 && fy > block.y0 + 0.2 && fy < block.y0 + 1.8) return null;
  const x0 = Math.floor(fx - 0.5), y0 = Math.floor(fy - 0.5), key = x0 + '/' + y0;
  return key === loadingKey || (block && block.key === key) ? null : [x0, y0, key];
}
// 道と線路（ways）と線路の高さ（rails）を、同時に頼む。頼んだものは asked に覚えておく（最後に頼んだ区画だけ）。高さは、もう
// 測ってあるものだけをもらう（?ready=1。測るのは重く、街のタイルを読むのと取り合いになるので、道ができてから頼む）
let asked = { key: '', tiles: [] };
const getRails = (i, x, y, q = '') => fetch(`${hostBase(i)}/api/rails/${x}/${y}.json${q}`).then(r => {
  if (!r.ok) throw new Error(r.status);
  if (r.status === 202) return undefined;          // まだ測っていない（?ready=1 のとき）
  return r.status === 200 ? r.json() : null;       // 204: 新しい Flyover を使っていない
});
function ask(x0, y0, key) {
  if (asked.key !== key) asked = { key, tiles: [[x0, y0], [x0 + 1, y0], [x0, y0 + 1], [x0 + 1, y0 + 1]].map(([x, y], i) => {
    return { x, y, rails: getRails(i, x, y, '?ready=1').catch(() => undefined), ways: fetch(`${hostBase(i)}/api/ways/${x}/${y}.json`).then(r => r.ok ? r.json() : null).catch(() => null) };
  }) };
  return asked.tiles;
}
// ページを開いてすぐ、描くパイプラインができるのを待つ間に、読み始めておく（gpu-render.js の prefetch）。地形の高さが分かって
// 区画が決まれば、道のつながりも作っておく
function prefetch() {
  const g = geodetic(cam.pos);
  if (heightAt(g[0] / RAD, g[1] / RAD) !== undefined) { wantBlock(); return; }
  const b = blockAt();
  if (b) ask(...b);
}
function wantBlock() {
  const b = blockAt();
  if (!b) return;
  const [x0, y0, key] = b, tiles = ask(x0, y0, key);
  loadingKey = key;
  Promise.all(tiles.map(t => t.ways))
    .then(list => {
      if (asked.key === key) asked = { key: '', tiles: [] };
      if (loadingKey !== key) return;
      loadingKey = '';
      const w = block = makeWorld(x0, y0, key, list.filter(Boolean));
      justLoaded = true;           // 読み終えたら、もう一度描いて走らせ始める
      // 線路の高さ（初めての場所では、写真の 3D から測るのに 1 枚 1 秒ほどかかる。届くまでは地面の高さで走らせる）
      list.forEach((d, i) => {
        if (!d || !d.rails.some(r => !r[1] && !r[3])) return;
        const use = (p, left) => p.then(hs => {
          if (hs === undefined && block === w) { use(getRails(i, tiles[i].x, tiles[i].y), left); return; }
          if (!hs || block !== w || hs.rails.length !== d.rails.length) return;
          railHeights(w, d.rails, hs.rails, hs.sides);
          justLoaded = true;
        }).catch(() => { if (left && block === w) setTimeout(() => use(getRails(i, tiles[i].x, tiles[i].y), left - 1), 4000); });      // Apple の時間切れなどは、あとで取り直す
        use(tiles[i].rails, 3);
      });
    });
}

// ---------------------------------------------------------------- 道のつながり
// 平面の座標 [m]（東, 北）。原点は 2 x 2 枚の真ん中。緯度経度との変換は、その緯度での 1 度の長さで（2 km 先で 1 cm ほどの差）
function makeFrame(lat0, lon0) {
  const p = lat0 * RAD, e2 = GM.E2, w = Math.sqrt(1 - e2 * Math.sin(p) ** 2);
  const ky = RAD * GM.A * (1 - e2) / (w * w * w), kx = RAD * GM.A * Math.cos(p) / w;
  return { lat0, lon0, kx, ky, toXY: (lat, lon) => [(lon - lon0) * kx, (lat - lat0) * ky], toLL: (x, y) => [lat0 + y / ky, lon0 + x / kx] };
}
// 整数の組 (a, b) を 1 つの数にした、Map の鍵（文字列にするより速い）
const pair = (a, b) => (a + 33554432) * 67108864 + b;
// lines: [{ pts: [[x, y], ...], s, e（始め・終わりをタイルの端で切ったか）, info }] -> { nodes, edges }
function buildGraph(lines, maxCut) {
  const nodes = [], edges = [];
  const vkey = p => pair(Math.round(p[0] * 10), Math.round(p[1] * 10));
  const count = new Map();
  for (const l of lines) for (const p of l.pts) { const k = vkey(p); count.set(k, (count.get(k) || 0) + 1); }
  const byKey = new Map(), snap = new Map();
  const newNode = (p, clip) => { nodes.push({ p, clip, e: [] }); return nodes.length - 1; };
  function nodeAt(p, clip) {
    if (clip) {        // タイルの端で切った端: となりのタイルの端と 3 m 以内なら同じ点
      const cx = Math.floor(p[0] / 4), cy = Math.floor(p[1] / 4);
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
        for (const id of snap.get(pair(cx + dx, cy + dy)) || []) {
          if (Math.hypot(nodes[id].p[0] - p[0], nodes[id].p[1] - p[1]) < 3) return id;
        }
      }
      const id = newNode(p, true), k = pair(cx, cy);
      if (!snap.has(k)) snap.set(k, []);
      snap.get(k).push(id);
      return id;
    }
    const k = vkey(p);
    let id = byKey.get(k);
    if (id === undefined) { id = newNode(p, false); byKey.set(k, id); }
    return id;
  }
  const addEdge = (a, b, pts, info) => {
    if (a === b && pts.length < 3) return;
    const cum = new Float64Array(pts.length);
    for (let i = 1; i < pts.length; i++) cum[i] = cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    if (cum[pts.length - 1] < 0.3) return;
    edges.push({ a, b, pts, cum, len: cum[pts.length - 1], info });
  };
  for (const l of lines) {
    let start = nodeAt(l.pts[0], l.s), cur = [l.pts[0]];
    for (let i = 1; i < l.pts.length; i++) {
      const p = l.pts[i];
      cur.push(p);
      const last = i === l.pts.length - 1;
      if (last || count.get(vkey(p)) > 1) {
        const end = nodeAt(p, last && l.e);
        addEdge(start, end, cur, l.info);
        start = end; cur = [p];
      }
    }
  }
  // 行き止まりの端（タイルの端で切ったものを除く）を、3 m 以内のほかの道の途中へ継ぐ
  const deg = new Array(nodes.length).fill(0);
  const firstE = new Array(nodes.length);      // 点につながる、いちばん前の辺
  for (const e of edges) { deg[e.a]++; deg[e.b]++; firstE[e.a] = firstE[e.a] || e; firstE[e.b] = firstE[e.b] || e; }
  const segs = new Map(), CELL = 10;
  edges.forEach((e, ei) => {
    for (let i = 0; i + 1 < e.pts.length; i++) {
      const a = e.pts[i], b = e.pts[i + 1];
      const x0 = Math.floor(Math.min(a[0], b[0]) / CELL), x1 = Math.floor(Math.max(a[0], b[0]) / CELL);
      const y0 = Math.floor(Math.min(a[1], b[1]) / CELL), y1 = Math.floor(Math.max(a[1], b[1]) / CELL);
      for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) {
        const k = pair(x, y), l = segs.get(k);
        if (l) l.push([ei, i]); else segs.set(k, [[ei, i]]);
      }
    }
  });
  const cuts = new Map();     // 辺 -> [{ i, t, node }]
  const alias = new Map();    // 継ぐ相手がすぐそばの点なら、その点と同じにする（行き止まりの点 -> 相手の点）
  nodes.forEach((nd, ni) => {
    if (deg[ni] !== 1 || nd.clip) return;
    const p = nd.p;
    // 行き止まりの辺が、その端へ向かう向き（継ぐ先がこの向きの先になければ継がない。並んだ 2 本の線路の端どうしなど）
    const de = firstE[ni], dp = de.a === ni ? de.pts.slice(0, 2).reverse() : de.pts.slice(-2);
    const dl = Math.hypot(dp[1][0] - dp[0][0], dp[1][1] - dp[0][1]) || 1, dd = [(dp[1][0] - dp[0][0]) / dl, (dp[1][1] - dp[0][1]) / dl];
    let best = null;
    const seen = new Set();
    for (const [ei, i] of segs.get(pair(Math.floor(p[0] / CELL), Math.floor(p[1] / CELL))) || []) {
      const e = edges[ei];
      if (e.a === ni || e.b === ni || seen.has(ei * 1e5 + i)) continue;
      seen.add(ei * 1e5 + i);
      const a = e.pts[i], b = e.pts[i + 1], dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy;
      if (l2 < 1e-6) continue;
      const t = Math.min(Math.max(((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2, 0), 1);
      const d = Math.hypot(a[0] + dx * t - p[0], a[1] + dy * t - p[1]);
      const q = [a[0] + dx * t - p[0], a[1] + dy * t - p[1]];
      if (d >= 0.5 && (q[0] * dd[0] + q[1] * dd[1]) / d < 0.5) continue;
      if (d < 3 && (!best || d < best.d)) best = { ei, i, t, d };
    }
    if (!best) return;
    // 相手の辺の端のそばなら、切らずにその端の点と同じにする。とても近ければ（継ぐ短い辺を作れないので）切った点と同じにする
    const be = edges[best.ei], at = be.cum[best.i] + best.t * (be.cum[best.i + 1] - be.cum[best.i]);
    if (at < 0.5) { alias.set(ni, be.a); return; }
    if (at > be.len - 0.5) { alias.set(ni, be.b); return; }
    if (!cuts.has(best.ei)) cuts.set(best.ei, []);
    cuts.get(best.ei).push({ i: best.i, t: best.t, dead: ni });
  });
  for (const [ei, list] of cuts) {
    const e = edges[ei];
    list.sort((u, v) => u.i - v.i || u.t - v.t);
    let pts = [e.pts[0]], start = e.a, prevI = 0;
    const pieces = [];
    for (const c of list) {
      for (let k = prevI + 1; k <= c.i; k++) pts.push(e.pts[k]);
      const a = e.pts[c.i], b = e.pts[c.i + 1], q = [a[0] + (b[0] - a[0]) * c.t, a[1] + (b[1] - a[1]) * c.t];
      const mid = newNode(q, false);
      pts.push(q);
      pieces.push([start, mid, pts]);
      pts = [q]; start = mid; prevI = c.i;
      const dn = nodes[c.dead];
      const dEdge = firstE[c.dead];
      if (Math.hypot(q[0] - dn.p[0], q[1] - dn.p[1]) < 0.3) alias.set(c.dead, mid);
      else addEdge(c.dead, mid, [dn.p, q], dEdge ? dEdge.info : e.info);
    }
    for (let k = prevI + 1; k < e.pts.length; k++) pts.push(e.pts[k]);
    pieces.push([start, e.b, pts]);
    e.dead = true;
    for (const [a, b, p] of pieces) addEdge(a, b, p, e.info);
  }
  for (const e of edges) {
    if (alias.has(e.a)) { e.a = alias.get(e.a); e.pts[0] = nodes[e.a].p; }
    if (alias.has(e.b)) { e.b = alias.get(e.b); e.pts[e.pts.length - 1] = nodes[e.b].p; }
  }
  const live = edges.filter(e => !e.dead && !(e.a === e.b && e.pts.length < 3));
  live.forEach((e, i) => { nodes[e.a].e.push(i); if (e.b !== e.a) nodes[e.b].e.push(i); });
  for (const e of live) {          // 折れ線の角を丸める（両端の点はそのまま）
    e.pts = roundCorners(e.pts, maxCut).pts;
    e.cum = new Float64Array(e.pts.length);
    for (let i = 1; i < e.pts.length; i++) e.cum[i] = e.cum[i - 1] + Math.hypot(e.pts[i][0] - e.pts[i - 1][0], e.pts[i][1] - e.pts[i - 1][1]);
    e.len = e.cum[e.pts.length - 1];
  }
  return { nodes, edges: live };
}
// 折れ線の角を丸める: 角の両側の線を少しずつ切り落とすことを 3 回くり返す（切る長さは線の 1/4 まで、最初は cut [m] まで、
// 回ごとに半分）。両端の点はそのまま。flags（点ごとの印の配列のリスト）も、新しい点に合わせて写す
function roundCorners(pts, cut, flags = []) {
  for (let k = 0; k < 3 && pts.length > 2; k++, cut /= 2) {
    const out = [pts[0]], fo = flags.map(f => [f[0]]);
    for (let i = 0; i + 1 < pts.length; i++) {
      const a = pts[i], b = pts[i + 1], l = Math.hypot(b[0] - a[0], b[1] - a[1]), c = Math.min(0.25, cut / Math.max(l, 1e-6));
      if (i > 0) { out.push([a[0] + (b[0] - a[0]) * c, a[1] + (b[1] - a[1]) * c]); fo.forEach((f, j) => f.push(flags[j][i])); }
      if (i + 2 < pts.length) { out.push([b[0] - (b[0] - a[0]) * c, b[1] - (b[1] - a[1]) * c]); fo.forEach((f, j) => f.push(flags[j][i + 1])); }
    }
    out.push(pts[pts.length - 1]); fo.forEach((f, j) => f.push(flags[j][pts.length - 1]));
    pts = out; flags = fo;
  }
  return { pts, flags };
}
// 辺の a から距離 u の点と向き
function edgeAt(e, u) {
  const c = e.cum, n = c.length;
  u = Math.min(Math.max(u, 0), e.len);
  let lo = 0, hi = n - 1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (c[m] <= u) lo = m; else hi = m; }
  const a = e.pts[lo], b = e.pts[hi], l = c[hi] - c[lo] || 1, t = (u - c[lo]) / l;
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, (b[0] - a[0]) / l, (b[1] - a[1]) / l];
}
// 辺を dir の向きに進んだとき、端（dir > 0 なら b）での向きと、始め（離れる側）の向き
function endDir(e, dir) {
  const p = e.pts, n = p.length;
  const [a, b] = dir > 0 ? [p[n - 2], p[n - 1]] : [p[1], p[0]];
  const l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
  return [(b[0] - a[0]) / l, (b[1] - a[1]) / l];
}
const startDir = (e, dir) => { const d = endDir(e, -dir); return [-d[0], -d[1]]; };

// ---------------------------------------------------------------- 世界（2 x 2 枚の道路と線路、車と電車）
const ROAD = {      // 速さ [m/s]、片側の車線、1 m あたりの台数（片側の 1 車線）、曲がるときに選ぶ重み
  motorway: [22, 2, 1 / 40, 6], trunk: [16, 2, 1 / 45, 5], primary: [14, 2, 1 / 50, 4], secondary: [12, 1, 1 / 70, 3],
  tertiary: [11, 1, 1 / 100, 2], minor: [8, 1, 1 / 220, 1],
};
const CAR_COLORS = [[[0.92, 0.92, 0.9], 34], [[0.05, 0.05, 0.06], 15], [[0.62, 0.63, 0.65], 18], [[0.33, 0.34, 0.36], 9],
  [[0.55, 0.07, 0.06], 6], [[0.1, 0.18, 0.4], 6], [[0.72, 0.64, 0.5], 4], [[0.2, 0.3, 0.22], 3], [[0.85, 0.5, 0.62], 2], [[0.9, 0.75, 0.2], 3]];
// [形, 重み, 色（null なら CAR_COLORS から）, 帯の色]
const CAR_TYPES = CFG.cars || [
  ['sedan', 26, null], ['compact', 16, null], ['kei', 30, null], ['minivan', 16, null], ['keiTruck', 5, [[0.92, 0.92, 0.9]]],
  ['truck', 5, [[0.25, 0.4, 0.75], [0.15, 0.5, 0.3], [0.85, 0.85, 0.86]]], ['bus', 2, [[0.92, 0.92, 0.88]], [0.75, 0.15, 0.12]],
];
let rngS = 12345;
const rnd = () => { rngS = (rngS * 1664525 + 1013904223) >>> 0; return rngS / 4294967296; };
const pick = (list, wi = -1) => {
  const w = it => it[wi < 0 ? it.length - 1 : wi];
  let s = 0; for (const it of list) s += w(it);
  let r = rnd() * s;
  for (const it of list) { r -= w(it); if (r <= 0) return it; }
  return list[0];
};

function makeWorld(x0, y0, key, datas) {
  const n = 2 ** Z, mlat = y => Math.atan(Math.sinh(Math.PI * (1 - 2 * y / n))) / RAD;
  const fr = makeFrame(mlat(y0 + 1), (x0 + 1) / n * 360 - 180);
  const left = datas.length ? datas[0].left : true;
  const toPts = c => { const p = []; for (let i = 0; i + 1 < c.length; i += 2) p.push(fr.toXY(c[i], c[i + 1])); return p; };
  const roadLines = [], railLines = [], stops = [], infos = new Map();      // infos: 線路の座標の並び -> その線の info（railHeights 用）
  for (const d of datas) {
    for (const [cls, ow, br, tu, s, e, c] of d.roads) if (ROAD[cls]) roadLines.push({ pts: toPts(c), s, e, info: { cls, ow, br, tu } });
    for (const [sub0, svc, br, tu, s, e, c] of d.rails) {
      if (svc) continue;                                     // 側線・車庫・渡り線は走らせない
      const info = { kind: sub0 === 'tram' ? 'tram' : 'rail', br, tu };
      infos.set(c, info);
      railLines.push({ pts: toPts(c), s, e, info });
    }
    for (const [kind, name, lat, lon] of d.stops || []) stops.push({ kind: kind === 'tram_stop' ? 'tram' : 'rail', name, p: fr.toXY(lat, lon) });
  }
  const roads = buildGraph(roadLines, 5), rails = buildGraph(railLines, 15);
  const w = { x0, y0, key, fr, left, roads, rails, stops, infos, cars: [], trains: [], time: 0, ctrl: controls(roads) };
  w.trap = findTraps(w);
  w.xing = findCrossings(roads, rails);
  spawnCars(w);
  spawnTrains(w);
  return w;
}

// ---- 車
const canGo = (e, dir) => !e.info.ow || e.info.ow === dir;
function laneOffset(w, e, lane) {
  const lanes = ROAD[e.info.cls][1], k = Math.min(lane, lanes - 1);
  const off = e.info.ow ? (k - (lanes - 1) / 2) * LANE_W : e.info.cls === 'minor' ? 1.4 : LANE_W * (0.5 + k);
  return w.left ? off : -off;
}
function spawnCars(w) {
  const { edges } = w.roads;
  const slots = [];
  edges.forEach((e, ei) => {
    if (e.info.tu) return;
    const [, lanes, dens] = ROAD[e.info.cls];
    for (const dir of [1, -1]) {
      if (!canGo(e, dir)) continue;
      for (let lane = 0; lane < lanes; lane++) {
        let want = e.len * dens;
        while (want > 0) { if (rnd() < want) slots.push([ei, dir, lane]); want -= 1; }
      }
    }
  });
  for (let i = slots.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [slots[i], slots[j]] = [slots[j], slots[i]]; }
  for (const [ei, dir, lane] of slots.filter(([ei, dir]) => !w.trap[ei * 2 + (dir > 0 ? 1 : 0)]).slice(0, MAX_CARS)) {
    const e = edges[ei], t = pick(CAR_TYPES, 1), mesh = meshes[t[0]];
    if (!mesh) continue;
    const color = t[2] ? t[2][Math.floor(rnd() * t[2].length)] : pick(CAR_COLORS)[0];
    const car = { e: ei, dir, lane, s: rnd() * e.len, v: 0, mesh: meshIx.get(t[0]), L: mesh.len, color, accent: t[3] || [0.2, 0.2, 0.2],
      vmax: ROAD[e.info.cls][0] * (0.85 + 0.3 * rnd()), off: laneOffset(w, e, lane), h: undefined, rr: null, next: null, prev: null,
      a: 0, acc: (/bus|truck|coach/i.test(t[0]) && !/kei/i.test(t[0]) ? 1.1 : 1.7) + 0.8 * rnd() };
    car.v = car.vmax * 0.5;
    chooseNext(w, car);
    w.cars.push(car);
  }
}
// 区画の端（一方通行で戻れない所）から出ていった車を、区画の端から入ってくる道のどれかの始めに置き直す（車線の始めが
// 空いていれば）。置けたら true
function reEnter(w, car, lanes, lk) {
  const { edges, nodes } = w.roads;
  if (!w.entries) {
    w.entries = [];
    edges.forEach((e, ei) => { if (!e.info.tu) for (const dir of [1, -1]) if (canGo(e, dir) && nodes[dir > 0 ? e.a : e.b].clip) w.entries.push([ei, dir]); });
  }
  for (let k = 0; k < 6 && w.entries.length; k++) {
    const [ei, dir] = w.entries[Math.floor(rnd() * w.entries.length)], e = edges[ei], lane = Math.floor(rnd() * ROAD[e.info.cls][1]);
    const l = lanes.get(lk(ei, dir, lane));
    if (l && l.some(o => o.s < car.L + 8)) continue;
    Object.assign(car, { e: ei, dir, lane, s: 0, off: laneOffset(w, e, lane), prev: null, next: null, rr: null, turnKey: null,
      stopped: null, wait: 0, go: null, vmax: ROAD[e.info.cls][0] * (0.85 + 0.3 * rnd()) });
    car.v = car.vmax * 0.6;
    chooseNext(w, car);
    return true;
  }
  return false;
}
// 踏切: 道の辺ごとの、線路と 30 度より大きい角度で交わる位置（辺の a からの距離）
function findCrossings(roads, rails) {
  const CELL = 20, grid = new Map(), out = roads.edges.map(() => []);
  rails.edges.forEach(e => {
    if (e.info.br || e.info.tu) return;
    for (let i = 0; i + 1 < e.pts.length; i++) {
      const a = e.pts[i], b = e.pts[i + 1];
      for (let x = Math.floor(Math.min(a[0], b[0]) / CELL); x <= Math.floor(Math.max(a[0], b[0]) / CELL); x++)
        for (let y = Math.floor(Math.min(a[1], b[1]) / CELL); y <= Math.floor(Math.max(a[1], b[1]) / CELL); y++) {
          const k = pair(x, y);
          if (!grid.has(k)) grid.set(k, []);
          grid.get(k).push([a, b]);
        }
    }
  });
  roads.edges.forEach((e, ei) => {
    if (e.info.br || e.info.tu) return;
    for (let i = 0; i + 1 < e.pts.length; i++) {
      const p = e.pts[i], q = e.pts[i + 1], rx = q[0] - p[0], ry = q[1] - p[1], rl = Math.hypot(rx, ry);
      if (rl < 1e-6) continue;
      let seen = null;
      for (let x = Math.floor(Math.min(p[0], q[0]) / CELL); x <= Math.floor(Math.max(p[0], q[0]) / CELL); x++)
        for (let y = Math.floor(Math.min(p[1], q[1]) / CELL); y <= Math.floor(Math.max(p[1], q[1]) / CELL); y++) {
          const near = grid.get(pair(x, y));
          if (!near) continue;
          seen = seen || new Set();
          for (const sg of near) {
            if (seen.has(sg)) continue;
            seen.add(sg);
            const [a, b] = sg, sx = b[0] - a[0], sy = b[1] - a[1], den = rx * sy - ry * sx, sl = Math.hypot(sx, sy);
            if (Math.abs(den) < 0.5 * rl * sl) continue;            // 30 度より浅い（線路に沿う道）
            const t = ((a[0] - p[0]) * sy - (a[1] - p[1]) * sx) / den, u = ((a[0] - p[0]) * ry - (a[1] - p[1]) * rx) / den;
            if (t >= 0 && t <= 1 && u >= 0 && u <= 1) {
              const at = e.cum[i] + t * rl;
              if (!out[ei].some(v => Math.abs(v - at) < 3)) out[ei].push(at);
            }
          }
        }
    }
  });
  return out;
}
// 入ると出られなくなる道（辺と向き。辺 * 2 + (向きが正なら 1)）: 一方通行の行き止まり（地図の切れ目など。区画の端は除く）と、
// そこへしか進めない道
function findTraps(w) {
  const { nodes, edges } = w.roads, trap = new Uint8Array(edges.length * 2);
  for (let changed = true, n = 0; changed && n < 50; n++) {
    changed = false;
    edges.forEach((e, ei) => {
      for (const dir of [1, -1]) {
        const k = ei * 2 + (dir > 0 ? 1 : 0);
        if (trap[k] || !canGo(e, dir)) continue;
        const node = dir > 0 ? e.b : e.a;
        if (nodes[node].clip) continue;
        let outs = 0, ok = 0;
        for (const fi of nodes[node].e) {
          const f = edges[fi];
          for (const fd of [1, -1]) {
            if ((fd > 0 ? f.a : f.b) !== node || !canGo(f, fd) || (fi === ei && fd === -dir)) continue;
            outs++;
            if (!trap[fi * 2 + (fd > 0 ? 1 : 0)]) ok++;
          }
        }
        if (!outs && canGo(e, -dir) && !trap[ei * 2 + (dir > 0 ? 0 : 1)]) continue;        // 行き止まりで折り返せる
        if (!ok) { trap[k] = 1; changed = true; }
      }
    });
  }
  return trap;
}
// 次に進む辺を決めておく（曲がる前に速度を落とし、次の辺の前の車も見るため）
function chooseNext(w, car) {
  const { nodes, edges } = w.roads, e = edges[car.e];
  const node = car.dir > 0 ? e.b : e.a, hd = endDir(e, car.dir);
  const cand = [];
  for (const ei of nodes[node].e) {
    const f = edges[ei];
    for (const dir of [1, -1]) {
      if ((dir > 0 ? f.a : f.b) !== node || !canGo(f, dir)) continue;
      if (ei === car.e && dir === -car.dir) continue;
      const sd = startDir(f, dir), c = hd[0] * sd[0] + hd[1] * sd[1];
      cand.push([ei, dir, c, ROAD[f.info.cls][3] * (c > 0.7 ? 6 : c > -0.3 ? 1 : 0.05)]);
    }
  }
  if (!cand.length) {
    car.next = canGo(e, -car.dir) ? { e: car.e, dir: -car.dir, c: -1 } : null;     // 行き止まり: 折り返す
    return;
  }
  const free = cand.filter(c => !w.trap[c[0] * 2 + (c[1] > 0 ? 1 : 0)]);         // 出られなくなる道には入らない
  const c = pick(free.length ? free : cand);
  car.next = { e: c[0], dir: c[1], c: c[2] };
}
// 交差点の決まり: 大きめの道（tertiary 以上）が 3 方向以上から集まる点には信号（向きの 2 組が交互に青）。それ以外で、
// 細い道から太い道へ出るところは一時停止。node -> { sig: [軸 x, y], off } か { stop: Set（止まる辺） }
const SIG = { green: 22, yellow: 3, red: 2 };          // 秒。組 A の青・黄・全部赤、組 B も同じ長さ
function controls(g) {
  const out = new Map();
  g.nodes.forEach((nd, ni) => {
    const arms = [];
    for (const ei of nd.e) {
      const e = g.edges[ei];
      if (e.a === ni) arms.push([ei, RANK[e.info.cls], startDir(e, 1)]);
      if (e.b === ni) arms.push([ei, RANK[e.info.cls], startDir(e, -1)]);
    }
    if (arms.length < 3) return;
    const big = arms.filter(a => a[1] >= 1).sort((a, b) => b[1] - a[1]);
    if (big.length >= 3) out.set(ni, { sig: big[0][2], off: rnd() * 2 * (SIG.green + SIG.yellow + SIG.red) });
    else {
      const top = Math.max(...arms.map(a => a[1]));
      const stop = new Set(arms.filter(a => a[1] < top).map(a => a[0]));
      if (stop.size) out.set(ni, { stop });
    }
  });
  return out;
}
// 信号の色（0 青、1 黄、2 赤）。hd: 交差点へ入る向き
function signalAt(w, c, hd) {
  const T = SIG.green + SIG.yellow + SIG.red, t = (w.time + c.off) % (2 * T);
  const groupA = Math.abs(hd[0] * c.sig[0] + hd[1] * c.sig[1]) > 0.7071;
  const u = groupA ? t : (t + T) % (2 * T);
  return u < SIG.green ? 0 : u < SIG.green + SIG.yellow ? 1 : 2;
}
// 曲がり角の曲線の長さの半分 D [m]（角の手前 D から、先 D まで）。太い道ほど大きく回る
const RANK = { motorway: 5, trunk: 4, primary: 3, secondary: 2, tertiary: 1, minor: 0 };
const joinD = (a, b) => Math.min(8 + 2 * Math.max(RANK[a.info.cls] || 0, RANK[b.info.cls] || 0), 0.45 * a.len, 0.45 * b.len);
const A_LAT = 2.0;     // 曲がるときの横向きの加速度 [m/s²]（右左折の速さが 10〜20 km/h ほどになる）
// 辺 e を dir の向きに s 進んだ点と、進む向き
function along(e, dir, s) {
  const [x, y, tx, ty] = edgeAt(e, dir > 0 ? s : e.len - s);
  return [x, y, tx * dir, ty * dir];
}
// 半径 1 の、クロソイド・円弧・クロソイドの曲線（曲がる角 phi の向きへ）: 曲がり具合が 0 から 1 まで同じ割合で増え、
// しばらく 1 のままで、また 0 まで減る（クロソイドと円弧の長さは同じ）。始めは原点で +x 向き。pts と、始めと終わりの
// 接線の交わる点までの距離 T
const CLOTHOIDS = new Map();
function unitTurn(phi) {
  const key = Math.round(phi * 200);
  if (CLOTHOIDS.has(key)) return CLOTHOIDS.get(key);
  const a = Math.abs(key / 200), sg = Math.sign(key) || 1, Ls = a / 2, L = 3 * Ls, N = 30, ds = L / N;
  const k = s => s < Ls ? s / Ls : s < 2 * Ls ? 1 : (L - s) / Ls;
  const pts = [[0, 0]];
  let x = 0, y = 0, th = 0;
  for (let i = 0; i < N; i++) {
    const s0 = i * ds, thm = th + k(s0 + ds / 4) * ds / 2;       // 真ん中の向きで進める
    x += Math.cos(thm) * ds; y += Math.sin(thm) * ds * sg;
    th += (k(s0) + 4 * k(s0 + ds / 2) + k(s0 + ds)) / 6 * ds;
    pts.push([x, y]);
  }
  const T = x - Math.abs(y) / Math.tan(a);
  const r = { pts, T };
  CLOTHOIDS.set(key, r);
  return r;
}
// 曲がり角の線: 入る車線の線（道の中心線から進む向きの左へ off0）の、角の手前 D の点 A から、出る車線の線（off1）の
// 先 D の点 C まで。2 本の車線の線の交わる点 X の、近いほうの距離 T に合わせて、クロソイド・円弧・クロソイドの曲線を
// 置き（実際の車の右左折の跡の形。曲がり具合が少しずつ変わる）、残りはまっすぐつなぐ。車線の線の上で作るので、
// 左折は小さく、右折は大きく回る。pts・tab: 線の上の点と、そこまでの長さ、rmin: いちばん小さい曲がりの半径 [m]
function makeTurn(e, dir, off0, ne, ndir, off1) {
  const D = joinD(e, ne);
  const [ax, ay, atx, aty] = along(e, dir, e.len - D), [cx, cy, ctx, cty] = along(ne, ndir, D);
  const A = [ax - aty * off0, ay + atx * off0], C = [cx - cty * off1, cy + ctx * off1];
  const cr = atx * cty - aty * ctx, phi = Math.atan2(cr, atx * ctx + aty * cty);
  let pts = null, rmin = Infinity;
  if (Math.abs(phi) > 0.05 && Math.abs(phi) < 2.6) {
    const t1 = ((C[0] - A[0]) * cty - (C[1] - A[1]) * ctx) / cr, X = [A[0] + atx * t1, A[1] + aty * t1];
    const t2 = (C[0] - X[0]) * ctx + (C[1] - X[1]) * cty, T = Math.min(t1, t2);
    if (T > 0.5) {
      const u = unitTurn(phi), k = T / u.T, S = [X[0] - atx * T, X[1] - aty * T];
      pts = [A];
      if (t1 - T > 0.05) pts.push(S);
      for (const [x, y] of u.pts) if (x || y) pts.push([S[0] + (atx * x - aty * y) * k, S[1] + (aty * x + atx * y) * k]);
      if (t2 - T > 0.05) pts.push(C);
      rmin = k;
    }
  }
  if (!pts) {       // ほぼまっすぐ（車線が変わるだけ）か、折り返すほどの角: 3 次の曲線でつなぐ
    const k = D * 0.66, P1 = [A[0] + atx * k, A[1] + aty * k], P2 = [C[0] - ctx * k, C[1] - cty * k];
    pts = [A];
    for (let i = 1; i <= 24; i++) {
      const t = i / 24, u = 1 - t, b0 = u * u * u, b1 = 3 * u * u * t, b2 = 3 * u * t * t, b3 = t * t * t;
      pts.push([b0 * A[0] + b1 * P1[0] + b2 * P2[0] + b3 * C[0], b0 * A[1] + b1 * P1[1] + b2 * P2[1] + b3 * C[1]]);
    }
    for (let i = 1; i + 1 < pts.length; i++) {        // 3 つの点を通る円の半径
      const [a, b, c] = [pts[i - 1], pts[i], pts[i + 1]];
      const ab = Math.hypot(b[0] - a[0], b[1] - a[1]), bc = Math.hypot(c[0] - b[0], c[1] - b[1]), ca = Math.hypot(a[0] - c[0], a[1] - c[1]);
      const ar = Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]));
      if (ar > 1e-9) rmin = Math.min(rmin, ab * bc * ca / (2 * ar));
    }
  }
  const tab = [0];
  for (let i = 1; i < pts.length; i++) tab.push(tab[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
  return { pts, tab, L: tab[tab.length - 1], D, rmin };
}
// 曲がり角の曲線の、f（0〜1。曲線の長さの割合）の点と向き
function turnAt(tr, f) {
  const want = Math.min(Math.max(f, 0), 1) * tr.L, tab = tr.tab;
  let i = 1;
  while (i < tab.length - 1 && tab[i] < want) i++;
  const a = tr.pts[i - 1], b = tr.pts[i], l = tab[i] - tab[i - 1] || 1, t = (want - tab[i - 1]) / l;
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, (b[0] - a[0]) / l, (b[1] - a[1]) / l];
}
// 車がいまの辺から次の辺へ曲がるときの曲線（車線が変わらなければ前に作ったもの）
function turnFor(w, car) {
  const { edges } = w.roads, n = car.next, k = car.turnKey;
  if (!k || k[0] !== car.e || k[1] !== car.dir || k[2] !== n.e || k[3] !== n.dir || k[4] !== car.lane || k[5] !== car.off) {
    const ne = edges[n.e], lanes = ROAD[ne.info.cls][1];
    car.turn = makeTurn(edges[car.e], car.dir, car.off, ne, n.dir, laneOffset(w, ne, Math.min(car.lane, lanes - 1)));
    car.turnKey = [car.e, car.dir, n.e, n.dir, car.lane, car.off];
  }
  return car.turn;
}
// 車の前の車軸の真ん中の位置と、そこでの進む向き（車線の上。曲がり角では曲線の上）
function carPose(w, car) {
  const { edges } = w.roads, e = edges[car.e];
  if (car.next && car.next.e !== car.e) {
    const tr = turnFor(w, car), rest = e.len - car.s;
    if (rest < tr.D) return turnAt(tr, (tr.D - rest) / (2 * tr.D));
  }
  if (car.prev && car.s < car.prev.D) return turnAt(car.prev, 0.5 + car.s / (2 * car.prev.D));
  const [x, y, tx, ty] = along(e, car.dir, car.s);
  return [x - ty * car.off, y + tx * car.off, tx, ty];
}
// 加速度を少しずつ変える（急に変わらないよう）。want: ほしい加速度、jUp・jDown: 1 秒に変えてよい量（増やす・減らす）
function easeAccel(o, want, jUp, jDown, dt) {
  o.a = want > o.a ? Math.min(want, o.a + jUp * dt) : Math.max(want, o.a - jDown * dt);
  o.v = Math.max(0, o.v + o.a * dt);
  if (o.v === 0 && o.a < 0) o.a = 0;
}
// 電車の車体の箱 [真ん中 x, y, 前への向き x, y, 長さ, 幅, 速さ]（車がよけるため）
function trainBoxes(w) {
  const out = [];
  for (const t of w.trains) {
    let hi = t.head;
    for (const c of t.cars) {
      const qa = routeAt(w, t, hi), qb = routeAt(w, t, hi - c.L);
      hi -= c.L + t.spec.gap;
      if (!qa || !qb) continue;
      spread(w, qa); spread(w, qb);
      const l = Math.hypot(qa[0] - qb[0], qa[1] - qb[1]) || 1;
      out.push([(qa[0] + qb[0]) / 2, (qa[1] + qb[1]) / 2, (qa[0] - qb[0]) / l, (qa[1] - qb[1]) / l, c.L, meshes[names[c.mesh]].wid, t.v]);
    }
  }
  return out;
}
function stepCars(w, dt) {
  w.time += dt;
  w.tboxes = w.rt ? trainBoxes(w) : [];
  const { edges } = w.roads;
  const lanes = new Map();
  const lk = (e, dir, lane) => (e * 2 + (dir > 0 ? 1 : 0)) * 4 + Math.min(lane, 3);
  for (const car of w.cars) {
    const k = lk(car.e, car.dir, car.lane);
    if (!lanes.has(k)) lanes.set(k, []);
    lanes.get(k).push(car);
  }
  for (const l of lanes.values()) l.sort((a, b) => a.s - b.s);
  for (const car of w.cars) {
    const e = edges[car.e], l = lanes.get(lk(car.e, car.dir, car.lane)), i = l.indexOf(car);
    // 前のもの（前の車か、止まる停止線）: [すき間 m, その速さ, 止まるときに空けるすき間]
    let gap = Infinity, lead = 0;
    const half = car.L / 2;
    if (i + 1 < l.length) { gap = l[i + 1].s - car.s - half - l[i + 1].L / 2; lead = l[i + 1].v; }
    else if (car.next && car.next.e !== car.e) {
      const nl = lanes.get(lk(car.next.e, car.next.dir, car.lane));
      if (nl && nl.length) { gap = e.len - car.s + nl[0].s - half - nl[0].L / 2; lead = nl[0].v; }
    }
    if (gap < -0.5) gap = Infinity;      // 横の道から入ってきて重なった車は見ない（急に止まらないよう。すぐに離れる）
    // 電車: 進む先（前の車軸からまっすぐ 25 m まで）に電車の車体があれば、前のものとみなす（路面電車の後ろについて走り、
    // 踏切では、来る電車（4 秒で進む先まで）が過ぎるのを待つ）
    if (w.tboxes.length) {
      const [px, py, tx, ty] = carPose(w, car), hw = meshes[names[car.mesh]].wid / 2 + 0.3;
      car.px = px; car.py = py; car.tx = tx; car.ty = ty;      // 路面電車が見る（前を同じ向きに走る車）
      for (const b of w.tboxes) {
        if ((b[0] - px) ** 2 + (b[1] - py) ** 2 > 60 * 60) continue;
        for (let d = 0; d <= 25; d += 1.5) {
          const qx = px + tx * d - b[0], qy = py + ty * d - b[1], al = qx * b[2] + qy * b[3], la = -qx * b[3] + qy * b[2];
          if (al < b[4] / 2 + b[6] * 4 && al > -b[4] / 2 && Math.abs(la) < b[5] / 2 + hw) {
            const gT = d - 0.2 * car.L, dot = tx * b[2] + ty * b[3];
            if (gT < gap) { gap = Math.max(gT, 0); lead = dot > 0.7 ? b[6] * dot : 0; }
            break;
          }
        }
      }
    }
    const rest = e.len - car.s;
    // 出したい速さ: 道の速さ。曲がる前と行き止まりの前は、そこまでの距離に合わせて下げる
    let v0 = car.vmax;
    if (!car.next) v0 = Math.min(v0, Math.max(0.5, Math.sqrt(2 * 2 * Math.max(0, rest - half - 1))));
    else if (car.next.e !== car.e) {         // 曲がり角: 曲線の半径で決まる速さ（横向きの加速度 A_LAT）まで、手前から下げる
      const tr = turnFor(w, car), vt = Math.max(2.5, Math.sqrt(A_LAT * tr.rmin));
      if (vt < v0) v0 = Math.min(v0, Math.sqrt(vt * vt + 2 * 1.6 * Math.max(0, rest - tr.D)));
    }
    if (car.prev && car.s < car.prev.D) v0 = Math.min(v0, Math.max(2.5, Math.sqrt(A_LAT * car.prev.rmin)));    // 曲がっている途中
    // 交差点: 信号が赤（黄で止まれるときも）なら、一時停止なら一度止まってから、停止線（交差点の手前）で止まる
    let line = Infinity;
    const node = car.dir > 0 ? e.b : e.a, ctl = car.next && car.next.e !== car.e ? w.ctrl.get(node) : null;
    if (ctl) {
      const d = rest - half - (ctl.sig ? 5 : 3);
      // もう無理なく止まれない近さなら、そのまま進む（信号が黄や赤に変わったときや、短い道から入ってすぐのとき）
      if (car.go !== node && d > -0.5 && d < car.v * car.v / (2 * 3.5) && car.v > 2) car.go = node;
      if (car.go === node) {}
      else if (ctl.sig) {
        const col = signalAt(w, ctl, endDir(e, car.dir));
        if (d > -0.5 && (col === 2 || (col === 1 && d > car.v * car.v / (2 * 3.5)))) line = d;
      } else if (ctl.stop.has(car.e) && car.stopped !== node && d > -0.5) {
        line = d;
        if (car.v < 0.2 && d < 1.2) { car.wait = (car.wait || 0) + dt; if (car.wait > 1.5) { car.stopped = node; car.wait = 0; line = Infinity; } }
      }
    }
    // 踏切: 渡った先に車 1 台が入る空きがなければ、踏切の手前で止まる（線路の上で止まらないよう）
    for (const xu of w.xing[car.e]) {
      const d = (car.dir > 0 ? xu : e.len - xu) - car.s - half;
      if (d > 4 && d < 40 && gap + lead * 2 < d + 3 + car.L + 1) line = Math.min(line, d - 3.5);
    }
    // 加速度は IDM（前のものとのすき間と速さの差から、早めに少しずつブレーキをかける）。それを、さらに少しずつ変える
    const b = 2.5, idm = (s, vl, s0, T) => {
      const st = s0 + Math.max(0, car.v * T + car.v * (car.v - vl) / (2 * Math.sqrt(car.acc * b)));
      return (st / Math.max(s, 0.05)) ** 2;
    };
    const near = Math.max(idm(gap, lead, 2, 1.2), idm(line + 0.5, 0, 0.5, 0.3));
    const want = Math.max(-7, car.acc * (1 - (car.v / Math.max(v0, 0.1)) ** 4 - near));
    easeAccel(car, want, 3, want < -3.5 ? 14 : 7, dt);
    if (gap < 0.3 || line < 0) { car.v = 0; car.a = Math.min(car.a, 0); }     // ぶつからないよう（ふつうは起きない）
    car.s += car.v * dt;
    let guard = 0;
    while (car.s > edges[car.e].len && guard++ < 8) {
      if (!car.next) {
        // 区画の端から出ていった（か、地図の切れ目の一方通行の行き止まりに来た）: 区画の端から入ってくる別の車にする
        if (reEnter(w, car, lanes, lk)) break;
        car.s = edges[car.e].len; car.v = 0; break;
      }
      car.s -= edges[car.e].len;
      car.prev = car.next.e !== car.e ? turnFor(w, car) : null;
      car.e = car.next.e; car.dir = car.next.dir;
      car.stopped = null; car.wait = 0; car.go = null;
      const ne = edges[car.e];
      car.vmax = ROAD[ne.info.cls][0] * (0.85 + 0.3 * rnd());
      if (car.lane >= ROAD[ne.info.cls][1]) car.lane = ROAD[ne.info.cls][1] - 1;
      car.off = laneOffset(w, ne, car.lane);     // 曲がり角の曲線が、この車線の線へつないでいる
      chooseNext(w, car);
    }
  }
}

// ---- 電車を走らせる線路の網
// 電車は線路の網（辺）の上を、先の辺を決めながら走る。単線と複線を見分けて、ぶつからないようにする:
// - 区間: 分かれ目（3 本以上の辺が集まる点）と行き止まりのあいだの、辺のつながり。区間ごとに、使っている（入ると決めた）
//   電車と、その向きを数え、反対向きの電車がいる区間には入らない（同じ向きなら、前の電車との間をあけて続いて入る）
// - 単線の区間へは、その先の行き違いのできる所（2 本以上に分かれる所。複線や、駅の行き違いの線路）の 1 本目まで、まとめて
//   入ると決めてから入る。決められなければ、手前の分かれ目の、線路が離れる所で待つ（行き違えずに向かい合わないよう）
// - 複線では左側を走る（左側通行の国）。行き止まりの区間（終点）には 1 編成だけ入る
// - 区画の端（タイルで切った端）では、区画の外へ出ていき、となりの線路（複線の反対側）を、なければ同じ線路を戻ってくる
const TRACK_SEP = 2.5;      // 並んだ線路を電車どうしがぶつからずに通れる、線路の中心の間隔 [m]（地図の複線は 2.8 m ほどの間隔）
const endNode = (g, sg) => { const e = g.edges[sg.e]; return sg.dir > 0 ? e.b : e.a; };
// 点から折れ線までの距離
function distToPts(pts, x, y) {
  let best = Infinity;
  for (let i = 0; i + 1 < pts.length; i++) {
    const a = pts[i], b = pts[i + 1], dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy;
    const t = l2 < 1e-9 ? 0 : Math.min(Math.max(((x - a[0]) * dx + (y - a[1]) * dy) / l2, 0), 1);
    best = Math.min(best, Math.hypot(a[0] + dx * t - x, a[1] + dy * t - y));
  }
  return best;
}
// 区間に分ける。blockOf: 辺 -> 区間、sgn: 区間の向き（つながりの片方の端から他方へ）に対する辺の向き
function makeBlocks(g) {
  const E = g.edges, N = g.nodes, deg = N.map(n => n.e.length);
  const blockOf = new Int32Array(E.length).fill(-1), sgn = new Int8Array(E.length), blocks = [];
  for (let e0 = 0; e0 < E.length; e0++) {
    if (blockOf[e0] >= 0) continue;
    const b = { edges: [e0], ends: [], users: new Map(), excl: false };
    blockOf[e0] = blocks.length; sgn[e0] = 1;
    blocks.push(b);
    for (const fwd of [true, false]) {
      let prev = e0, node = fwd ? E[e0].b : E[e0].a;
      while (deg[node] === 2) {
        const f = N[node].e[0] === prev ? N[node].e[1] : N[node].e[0];
        if (blockOf[f] >= 0) break;
        const fe = E[f];
        blockOf[f] = blockOf[e0]; b.edges.push(f);
        sgn[f] = fwd ? (fe.a === node ? 1 : -1) : (fe.b === node ? 1 : -1);
        prev = f; node = fe.a === node ? fe.b : fe.a;
      }
      b.ends.push(node);
    }
  }
  return { blockOf, sgn, blocks, deg };
}
// 線路の網の、電車を走らせるための下ごしらえ（w.rt）
function prepRails(w) {
  const g = w.rails, R = makeBlocks(g);
  R.clr = new Map(); R.stops = new Map(); R.wrap = new Map();
  // 区画の端の行き止まり: 25 m 以内に、同じ種類で同じ向きの線路の、区画の端の行き止まりがあれば、そこから戻ってくる（複線）
  g.nodes.forEach((n, i) => {
    if (!n.clip || n.e.length !== 1) return;
    const e = g.edges[n.e[0]], d0 = endDir(e, e.b === i ? 1 : -1);
    let best = [i, Infinity];
    g.nodes.forEach((m, j) => {
      if (j === i || !m.clip || m.e.length !== 1) return;
      const f = g.edges[m.e[0]];
      if (f.info.kind !== e.info.kind) return;
      const d1 = endDir(f, f.b === j ? 1 : -1), d = Math.hypot(m.p[0] - n.p[0], m.p[1] - n.p[1]);
      if (d > 2 && d < 25 && d0[0] * d1[0] + d0[1] * d1[1] > 0.9 && d < best[1]) best = [j, d];
    });
    R.wrap.set(i, best[0]);
  });
  // 行き止まりで折り返す区間には 1 編成だけ（終点と、となりの線路のない区画の端）
  for (const b of R.blocks) {
    b.excl = b.ends.some(n => R.deg[n] === 1 && (!R.wrap.has(n) || R.wrap.get(n) === n));
    b.dead = b.ends.some(n => R.deg[n] === 1 && !R.wrap.has(n));      // 終点（区画の端でない行き止まり）
  }
  // 同じ分かれ目から出て、TRACK_SEP より離れないまま並ぶ 2 本の線路（地図で間隔の狭い、終点の 2 本の線路など）の区間は、
  // 互いにふさぐ（片方に電車がいれば、もう片方に入らない）
  R.foul = R.blocks.map(() => []);
  g.nodes.forEach((n, ni) => {
    for (const i of n.e) for (const j of n.e) {
      const bi = R.blockOf[i], bj = R.blockOf[j];
      if (i >= j || bi === bj || g.edges[i].info.kind !== g.edges[j].info.kind) continue;
      const ei = g.edges[i], di = ei.a === ni ? 1 : -1;
      let far = false;
      for (let u = 5; u < Math.min(ei.len, 60) && !far; u += 2) { const [x, y] = along(ei, di, u); far = distToPts(g.edges[j].pts, x, y) >= TRACK_SEP; }
      if (!far) { R.foul[bi].push(bj); R.foul[bj].push(bi); }
    }
  });
  const box = e => { let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9; for (const p of e.pts) { x0 = Math.min(x0, p[0]); y0 = Math.min(y0, p[1]); x1 = Math.max(x1, p[0]); y1 = Math.max(y1, p[1]); } return [x0 - 8, y0 - 8, x1 + 8, y1 + 8]; };
  const boxes = g.edges.map(box);
  R.near = g.edges.map((e, ei) => g.edges.map((o, oi) => oi).filter(oi => oi !== ei && g.edges[oi].info.kind === e.info.kind &&
    R.blockOf[oi] !== R.blockOf[ei] && boxes[oi][0] < boxes[ei][2] && boxes[ei][0] < boxes[oi][2] && boxes[oi][1] < boxes[ei][3] && boxes[ei][1] < boxes[oi][3]));
  // 並んだ線路の間隔: 辺ごとに 4 m おきの、となりの線路（2〜8 m 横の、向きのそろった別の区間の線路）までの距離と、その側
  // （辺の向きの左なら 1、右なら -1、なければ 0）。地図の複線は間隔が狭い（2.2〜2.8 m）ので、描くときに少し離す
  R.side = g.edges.map((e, ei) => {
    const n = Math.max(2, Math.ceil(e.len / 4) + 1), sep = new Float32Array(n), sd = new Int8Array(n);
    for (let k = 0; k < n; k++) {
      const [x, y, tx, ty] = edgeAt(e, e.len * k / (n - 1));
      let best = null;
      for (const oi of R.near[ei]) {
        const o = g.edges[oi];
        for (let i = 0; i + 1 < o.pts.length; i++) {
          const a = o.pts[i], b = o.pts[i + 1], dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy;
          if (l2 < 1e-6) continue;
          const t = Math.min(Math.max(((x - a[0]) * dx + (y - a[1]) * dy) / l2, 0), 1), qx = a[0] + dx * t - x, qy = a[1] + dy * t - y;
          const d = Math.hypot(qx, qy);
          if (d < 8 && Math.abs(tx * dx + ty * dy) / Math.sqrt(l2) > 0.9 && (!best || d < best[0])) best = [d, tx * qy - ty * qx > 0 ? 1 : -1];
        }
      }
      if (best) { sep[k] = best[0]; sd[k] = best[1]; }
    }
    return { sep, sd };
  });
  // 複線で左側を走る向き（辺の向きなら 1、逆なら -1、並んだ線路がなければ 0）: 2〜8 m 横に、向きのそろった別の線路がある側
  R.keep = new Int8Array(g.edges.length);
  g.edges.forEach((e, ei) => {
    let vote = 0;
    for (const f of [0.25, 0.5, 0.75]) {
      const [x, y, tx, ty] = edgeAt(e, e.len * f);
      let best = null;
      g.edges.forEach((o, oi) => {
        if (o.info.kind !== e.info.kind || R.blockOf[oi] === R.blockOf[ei]) return;
        for (let i = 0; i + 1 < o.pts.length; i++) {
          const a = o.pts[i], b = o.pts[i + 1], dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy;
          if (l2 < 1e-6) continue;
          const t = Math.min(Math.max(((x - a[0]) * dx + (y - a[1]) * dy) / l2, 0), 1), qx = a[0] + dx * t - x, qy = a[1] + dy * t - y;
          const d = Math.hypot(qx, qy);
          if (d > 2 && d < 8 && Math.abs(tx * dx + ty * dy) / Math.sqrt(l2) > 0.9 && (!best || d < best[0])) best = [d, tx * qy - ty * qx];
        }
      });
      if (best) vote += best[1] < 0 ? 1 : -1;        // となりの線路が、辺の向きの右にある
    }
    R.keep[ei] = vote;
  });
  // 区間ごとにまとめて決める（長さで重みをつけた多数決。駅で別の線の線路がそばを通る辺で、向きを取り違えないよう）
  const bvote = new Float64Array(R.blocks.length);
  g.edges.forEach((e, ei) => { bvote[R.blockOf[ei]] += R.keep[ei] * R.sgn[ei] * e.len; });
  g.edges.forEach((e, ei) => {
    const v = bvote[R.blockOf[ei]] * R.sgn[ei];
    R.keep[ei] = Math.abs(v) < 1 ? 0 : (v > 0) === w.left ? 1 : -1;
  });
  return R;
}
// 分かれ目 node から、そこに集まる線路どうしが TRACK_SEP 離れるまでの距離 [m]（電車は、この手前で待つ。後ろの端がここを
// 過ぎるまでは、来た区間も使っているとみなす）
function clearAt(w, node) {
  const R = w.rt;
  if (R.clr.has(node)) return R.clr.get(node);
  const g = w.rails, es = g.nodes[node].e;
  let c = 0;
  for (const i of es) for (const j of es) {
    if (i === j) continue;
    const ei = g.edges[i], di = ei.a === node ? 1 : -1, lim = Math.min(60, ei.len);
    let u = 0;
    for (; u < lim; u += 1) { const [x, y] = along(ei, di, u); if (distToPts(g.edges[j].pts, x, y) >= TRACK_SEP) break; }
    c = Math.max(c, u);
  }
  R.clr.set(node, c);
  return c;
}
// 駅: 辺ごとの、駅の点から下ろした位置（辺の a からの距離）。near [m] より遠い駅は使わない
function edgeStops(w, near) {
  const R = w.rt;
  if (R.stops.has(near)) return R.stops.get(near);
  const g = w.rails, out = g.edges.map(() => []);
  for (const st of w.stops) g.edges.forEach((e, ei) => {
    if (e.info.kind !== st.kind) return;
    let best = null;
    for (let i = 0; i + 1 < e.pts.length; i++) {
      const a = e.pts[i], b = e.pts[i + 1], dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy;
      if (l2 < 1e-6) continue;
      const t = Math.min(Math.max(((st.p[0] - a[0]) * dx + (st.p[1] - a[1]) * dy) / l2, 0), 1);
      const d = Math.hypot(a[0] + dx * t - st.p[0], a[1] + dy * t - st.p[1]);
      if (d < near && (!best || d < best[0])) best = [d, e.cum[i] + t * Math.sqrt(l2)];
    }
    if (best && best[1] > 1 && best[1] < e.len - 1 && !out[ei].some(u => Math.abs(u - best[1]) < 40)) out[ei].push(best[1]);
  });
  R.stops.set(near, out);
  return out;
}
// ある辺から、まっすぐに近いほうへつないでいった道のり（点の並び）。両方へ伸ばす（電車の線の、おおよその形）
function trackPath(g, ei0) {
  const used = new Set([ei0]);
  const grow = (ei, dir) => {
    const out = [];
    for (let k = 0; k < 400; k++) {
      const e = g.edges[ei], node = dir > 0 ? e.b : e.a, hd = endDir(e, dir);
      let best = null;
      for (const fi of g.nodes[node].e) {
        if (used.has(fi)) continue;
        const f = g.edges[fi];
        if (f.info.kind !== e.info.kind) continue;
        const fd = f.a === node ? 1 : f.b === node ? -1 : 0;
        if (!fd) continue;
        const sd = startDir(f, fd), c = hd[0] * sd[0] + hd[1] * sd[1];
        if (c > 0.8 && (!best || c > best[2])) best = [fi, fd, c];
      }
      if (!best) break;
      used.add(best[0]); out.push([best[0], best[1]]);
      ei = best[0]; dir = best[1];
    }
    return out;
  };
  const fwd = grow(ei0, 1), bwd = grow(ei0, -1);
  const seq = [...bwd.reverse().map(([e, d]) => [e, -d]), [ei0, 1], ...fwd];
  const pts = [];
  let len = 0;
  for (const [ei, d] of seq) {
    const e = g.edges[ei], p = d > 0 ? e.pts : e.pts.slice().reverse();
    for (let i = pts.length ? 1 : 0; i < p.length; i++) pts.push(p[i]);
    len += e.len;
  }
  return { kind: g.edges[ei0].info.kind, pts, len, used };
}
// 線ごとの、電車を走らせてよい辺: 道のりから 8 m 以内に 8 割以上がある、同じ種類の辺（複線の反対側や、駅の行き違いの
// 線路）。道のりの重なる線（行き違いの線路の、どちらを通るかだけ違うもの）は、1 つにまとめる
function railLines(w) {
  const g = w.rails, lines = [], taken = new Set(), CELL = 8;
  const ids = g.edges.map((e, i) => i).sort((a, b) => g.edges[b].len - g.edges[a].len);
  for (const i0 of ids) {
    if (taken.has(i0)) continue;
    const p = trackPath(g, i0), grid = new Map();
    for (let i = 0; i + 1 < p.pts.length; i++) {
      const a = p.pts[i], b = p.pts[i + 1], n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / 2));
      for (let k = 0; k <= n; k++) {
        const x = a[0] + (b[0] - a[0]) * k / n, y = a[1] + (b[1] - a[1]) * k / n, key = pair(Math.floor(x / CELL), Math.floor(y / CELL));
        if (!grid.has(key)) grid.set(key, []);
        grid.get(key).push([x, y]);
      }
    }
    const near = (x, y) => {
      const cx = Math.floor(x / CELL), cy = Math.floor(y / CELL);
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
        for (const q of grid.get(pair(cx + dx, cy + dy)) || []) if (Math.hypot(q[0] - x, q[1] - y) < 8) return true;
      }
      return false;
    };
    const corr = new Set(p.used);
    g.edges.forEach((e, j) => {
      if (e.info.kind !== p.kind || corr.has(j)) return;
      let n = 0, ok = 0;
      for (let u = 0; u <= e.len; u += 4) { n++; const [x, y] = edgeAt(e, u); if (near(x, y)) ok++; }
      if (ok >= 0.8 * n) corr.add(j);
    });
    // 区間（分かれ目のあいだの辺のつながり）の一部が入っていれば、その区間は全部入れる（複線の駅で線路が離れる所などで、
    // 途中で行き止まりにならないよう）
    for (const j of [...corr]) for (const k of w.rt.blocks[w.rt.blockOf[j]].edges) corr.add(k);
    corr.forEach(j => taken.add(j));
    if (p.len >= 400) lines.push({ p, corr });
  }
  return lines;
}

// ---- 電車
// 電車の道のり: route（[{ e: 辺, dir }]、後ろから前へ）。head: 先頭の位置（route の始めからの距離）。後ろの端は head - total
const routeLen = (w, t) => t.route.reduce((s, sg) => s + w.rails.edges[sg.e].len, 0);
// 道のりの u の点 [x, y, 辺, 辺の a からの距離]。道のりの外（区画の外へ出ている所）なら null
function routeAt(w, t, u) {
  if (u < 0) return null;
  for (const sg of t.route) {
    const e = w.rails.edges[sg.e];
    if (u <= e.len) { const [x, y] = along(e, sg.dir, u); return [x, y, sg.e, sg.dir > 0 ? u : e.len - u]; }
    u -= e.len;
  }
  return null;
}
// 辺 sg の先へ進める辺（その線の辺で、急に折り返さないもの）
function nextSegs(w, t, sg) {
  const g = w.rails, e = g.edges[sg.e], node = endNode(g, sg), hd = endDir(e, sg.dir), out = [];
  for (const fi of g.nodes[node].e) {
    if (fi === sg.e || !t.corr.has(fi)) continue;
    const f = g.edges[fi];
    for (const dir of [1, -1]) {
      if ((dir > 0 ? f.a : f.b) !== node) continue;
      const sd = startDir(f, dir), c = hd[0] * sd[0] + hd[1] * sd[1];
      if (c > 0.3) out.push({ e: fi, dir, c });
    }
  }
  return out;
}
// 区間の、両端の線路が離れる所のあいだの長さ [m]（行き違いの線路で、ここに編成が入りきらなければ、行き違いには使えない）
function room(w, sg) {
  const R = w.rt, b = R.blocks[R.blockOf[sg.e]];
  if (b.room === undefined) b.room = b.edges.reduce((s, ei) => s + w.rails.edges[ei].len, 0) - b.ends.reduce((s, n) => s + clearAt(w, n), 0);
  return b.room;
}
// 辺 sg の区間へ入ってよいか: 反対向きの電車がいない。行き止まりの区間なら、ほかに電車がいない
// いちばん長く（60 秒より長く）待っている電車が入りたい区間には、それと反対向きには入らない（その区間にすでにいる電車は除く）
function canUse(w, t, sg) {
  const R = w.rt, bi = R.blockOf[sg.e], b = R.blocks[bi], bd = sg.dir * R.sgn[sg.e];
  for (const [o, od] of b.users) if (o !== t && (b.excl || od !== bd || (o.excl && o.excl.has(bi)))) return false;
  for (const fb of R.foul[bi]) for (const o of R.blocks[fb].users.keys()) if (o !== t) return false;
  const P = w.prio;
  if (P && P !== t && P.want.has(bi) && (b.excl || P.want.get(bi) !== bd) && !t.route.some(x => P.want.has(R.blockOf[x.e]))) return false;
  return true;
}
const claim = (w, t, sg) => { const R = w.rt; R.blocks[R.blockOf[sg.e]].users.set(t, sg.dir * R.sgn[sg.e]); };
// 道のりの先を決めて足す。戻り値: 'same'（同じ区間の続きを足した）、'cross'（次の区間へ、行き違いのできる所までを足した）、
// 'end'（行き止まりか区画の端まで足した）、false（次の区間に入れないので、何も足さない）
function planAhead(w, t) {
  const g = w.rails, R = w.rt, add = [];
  let last = t.route[t.route.length - 1], crossed = false, res = 'same', end = null, fail = false;
  for (let k = 0; k < 200; k++) {
    const cand = nextSegs(w, t, last);
    if (!cand.length) { end = R.wrap.has(endNode(g, last)) ? 'wrap' : 'dead'; res = 'end'; break; }
    const same = cand.find(c => R.blockOf[c.e] === R.blockOf[last.e]);
    if (same) { add.push(same); last = same; if (!crossed) break; continue; }
    // 分かれ目: 終点の行き止まりでない辺があれば、そのうちから（駅の、別の線の折り返しの線路などへ入って、複線を逆向きに
    // 戻ってこないよう）、入ってよい辺の、左側を走る向きの辺、まっすぐな辺、使っている電車の少ない区間を選ぶ
    // 入れなければ、入れたとしたら決める先までを、入りたい区間として覚えておく（長く待てば、ほかの電車はそこを空ける）
    const live = cand.filter(c => !R.blocks[R.blockOf[c.e]].dead);
    let ok = (live.length ? live : cand).filter(c => canUse(w, t, c));
    if (!ok.length) { fail = true; ok = live.length ? live : cand; }
    const score = c => (R.keep[c.e] === c.dir ? 2 : R.keep[c.e] === 0 ? 1 : 0) + c.c - 0.5 * R.blocks[R.blockOf[c.e]].users.size + 0.2 * rnd();
    let pick = ok[0];
    for (const c of ok) if (score(c) > score(pick)) pick = c;
    add.push(pick); last = pick; res = 'cross';
    if (cand.length >= 2 && room(w, pick) >= t.total + 4) break;     // 行き違いのできる所（2 本以上から選べて、編成が入る）まで
    crossed = true;                       // 1 本しかない（単線）なら、その区間の終わりの先まで続けて決める
  }
  if (fail) { t.want = new Map(add.map(c => [R.blockOf[c.e], c.dir * R.sgn[c.e]])); return false; }
  for (const sg of add) { t.route.push(sg); claim(w, t, sg); }
  if (end) t.end = end;
  // 行き止まり（終点）まで決めたら、そこまでの区間には、折り返して戻るまでほかの電車を入れない（後ろの端がまだ手前の
  // 区間にあるうちに折り返すことがあるので、同じ向きでも続いて入らせない）
  if (end === 'dead') t.excl = new Set([...t.route.slice(-add.length - 1)].map(c => R.blockOf[c.e]));
  return res;
}
// 行き止まりで折り返す: 道のりと車両の並びを逆にする
function reverseTrain(w, t) {
  const g = w.rails;
  let S = 0, k = 0;
  while (k < t.route.length - 1 && S + g.edges[t.route[k].e].len < t.head) { S += g.edges[t.route[k].e].len; k++; }
  t.route = t.route.slice(0, k + 1).reverse().map(sg => ({ e: sg.e, dir: -sg.dir }));
  t.head = routeLen(w, t) - (t.head - t.total);
  t.cars.reverse(); t.cars.forEach(c => { c.flip = !c.flip; });
  t.end = null; t.noStop = t.odo + 20; t.excl = null;
  // 先頭より先の辺（来るときに後ろの端の側で残していたもの）は外す。その区間には、改めて入れるか決める
  let L = routeLen(w, t);
  while (t.route.length > 1 && L - g.edges[t.route[t.route.length - 1].e].len >= t.head) L -= g.edges[t.route.pop().e].len;
}
// 描く位置 q（routeAt の [x, y, 辺, 辺の a からの距離]）を、間隔の狭い並んだ線路から少し離す（線路の中心の間隔が SPREAD に
// なるまで。分かれ目の近くで線路が寄っていく所では離さない）。地図の線路が実際の高架から横にずれている所は、その分も直す
const SPREAD = 3.4;
function spread(w, q) {
  const e = w.rails.edges[q[2]], sd = w.rt.side[q[2]], n = sd.sep.length, f = q[3] / e.len * (n - 1), k = Math.min(Math.floor(f), n - 2), t = f - k;
  let m = 0;
  for (const [j, wt] of [[k, 1 - t], [k + 1, t]]) {
    const sep = sd.sep[j];
    if (!sd.sd[j] || sep < 1.2) continue;
    const fade = Math.min(1, (sep - 1.2) / 1.0);
    m += wt * -sd.sd[j] * Math.max(0, (SPREAD - sep) / 2) * fade;      // となりの線路と反対の側へ
  }
  if (e.mv) {
    const g = Math.min(Math.max(q[3] / e.len, 0), 1) * (e.mv.length - 1), i = Math.min(Math.floor(g), e.mv.length - 2);
    m += e.mv[i] + (e.mv[i + 1] - e.mv[i]) * (g - i);
  }
  if (!m) return;
  const [, , tx, ty] = edgeAt(e, q[3]);
  q[0] -= ty * m; q[1] += tx * m;
}
function spawnTrains(w) {
  const g = w.rails, R = w.rt = prepRails(w);
  for (const line of railLines(w)) {
    const p = line.p, a = p.pts[0], b = p.pts[p.pts.length - 1];
    p.ns = Math.abs(b[1] - a[1]) > Math.abs(b[0] - a[0]);          // 線が南北向きか
    let lbr = 0, lall = 0;                                            // 線のうち、橋の上の長さの割合（高架の新幹線を分けるため）
    for (const ei of line.corr) { lall += g.edges[ei].len; if (g.edges[ei].info.br) lbr += g.edges[ei].len; }
    p.bridge = lall ? lbr / lall : 0;
    const spec = CFG.train(p, w);
    if (!spec) continue;
    const proto = spec.cars.map(([m, flip, west]) => ({ mesh: meshIx.get(m), west: meshIx.get(west || m), L: meshes[m] && meshes[m].len, flip }));
    if (proto.some(c => c.mesh === undefined)) continue;
    const total = proto.reduce((s, c) => s + c.L, 0) + spec.gap * (proto.length - 1);
    let fits = [...line.corr].filter(ei => g.edges[ei].len > total + 20 && !g.edges[ei].info.tu);
    // 複線のある線では、左側を走る向きの分かる辺（複線の所）に置く（複線の 2 本は、区画の端でつながって 1 つの輪になる
    // ので、逆向きに走る電車が 1 本でもあると、互いに入れなくなる）
    if (fits.some(ei => R.keep[ei])) fits = fits.filter(ei => R.keep[ei]);
    if (!fits.length) continue;
    const sumL = fits.reduce((s, ei) => s + g.edges[ei].len, 0);
    const count = Math.max(1, Math.round(p.len / (spec.every || 2500)));
    for (let k = 0; k < count; k++) {
      // 線の辺のどこかに置く（左側を走る向きで）。区間に入れて、行き違いのできる所までの先を決められなければ、置き直す
      for (let tries = 0; tries < 40; tries++) {
        let r = rnd() * sumL, ei = fits[0];
        for (const f of fits) { if (r < g.edges[f].len) { ei = f; break; } r -= g.edges[f].len; }
        const e = g.edges[ei], dir = R.keep[ei] || (rnd() < 0.5 ? 1 : -1), head = total + 10 + rnd() * (e.len - total - 20);
        const t = { spec, cars: proto.map(c => ({ ...c })), total, corr: line.corr, route: [{ e: ei, dir }], head, v: 0, a: 0,
          wait: rnd() * 8, end: null, odo: 0, noStop: 0, rev: false, blocked: 0, want: null, excl: null, color: spec.color, accent: spec.accent };
        if (!canUse(w, t, t.route[0])) continue;
        if (w.trains.some(o => o.route.some(sg => sg.e === ei))) continue;
        const saved = R.blocks.map(bk => new Map(bk.users));
        claim(w, t, t.route[0]);
        let res = 'same', n = 0;
        while (res === 'same' && !t.end && n++ < 50) res = planAhead(w, t);
        if (res === false || (t.excl && [...t.excl].some(bi => [...R.blocks[bi].users.keys()].some(o => o !== t)))) {
          R.blocks.forEach((bk, i) => { bk.users = saved[i]; }); continue;
        }
        w.trains.push(t);
        break;
      }
    }
  }
}
function stepTrains(w, dt) {
  const g = w.rails, R = w.rt;
  if (!R) return;
  // 後ろの端が過ぎた辺を道のりから外し（分かれ目では、線路が離れる所を過ぎるまで残す）、区間を使っている電車を数え直す
  for (const b of R.blocks) b.users.clear();
  const occ = new Map();       // 辺 -> [電車, 辺の a からの、車体の始めと終わり]
  for (const t of w.trains) {
    while (t.route.length > 1) {
      const l0 = g.edges[t.route[0].e].len;
      if (t.head - t.total < l0 + clearAt(w, endNode(g, t.route[0]))) break;
      t.route.shift(); t.head -= l0;
    }
    let S = 0;
    for (const sg of t.route) {
      claim(w, t, sg);
      const e = g.edges[sg.e], lo = Math.max(t.head - t.total, S) - S, hi = Math.min(t.head, S + e.len) - S;
      if (hi > lo) {
        if (!occ.has(sg.e)) occ.set(sg.e, []);
        occ.get(sg.e).push([t, sg.dir > 0 ? lo : e.len - hi, sg.dir > 0 ? hi : e.len - lo]);
      }
      S += e.len;
    }
  }
  // 車の後ろの端の位置と向きと速さ（8 m ごとのます目。その点の 1.6 m 以内を探すので、まわりのます目にも入れる）
  const carGrid = new Map();
  for (const c of w.cars) {
    if (c.px === undefined) continue;
    const x = c.px - c.tx * 0.8 * c.L, y = c.py - c.ty * 0.8 * c.L;
    for (const gx of new Set([Math.floor((x - 1.6) / 8), Math.floor((x + 1.6) / 8)])) for (const gy of new Set([Math.floor((y - 1.6) / 8), Math.floor((y + 1.6) / 8)])) {
      const k = gx + ',' + gy;
      if (!carGrid.has(k)) carGrid.set(k, []);
      carGrid.get(k).push([x, y, c.tx, c.ty, c.v]);
    }
  }
  // 先を決めるのは、長く待っている電車から（ほかの電車に、先に区間を取られ続けないよう）
  const order = w.trains.slice().sort((a, b) => b.blocked - a.blocked);
  w.prio = order.length && order[0].blocked > 60 && order[0].want ? order[0] : null;
  for (const t of order) {
    const s = t.spec;
    if (t.wait > 0) { t.wait -= dt; if (t.wait <= 0 && t.rev) { t.rev = false; reverseTrain(w, t); } continue; }
    let RL = routeLen(w, t);
    // 区画の外へ出きったら、となりの線路（なければ同じ線路）の端から戻ってくる。入れなければ外で待つ
    if (t.end === 'wrap' && t.head >= RL + t.total) {
      const n0 = endNode(g, t.route[t.route.length - 1]), pn = R.wrap.get(n0), pe = g.nodes[pn].e[0];
      const sg = { e: pe, dir: g.edges[pe].a === pn ? 1 : -1 };
      t.v = 0; t.a = 0;
      if (!canUse(w, t, sg)) { t.blocked += dt; t.want = new Map([[R.blockOf[sg.e], sg.dir * R.sgn[sg.e]]]); continue; }
      t.blocked = 0;
      t.route = [sg]; t.head = 0; t.end = null; claim(w, t, sg);
      t.cars.reverse(); t.cars.forEach(c => { c.flip = !c.flip; });
      t.wait = pn === n0 ? s.turn * 0.5 : 2 + 10 * rnd(); t.v = s.v * 0.7;
      continue;
    }
    // 先を決める（ブレーキで止まれる距離より先まで）
    const look = s.v * s.v / (2 * s.brake) + 60 + t.total;
    for (let n = 0; n < 20 && !t.end && RL - t.head < look; n++) {
      if (!planAhead(w, t)) { if (t.v < 0.5) t.blocked += dt; break; }
      t.blocked = 0; RL = routeLen(w, t);
    }
    // 止まる所: 道のりの終わり（区画の外へ出るなら止まらない。行き止まりなら端の手前、入れない区間なら線路が離れる手前）
    const lastN = endNode(g, t.route[t.route.length - 1]);
    const dEnd = t.end === 'wrap' ? RL + t.total + 50 - t.head : t.end === 'dead' ? RL - t.head - 0.5 : RL - t.head - clearAt(w, lastN) - 2;
    // 駅: 車体の真ん中が駅の点に来る所（いま止まった駅は、少し進むまで見ない）
    let dStop = Infinity, S = 0;
    const stops = edgeStops(w, s.near || 60);
    for (const sg of t.route) {
      const e = g.edges[sg.e];
      if (S + e.len > t.head - t.total && t.odo >= t.noStop) {
        for (const u of stops[sg.e]) {
          const d = S + (sg.dir > 0 ? u : e.len - u) + t.total / 2 - t.head;
          if (d > -0.5 && d < dStop) dStop = d;
        }
      }
      S += e.len;
    }
    // 前の電車（道のりの先の辺の上にいるもの）
    let gap = Infinity, lead = 0;
    S = 0;
    for (const sg of t.route) {
      const e = g.edges[sg.e];
      if (S + e.len > t.head - 1) {
        for (const [o, lo, hi] of occ.get(sg.e) || []) {
          if (o === t) continue;
          const st = S + (sg.dir > 0 ? lo : e.len - hi);
          if (st > t.head - 0.5 && st - t.head < gap) { gap = st - t.head; lead = o.v; }
        }
      }
      S += e.len;
    }
    // 路面電車: 線路の上を同じ向きに走る前の車にもついて走る（横切る車や、向かってくる車は見ない。車のほうが電車をよける）
    for (let d = 2; d < Math.min(gap, 50); d += 2) {
      const q = routeAt(w, t, t.head + d), q2 = q && routeAt(w, t, t.head + d + 1);
      if (!q2) break;
      const tx = q2[0] - q[0], ty = q2[1] - q[1];
      const c = (carGrid.get(Math.floor(q[0] / 8) + ',' + Math.floor(q[1] / 8)) || []).find(([x, y, cx, cy]) =>
        Math.hypot(x - q[0], y - q[1]) < 1.6 && cx * tx + cy * ty > 0.8);
      if (c) { gap = d; lead = c[4]; break; }
    }
    // 加速度は IDM（止まる所を止まったもの、前の電車を動くものとみなす）。それを、さらに少しずつ変える（電車はゆっくり）
    const dist = Math.min(dEnd, dStop), sq = Math.sqrt(s.accel * s.brake);
    const st0 = 0.2 + t.v * t.v / (2 * sq), st1 = 4 + t.v * 1.5 + t.v * (t.v - lead) / (2 * sq);
    const near = Math.max((st0 / Math.max(dist, 0.05)) ** 2, (st1 / Math.max(gap - 2, 0.05)) ** 2);
    const want = Math.max(-1.6 * s.brake, s.accel * (1 - (t.v / s.v) ** 4 - near));
    easeAccel(t, want, 0.6, 1.2, dt);
    if (dist < 0.05 || gap < 2) { t.v = 0; t.a = Math.min(t.a, 0); }
    t.head += t.v * dt; t.odo += t.v * dt;
    if (dist < 0.8 && t.v < 0.3) {
      if (dStop <= dEnd) { t.v = 0; t.a = 0; t.wait = s.dwell * (0.8 + 0.4 * rnd()); t.noStop = t.odo + 30; }      // 駅で止まる
      else if (t.end === 'dead') { t.v = 0; t.a = 0; t.wait = s.turn + rnd() * 20; t.rev = true; }                 // 終点で折り返す
    }
  }
}

// ---------------------------------------------------------------- 高さと描く値
// 地面の高さ（楕円体高）。ズーム FINE_Z 以上の Flyover のタイルで分からなければ undefined
function hAt(w, x, y) {
  const [lat, lon] = w.fr.toLL(x, y), g = FL.groundAt(lat, lon, FINE_Z);
  return g ? g.h : undefined;
}
// 線路の高さ（サーバーが写真の 3D から測ったもの。/api/rails、flyover/rails.py）を、辺ごとの e.hs（a から b へ等間隔、
// 楕円体高 [m]、分からない所は NaN）にする。rows: 線路の並び（osm.ways の rails）、hs: それぞれの高さ [cm]。辺は線を
// 切って角を丸めたものなので、辺の点からいちばん近い元の線の上の点の高さを使う。
// sides: 地図の線路が実際の高架から横にずれている所で、左へずらす長さ [cm]（ずらさない線は null）。e.mv [m] にする
function railHeights(w, rows, hs, sides) {
  const of = new Map();
  rows.forEach((r, i) => { const info = w.infos.get(r[6]); if (info && hs[i]) of.set(info, [r[6], hs[i], sides && sides[i]]); });
  for (const e of w.rails.edges) {
    if (!of.has(e.info)) continue;
    const [c, h, sd] = of.get(e.info), P = [], cum = [0];
    for (let i = 0; i + 1 < c.length; i += 2) P.push(w.fr.toXY(c[i], c[i + 1]));
    for (let i = 1; i < P.length; i++) cum.push(cum[i - 1] + Math.hypot(P[i][0] - P[i - 1][0], P[i][1] - P[i - 1][1]));
    const n = Math.max(2, Math.ceil(e.len / 2) + 1);
    e.mv = sd ? new Float32Array(n) : null;
    e.hs = Float32Array.from({ length: n }, (_, k) => {
      const [x, y, tx, ty] = edgeAt(e, e.len * k / (n - 1));
      let best = Infinity, at = 0, dir = 1;
      for (let i = 0; i + 1 < P.length; i++) {
        const [ax, ay] = P[i], dx = P[i + 1][0] - ax, dy = P[i + 1][1] - ay, l = cum[i + 1] - cum[i];
        const t = Math.min(Math.max(((x - ax) * dx + (y - ay) * dy) / (l * l || 1), 0), 1), d = Math.hypot(ax + dx * t - x, ay + dy * t - y);
        if (d < best) { best = d; at = cum[i] + l * t; dir = tx * dx + ty * dy < 0 ? -1 : 1; }
      }
      const f = at / cum[cum.length - 1] * (h.length - 1), j = Math.min(Math.floor(f), h.length - 2);
      if (sd) e.mv[k] = dir * (sd[j] + (sd[j + 1] - sd[j]) * (f - j)) / 100;
      return h[j] === null || h[j + 1] === null ? NaN : (h[j] + (h[j + 1] - h[j]) * (f - j)) / 100;
    });
  }
}
const RAIL_UP = 0.06;      // 測った高さ（枕木やバラストとレールをならした面）から、レールの上まで [m]
// 線路の高さ。測ったものがなければ undefined
function railH(e, u) {
  if (!e.hs) return undefined;
  const f = Math.min(Math.max(u / e.len, 0), 1) * (e.hs.length - 1), j = Math.min(Math.floor(f), e.hs.length - 2);
  const h = e.hs[j] + (e.hs[j + 1] - e.hs[j]) * (f - j);
  return Number.isNaN(h) ? undefined : h;
}
// deck [m]: 長い高架（新幹線）の上の高さ。橋の両端は遠く（読んでいない所）にあることが多いので、その点の前後 250 m の
// 地面の高さの、低いほうから 4 分の 1 の所に足す（駅の大きな屋根の上や、高架そのものの上を地面と測った所に引っぱられない
// よう。川のような短い低い所にも引っぱられない）
const DECK_D = Array.from({ length: 26 }, (_, i) => -250 + i * 20);
function edgeH(w, e, u, x, y, deck) {
  if (!e.info.br) return hAt(w, x, y);
  if (deck) {
    const hs = [];
    for (const d of DECK_D) {
      const [X, Y] = edgeAt(e, Math.min(Math.max(u + d, 0), e.len)), h = hAt(w, X, Y);
      if (h !== undefined) hs.push(h);
    }
    if (!hs.length) return undefined;
    hs.sort((p, q) => p - q);
    return hs[Math.floor((hs.length - 1) / 4)] + deck;
  }
  const pa = e.pts[0], pb = e.pts[e.pts.length - 1];
  const ha = hAt(w, pa[0], pa[1]), hb = hAt(w, pb[0], pb[1]);
  if (ha === undefined || hb === undefined) return undefined;
  return ha + (hb - ha) * (u / e.len);
}
const STEER_C = Math.cos(35 * RAD), STEER_S = Math.sin(35 * RAD);
const steerStat = { n: 0, over: 0 };      // 調べる用: 描いた車の数と、そのうち前の車軸の進む向きと車体の向きが 40 度より開いたもの
let nInst = 0, lastT = 0, activeNow = false, shown = params.get('cars') !== '0', paused = false;
let draws = [];        // [形の番号, 最初のインスタンス, 数]
let shelf = null, builtOnly = false;      // 調べる用: 見本棚（下の showroom）と、写真から切り出した形を使わない印
const byMesh = names.map(() => []);
const camLL = () => { const g = geodetic(cam.pos); return [g[0] / RAD, g[1] / RAD]; };
const toEcef = (w, x, y, h) => { const [lat, lon] = w.fr.toLL(x, y); return ecef(lat * RAD, lon * RAD, h); };
// 前と後ろの点（平面と高さ）から向きを決めて 1 台を置く。front・rear: 前と後ろの端の灯火（1 前照灯、-1 尾灯、0 なし）
function place(mesh, w, xf, yf, hf, xb, yb, hb, color, accent, kind, front, rear) {
  const pf = toEcef(w, xf, yf, hf), pb = toEcef(w, xb, yb, hb);
  const mid = mul(add(pf, pb), 0.5), fwd = norm(sub(pf, pb));
  const side = norm(cross(norm(mid), fwd)), up = cross(fwd, side);
  // 写真の電車なら、組み立てた運転台などの色は、写真の側面から取った色
  const ph = builtOnly ? null : photos.get(mesh);
  if (ph && ph.paint) { color = ph.paint; accent = ph.accent || ph.paint; }
  // 形の原点は車体の真ん中の真下。前後の点の真ん中から、形の長さの半分ずつ
  byMesh[mesh].push([mid[0] - cam.pos[0], mid[1] - cam.pos[1], mid[2] - cam.pos[2], rear, fwd[0], fwd[1], fwd[2], kind,
    up[0], up[1], up[2], meshes[names[mesh]].len, color[0], color[1], color[2], meshes[names[mesh]].wid, accent[0], accent[1], accent[2], front]);
}
function update(now) {
  const dt = lastT && !paused ? Math.min((now - lastT) / 1000, 0.1) : 0;
  lastT = now;
  justLoaded = false;
  wantBlock();
  const w = block;
  nInst = 0; activeNow = false; draws = [];
  if (!w || !viewPoint()) return;
  stepCars(w, dt);
  stepTrains(w, dt);
  if (!shown) return;
  byMesh.forEach(l => { l.length = 0; });
  if (shelf) {
    const [x0, y0] = w.fr.toXY(shelf.lat, shelf.lon);
    for (const [n, dx, dy, color, accent] of shelf.items) {
      const L = meshes[n].len, x = x0 + dx, y = y0 + dy;
      place(meshIx.get(n), w, x, y - L / 2, shelf.h, x, y + L / 2, shelf.h, color || [0.88, 0.89, 0.9], accent || color || [0.5, 0.5, 0.5], RAIL.test(n) ? 1 : 0, 1, -1);
    }
    activeNow = true;
    fillInst();
    return;
  }
  const [clat, clon] = camLL(), [cx, cy] = w.fr.toXY(clat, clon), R2 = DRAW_R * DRAW_R;
  const sm = Math.min(1, dt * 4);
  const { edges } = w.roads;
  for (const car of w.cars) {
    const e = edges[car.e];
    if (e.info.tu) { car.h = undefined; continue; }
    const u = car.dir > 0 ? car.s : e.len - car.s;
    const [x, y, fx0, fy0] = carPose(w, car);
    if ((x - cx) ** 2 + (y - cy) ** 2 > R2) { car.h = undefined; car.rr = null; continue; }
    // 向き: 前の車軸の真ん中（x, y）は車線の線の上を進み、後ろの車軸の真ん中 rr は、横へすべらずに、前の車軸へ向かって
    // ついていく（ゆっくり走る車の動き。後ろの車輪は前の車輪より内側を通る）。車体の向きは後ろから前の車軸へ
    const wb = car.L * 0.6;            // 前と後ろの車軸の間 [m]
    let r = car.rr;
    if (!r || Math.hypot(x - r[0], y - r[1]) > wb * 1.5 || (x - r[0]) * fx0 + (y - r[1]) * fy0 < 0) r = car.rr = [x - fx0 * wb, y - fy0 * wb];
    else {
      let dx = x - r[0], dy = y - r[1];
      const l = Math.hypot(dx, dy) || 1;
      dx /= l; dy /= l;
      // 前輪を切れるのは 35 度まで（最小回転半径 4.2〜4.8 m の乗用車ほど）。道の曲がり角がそれより急なら、車体をそこまで回す
      if (dx * fx0 + dy * fy0 < STEER_C) {
        const sgn = fx0 * dy - fy0 * dx < 0 ? -1 : 1;
        dx = fx0 * STEER_C - fy0 * STEER_S * sgn; dy = fy0 * STEER_C + fx0 * STEER_S * sgn;
      }
      r[0] = x - dx * wb; r[1] = y - dy * wb;
    }
    const fx = (x - r[0]) / wb, fy = (y - r[1]) / wb, X = (x + r[0]) / 2, Y = (y + r[1]) / 2;     // 車体の真ん中は 2 つの車軸の真ん中
    if (dt > 0) { steerStat.n++; if (fx * fx0 + fy * fy0 < Math.cos(0.7)) steerStat.over++; }
    const hh = edgeH(w, e, u, X, Y);
    if (hh === undefined) continue;
    car.h = car.h === undefined ? hh : car.h + (hh - car.h) * sm;
    const L = car.L;
    place(car.mesh, w, X + fx * L / 2, Y + fy * L / 2, car.h + 0.03, X - fx * L / 2, Y - fy * L / 2, car.h + 0.03, car.color, car.accent, 0, 1, -1);
    activeNow = true;
  }
  const rg = w.rails;
  for (const t of w.trains) {
    const s = t.spec;
    // 先頭（head）の側から順に車両を並べる。flip の車両は前（運転台）を後ろへ向ける。区画の外へ出ている車両は描かない
    let hi = t.head;
    t.cars.forEach((c, i) => {
      const a = hi, b = hi - c.L;
      hi = b - s.gap;
      const qa = routeAt(w, t, a), qb = routeAt(w, t, b);
      if (!qa || !qb) return;
      if (((qa[0] + qb[0]) / 2 - cx) ** 2 + ((qa[1] + qb[1]) / 2 - cy) ** 2 > R2) return;
      const ea = rg.edges[qa[2]], eb = rg.edges[qb[2]];
      if (ea.info.tu || eb.info.tu) return;
      spread(w, qa); spread(w, qb);
      // 高さは、測った線路の高さ。前か後ろのどちらかが分からなければ、両方を地面の高さから決める（混ぜると傾くので）。
      // どちらの場合も、写真の 3D がまだ粗い（FINE_Z より粗いタイルしかない）所では描かない
      let ha = railH(ea, qa[3]), hb = railH(eb, qb[3]), lift = Math.min(s.lift || 0, RAIL_UP);
      if (ha === undefined || hb === undefined) {
        lift = s.lift || 0;
        ha = edgeH(w, ea, qa[3], qa[0], qa[1], s.deck); hb = edgeH(w, eb, qb[3], qb[0], qb[1], s.deck);
      } else if (hAt(w, qa[0], qa[1]) === undefined || hAt(w, qb[0], qb[1]) === undefined) return;
      if (ha === undefined || hb === undefined) return;
      // 端の灯火: 編成の先頭の端は前照灯、最後の端は尾灯
      const hiEnd = i === 0 ? 1 : 0, loEnd = i === t.cars.length - 1 ? -1 : 0;
      // 左右の色が違う電車は、前（運転台）が西を向くとき、左右を入れ替えた形（west）にする（海の側がいつも同じ色になるよう）
      const mesh = (qa[0] > qb[0]) !== !!c.flip ? c.mesh : c.west;
      if (!c.flip) place(mesh, w, qa[0], qa[1], ha + lift, qb[0], qb[1], hb + lift, t.color, t.accent, 1, hiEnd, loEnd);
      else place(mesh, w, qb[0], qb[1], hb + lift, qa[0], qa[1], ha + lift, t.color, t.accent, 1, loEnd, hiEnd);
      activeNow = true;
    });
  }
  fillInst();
}
const RAIL = /^m?(aitram|kiha|e?521|e7)/i;
// byMesh に置いたものを、GPU のインスタンスの入れ物に書く
function fillInst() {
  let k = 0;
  byMesh.forEach((l, mi) => {
    const start = k;
    for (const d of l) { if (k >= MAX_INST) break; instData.set(d, k * INST_F); k++; }
    if (k > start) draws.push([mi, start, k - start]);
  });
  nInst = k;
  if (k) device.queue.writeBuffer(instBuf, 0, instData, 0, k * INST_F);
}
// 描く（drawScene の地面と建物のパスの中で。samples: そのパスのアンチエイリアスの倍率、H: 描く画素の高さ）
const uniData = new Float32Array(20);
function draw(pass, vp, samples, frameGroup, H) {
  if (!nInst || !shown) return;
  const pipe = pipeFor(samples), mpipe = models.size ? modelPipeFor(samples) : null, spipe = shadePipeFor(samples);
  if (!pipe) return;
  uniData.set(vp);
  uniData[16] = 2 * Math.tan(fovy(1) / 2) / Math.max(H || 1000, 1);
  device.queue.writeBuffer(uniBuf, 0, uniData);
  pass.setBindGroup(0, group); pass.setBindGroup(1, frameGroup);
  if (spipe) { pass.setPipeline(spipe); for (const [, start, count] of draws) pass.draw(6, count, 0, start); }     // 影を先に
  if (mpipe) {
    pass.setPipeline(mpipe);
    pass.setVertexBuffer(0, modelBuf); pass.setBindGroup(2, modelGroup);
    for (const [mi, start, count] of draws) { const m = models.get(mi); if (m) pass.draw(m[1], count, m[0], start); }
  }
  pass.setPipeline(pipe);
  pass.setVertexBuffer(0, vbuf);
  // 形を組み立てたもの。写真から切り出した形のあるものは、夜の灯火だけ（写真のパイプラインができるまでは全部）
  const ppipe = photos.size && !builtOnly ? photoPipeFor(samples) : null;
  for (const [mi, start, count] of draws) {
    const ph = ppipe && photos.get(mi), m = ph ? ph.lamp : mi;
    if (meshes[names[m]].count) pass.draw(meshes[names[m]].count, count, first[m], start);
  }
  if (!ppipe) return;
  pass.setPipeline(ppipe);
  pass.setBindGroup(0, group); pass.setBindGroup(1, frameGroup);
  for (const [mi, start, count] of draws) {
    const ph = photos.get(mi);
    if (!ph) continue;
    for (const g of ph.cab ? [ph, ph.cab] : [ph]) {
      pass.setVertexBuffer(0, g.vbuf);
      for (const [f, n, bg] of g.groups) { pass.setBindGroup(2, bg); pass.draw(n, count, f, start); }
    }
  }
}
return {
  on: true, prefetch, update, draw,
  toggle: () => { shown = !shown; nInst = 0; return shown; },
  get shown() { return shown; },
  get active() { return activeNow && shown; },
  get pending() { return loadingKey !== '' || justLoaded; },
  // 調べる用: 止める（true）・動かす（false）
  pause: (v = !paused) => { paused = v; return paused; },
  // 調べる用: 見本棚。items [形, 東へ m, 北へ m, 色, 帯の色] を、南を前にして、緯度 lat 経度 lon 高さ h [m] に並べて、それだけを描く
  // （null で戻す）。built: 写真から切り出した形を使わない
  showroom: (s, built = builtOnly) => { shelf = s; builtOnly = built; },
  world: () => block,                                     // いまの区画の車と電車（調べる用）
  // 調べる用: 線路の、測った高さ（e.hs）と、測ったものがないときに使う高さ [種類, 橋か, 緯度, 経度, 測った高さ, 地面からの高さ]
  railHeights: (step = 20, deck) => {
    const out = [], w = block;
    if (w) for (const e of w.rails.edges) {
      if (e.info.tu) continue;
      for (let u = 0; u < e.len; u += step) {
        const [x, y] = edgeAt(e, u);
        out.push([e.info.kind, !!e.info.br, ...w.fr.toLL(x, y), railH(e, u), edgeH(w, e, u, x, y, deck)]);
      }
    }
    return out;
  },
  // 調べる用: 車と電車を sec 秒ぶん進める（dt 秒ずつ。描かない）
  sim: (sec, dt = 0.1) => { if (block) for (let k = 0; k * dt < sec; k++) { stepCars(block, dt); stepTrains(block, dt); } },
  // 調べる用: 描くもののうちカメラに近いものの [距離 m, 形, 緯度, 経度, 高さ]
  nearest: (n = 5) => {
    const out = [];
    byMesh.forEach((l, mi) => { for (const d of l) { const p = [d[0] + cam.pos[0], d[1] + cam.pos[1], d[2] + cam.pos[2]], g = geodetic(p); out.push([Math.hypot(d[0], d[1], d[2]), names[mi], g[0] / RAD, g[1] / RAD, g[2]]); } });
    return out.sort((a, b) => a[0] - b[0]).slice(0, n);
  },
  steer: () => ({ ...steerStat }),
  // 調べる用: 電車（描く位置。並んだ線路から離したもの）と車（前の車軸の位置と向きから）の箱 [x, y, 向き x, y, 長さ, 幅, 種類]
  boxes: () => {
    const w = block, out = [];
    if (!w) return out;
    w.trains.forEach((t, ti) => { for (const b of trainBoxes({ ...w, trains: [t] })) out.push([...b.slice(0, 6), 'train', ti]); });
    for (const car of w.cars) {
      if (w.roads.edges[car.e].info.tu) continue;
      const [x, y, tx, ty] = carPose(w, car), wb = car.L * 0.6;
      out.push([x - tx * wb / 2, y - ty * wb / 2, tx, ty, car.L, meshes[names[car.mesh]].wid, 'car']);
    }
    return out;
  },
  stats: () => block ? { cars: block.cars.length, trains: block.trains.length, drawn: nInst,
    roadEdges: block.roads.edges.length, railEdges: block.rails.edges.length, stops: block.stops.length, carved: carveStat } : null,
};
}
