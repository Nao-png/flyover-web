// WebGPU 版のビューア（gpu.html）の Flyover の 3D の建物: タイルを選び（selectFlyover）、glb を取りに行き（flyLoad）、HEVC の
// 写真を展開し（hevc.js のワーカー。OPFS のキャッシュがあればそれを使う）、GPU に載せる（flyUploads）。?raw=1 のときは
// c3m.js のワーカーでタイルをそのまま読む。gpu-render.js から切り出したもの（中身は前と同じ）。
// makeFlyover（async。HEVC を GPU で展開できるかを確かめるのを待つ）の o:
// - cfg（サーバーの設定）、params（URL の値）、cam（カメラ）、fovy（縦の画角）、hostBase（タイルを取りに行くサーバー）、geoid
// - light・NIGHT・WATER（見た目の設定）、season・seasonStat・seasonWorker・seasonMark（季節の色。seasonWorker は使うかどうかだけを見る）
// - LOAD_CENTER、flyLayout・linear・repeat・uniformBuffer（描くときのバインドグループの形、サンプラー、タイルごとの値）、
//   waveView・waveSampler（波の画像）
// - TX（gpu-textures.js の写真のテクスチャ）、GR（gpu-ground.js の地面のタイル。heightRange・UNKNOWN_RANGE・sphereOut を使う）
// - redraw（描き直す）、restale（選び直す）、changed（その両方）、isStill(now)（カメラが止まっているか）
// 返すもののうち hevc（HEVC で受け取るか）、flyActive（読み込み中の数）、flyModels（載せた数）は、変わっていく値なので、そのつど読む
'use strict';
async function makeFlyover(device, o) {
const { A, RAD, add, sub, mul, dot, len, norm, clamp, ecef, geodetic, enu, mercLat, sunAt } = GM;
const { cfg, params, cam, fovy, hostBase, geoid, light, NIGHT, WATER, season, seasonStat, seasonWorker, seasonMark,
  LOAD_CENTER, flyLayout, linear, repeat, uniformBuffer, waveView, waveSampler, TX, GR,
  redraw, restale, changed, isStill } = o;
const { dropTexture, decodeImage, bitmapTexture, upReadyP, opfsCache, bcTextureFromBytes, bcYuv, yuvTextures, frameTextures,
  dropFrames, planeTextures, noRoad, noArea, noDir, white, whiteR } = TX;
const { heightRange, UNKNOWN_RANGE, sphereOut } = GR;
const FLY = { min: cfg.minZoom, max: cfg.maxZoom };
const SHOW_PX = 175 / devicePixelRatio;
const FLY_REFINE_PX = (Number(params.get('lodpx')) || 520) / devicePixelRatio;   // CSS px（?lodpx= で変えられる）
const FLY_ACTIVE = 48, KEEP_MS = 5000, MAX_MODELS = 150, UPLOADS_PER_FRAME = 4;
// 見えるかどうかは、タイルを囲む球で決める。高さの範囲は同じ位置の地面のタイルで覚えたものを使うが、粗い地面のタイル
// （ズーム FLY_COARSE_Z 以下）の範囲は山まで含んで大きく、画面の外のタイルまで見えるとみなして読んでいた（東京で、
// 読んだタイルの 2〜4 割は最後には画面の外だった）。そういうタイルは読む順を後回しにする（順の値を FLY_PEN 倍）。
// 読むまでの間に細かい地面のタイルの高さが届けば、それで見えるかを決め直すので、画面の外のものは読まずに済む
// （昼は開いてから揃うまで 0.6〜1.9 秒ほど早くなり、読むタイルが最大 2.5 割減った。夜景は変わらない）。?flypen= で
// 変えられる（1 で前と同じ）。
// 待たせると（読まずにおくと）、地面のタイルが届くのが遅い夜景で全体が遅れたので、順を下げるだけにしている
const FLY_COARSE_Z = 8, FLY_PEN = Math.max(1, Number(params.get('flypen')) || 4);
// カメラが止まっている間は、1 コマに UPLOADS_STILL まで載せる（コマが重くなっても目立たない。展開を同時にするようにしたら、
// 載せるのを待つようになった）。?upstill= で変えられる（4 で前と同じ）
const UPLOADS_STILL = Math.max(1, Math.round(Number(params.get('upstill')) || 16));
const UPLOAD_MS = 4, UPLOAD_MS_STILL = 10;       // 1 コマで載せるのに使ってよい時間 [ms]（動かしている間、止まっている間）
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
  if (!TX.upReady) { hevcEarly.push([w, data]); return; }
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
  const still = isStill(now);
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
    if (known) { this.coarse = false; return known; }
    let z = this.z, x = this.x, y = this.y, r;
    while (z >= 1 && !(r = heightRange.get(z + '/' + x + '/' + y))) { z--; x >>= 1; y >>= 1; }
    r = r || UNKNOWN_RANGE;
    this.coarse = z <= FLY_COARSE_Z;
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
    redraw();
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
  // 夜景の街灯の画像（いちばん近い街灯までのずれ）
  const lampsP = NIGHT ? fetch(`${hostBase(t.x + t.y)}/api/lamps/${t.z}/${t.x}/${t.y}.png?v=4`, { signal: ac.signal })
    .then(r => r.ok ? r.arrayBuffer() : null).then(b => b && decodeImage(new Uint8Array(b), 'image/png', false, true)).catch(() => null) : null;
  // 夜景の範囲の画像（水面・商業地と店・線路・競技場）
  const areasP = NIGHT || WATER ? fetch(`${hostBase(t.x + t.y + 2)}/api/areas/${t.z}/${t.x}/${t.y}.png?v=3`, { signal: ac.signal })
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
    // 道路と範囲の画像。夜は待つ（街灯や車の光の元）。昼は水面の見た目にしか使わないので、まだ届いていなければ待たずに
    // 建物を出し、届いてから付ける（addMaps）。初めての場所では地図のサーバーから取るのに数秒かかり、その間、建物が出ないまま
    // 読み込みの枠（FLY_ACTIVE）もふさいでいた
    const mapsP = Promise.all([roadsP, areasP, dirsP, lampsP]);
    let maps = NIGHT ? await mapsP : await Promise.race([mapsP, new Promise(r => setTimeout(r, 0))]);
    if (!maps) { maps = []; mapsP.then(([r, a]) => addMaps(t, r, a)); }
    const [roads, areas, dirs, lamps] = maps;
    tm.queued = performance.now();
    uploads.push({ t, g, bin, frames, images, roads, areas, dirs, lamps, tm });
    queued = true;
    if (light) setSun0(t);
  } catch (e) {
    if (e.name === 'AbortError') t.state = 'none';
    else { t.state = 'failed'; t.failedAt = performance.now(); console.warn('Flyover', t.key, e); }
  } finally {
    if (!queued) dropFrames(frames);
    flyActive--; flyLoading.delete(t); t.abort = null; redraw();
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
// 車と電車（gpu-traffic.js。ページが TRAFFIC_CONFIG を決めたとき。takaoka.html）を置く地面の高さ: タイルを CARS_N x CARS_N の区画に分け、区画ごとに頂点の高さの
// 低いほうから 1 割のところ（t.ground から上へ [m]）。写真に写った車や、道にかかる屋根の上に乗らないよう、まわり 3 x 3 の区画の
// いちばん低い値にする（建物の屋根だけの区画が道の区画の高さを引き上げない）。頂点のない区画はとなりの値で埋める。
// タイルを捨てても覚えておく（flyHeights。数が増えすぎたら古いものから捨てる）
const CARS = typeof TRAFFIC_CONFIG !== 'undefined', CARS_N = 16, CARS_KEEP = 6000;
const flyHeights = new Map();
// a の lo 番目から hi - 1 番目までの中で、小さいほうから k 番目（lo から数えた添字）の値。全部は並べ替えない（a は並びが変わる）
function nth(a, lo, hi, k) {
  hi--;
  while (lo < hi) {
    const p = a[(lo + hi) >> 1];
    let i = lo, j = hi;
    while (i <= j) {
      while (a[i] < p) i++;
      while (a[j] > p) j--;
      if (i <= j) { const t = a[i]; a[i++] = a[j]; a[j--] = t; }
    }
    if (k <= j) hi = j; else if (k >= i) lo = i; else break;
  }
  return a[k];
}
// タイルを GPU に載せるたびに 1 回、画面のスレッドで動く。数万個の高さを区画ごとの配列に入れて並べ替えると 1 枚 5〜15 ms かかり、
// 載せる順番待ちができたので、使い回す配列に入れて、要る順位の値だけを探す（0.5〜1 ms）
let fgH = new Float64Array(1 << 16), fgS = new Float64Array(1 << 16), fgC = new Uint8Array(1 << 16);      // 高さ、区画の順に並べた高さ、区画
function fineGround(t, g, bin, center, step) {
  const N = CARS_N, base = dot(sub(center, t.ground), t.up), off = sub(t.ground, center), W = t.width;
  const [ox, oy, oz] = off, [ux, uy, uz] = t.up, [ex, ey, ez] = t.east, [nx, ny, nz] = t.north;
  const start = new Uint32Array(N * N + 1);
  let n = 0;
  for (const p of g.meshes[0].primitives) {
    if (g.materials[p.material].alphaMode === 'BLEND') continue;          // 木（スプラット）は使わない
    const ac = g.accessors[p.attributes.POSITION], bv = g.bufferViews[ac.bufferView];
    const v = new Int16Array(bin.buffer, bin.byteOffset + (bv.byteOffset || 0) + (ac.byteOffset || 0), ac.count * 4);
    const every = Math.max(1, Math.floor(ac.count / 60000)), most = n + Math.ceil(ac.count / every);
    if (most > fgH.length) {
      const h = new Float64Array(most * 2), c = new Uint8Array(most * 2);
      h.set(fgH.subarray(0, n)); c.set(fgC.subarray(0, n));
      fgH = h; fgC = c; fgS = new Float64Array(most * 2);
    }
    for (let i = 0; i < ac.count; i += every) {
      const x = step * v[i * 4], y = step * v[i * 4 + 1], z = step * v[i * 4 + 2];
      const dx = x - ox, dy = y - oy, dz = z - oz;
      const cu = Math.floor((0.5 + (dx * ex + dy * ey + dz * ez) / W) * N);
      const cv = Math.floor((0.5 - (dx * nx + dy * ny + dz * nz) / W) * N);
      if (cu >= 0 && cu < N && cv >= 0 && cv < N) { fgH[n] = base + x * ux + y * uy + z * uz; start[(fgC[n] = cv * N + cu) + 1]++; n++; }
    }
  }
  if (n < 50) return null;
  for (let k = 0; k < N * N; k++) start[k + 1] += start[k];
  fgS.set(fgH.subarray(0, n));
  const cut = nth(fgS, 0, n, n >> 1) - 30;         // 継ぎ目を隠す縁（真ん中より 30 m 以上低い頂点）は使わない
  const end = start.slice(0, N * N);
  for (let i = 0; i < n; i++) if (fgH[i] > cut) fgS[end[fgC[i]]++] = fgH[i];
  let grid = Array.from(end, (e, k) => { const m = e - start[k]; return m >= 3 ? nth(fgS, start[k], e, start[k] + Math.floor(m * 0.1)) : NaN; });
  const at = (r, c) => r >= 0 && r < N && c >= 0 && c < N ? grid[r * N + c] : NaN;
  for (let pass = 0; pass < N && grid.some(Number.isNaN); pass++) {
    grid = grid.map((h, k) => {
      if (!Number.isNaN(h)) return h;
      const r = Math.floor(k / N), c = k % N, nb = [at(r - 1, c), at(r + 1, c), at(r, c - 1), at(r, c + 1)].filter(x => !Number.isNaN(x));
      return nb.length ? nb.reduce((a, b) => a + b) / nb.length : NaN;
    });
  }
  const low = grid.map((h, k) => {
    const r = Math.floor(k / N), c = k % N;
    let m = h;
    for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) { const x = at(r + dr, c + dc); if (x < m) m = x; }
    return m;
  });
  if (low.some(Number.isNaN)) return null;
  return { grid: Float32Array.from(low), ground: t.ground, east: t.east, north: t.north, up: t.up, width: W, z: t.z };
}
// 地面の高さ [m]（楕円体高）と、それを取ったタイルのズーム。覚えている Flyover のタイルのうち、いちばん細かいもので。なければ null
// zMin より粗いタイルは見ない。走る車ごとに毎コマ呼ばれるので、タイルの番号は 1 度だけ計算し、鍵は数にする
const heightKey = (z, x, y) => (z * 1048576 + x) * 1048576 + y;
function groundAt(lat, lon, zMin = FLY.min) {      // 度
  const n = 2 ** FLY.max, X = Math.floor((lon + 180) / 360 * n), Y = Math.floor((1 - Math.asinh(Math.tan(lat * RAD)) / Math.PI) / 2 * n);
  for (let z = FLY.max; z >= zMin; z--) {
    const g = flyHeights.get(heightKey(z, X >> (FLY.max - z), Y >> (FLY.max - z)));
    if (!g) continue;
    const d = sub(ecef(lat * RAD, lon * RAD, 0), g.ground), N = CARS_N;
    const u = clamp((0.5 + dot(d, g.east) / g.width) * N - 0.5, 0, N - 1), v = clamp((0.5 - dot(d, g.north) / g.width) * N - 0.5, 0, N - 1);
    const c0 = Math.min(Math.floor(u), N - 2), r0 = Math.min(Math.floor(v), N - 2), fu = u - c0, fv = v - r0, G = g.grid;
    const h0 = G[r0 * N + c0] * (1 - fu) + G[r0 * N + c0 + 1] * fu, h1 = G[(r0 + 1) * N + c0] * (1 - fu) + G[(r0 + 1) * N + c0 + 1] * fu;
    return { h: h0 * (1 - fv) + h1 * fv, z };
  }
  return null;
}
// glb の形（flyover/glb.py の tile_glb）: 位置は int16 x 4（4 つ目は HEVC の材質の番号）で、ノードの translation（中心）と
// scale（1 刻みの長さ）で戻す
// あとから届いた道路と範囲の画像（昼）。GPU に載る前に届いたら、載せる列のものに入れる。載せたあとなら、画像の組
// （バインドグループ）を作り直して、描く命令の束も作り直させる（mapsRev）
let mapsRev = 0;
function addMaps(t, roads, areas) {
  if (!roads && !areas) return;
  const u = uploads.find(u => u.t === t);
  if (u) { u.roads = roads; u.areas = areas; return; }
  const md = t.model;
  if (!md || md.roads || md.areas) return [roads, areas].forEach(b => b && b.close && b.close());
  const [r, a] = [roads, areas].map(b => b ? bitmapTexture(b, 'fly') : null);
  for (const x of [r, a]) if (x) md.texs.push(x);
  md.roads = !!r; md.areas = !!a;
  for (const p of md.prims) p.bind = p.makeBind(r, a);
  mapsRev++;
  redraw();
}
function upload({ t, g, bin, frames, images, roads, areas, dirs, lamps, tm }) {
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
  const lampTex = lamps ? bitmapTexture(lamps, 'fly') : null;
  if (lampTex) texs.push(lampTex);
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
    const makeBind = (roadTex, areaTex) => device.createBindGroup({ layout: flyLayout, entries: [
      { binding: 0, resource: { buffer: uniformBuffer, size: 224 } }, { binding: 1, resource: samp },
      { binding: 2, resource: tex.createView() }, { binding: 3, resource: (yuv ? yuv.uv : white).createView() },
      { binding: 4, resource: (shade || whiteR).createView() }, { binding: 5, resource: (roadTex || noRoad).createView() },
      { binding: 6, resource: (areaTex || noArea).createView() },
      { binding: 7, resource: waveView }, { binding: 8, resource: waveSampler }, { binding: 9, resource: (dirTex || noDir).createView() },
      { binding: 10, resource: (lampTex || noRoad).createView() }] });
    const bind = makeBind(roadTex, areaTex);
    if (m.alphaMode === 'BLEND') prims.push({ splat: true, pos, uv, col: at(p.attributes.COLOR_0), count: pos.count, bind, makeBind });
    else {
      const ix = at(p.indices);
      prims.push({ splat: false, yuv: !!yuv, pos, uv, uvFloat: uv.ac.componentType === 5126, ix, ix32: ix.ac.componentType === 5125, bind, makeBind });
    }
  }
  const mid = add(center, mul([(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2], step));
  flySphere.set(t.key, { c: mid, r: len(sub(hi, lo)) * step / 2 });
  t.model = { buf: gbuf, texs, prims, center, step, off: sub(t.ground, center), ground: NIGHT ? lowGround(t, g, bin, center, step) : { low: 0, grid: new Array(16).fill(0) },
    sea: WATER || NIGHT ? geoid(mercLat(t.y + 0.5, 2 ** t.z), (t.lonW + t.lonE) / 2) : 0,   // 水面の海抜用のジオイド高 [m]
    roads: !!roadTex, areas: !!areaTex };
  if (CARS) {
    const fg = fineGround(t, g, bin, center, step);
    if (fg) {
      const k = heightKey(t.z, t.x, t.y);
      flyHeights.delete(k); flyHeights.set(k, fg);
      if (flyHeights.size > CARS_KEEP) flyHeights.delete(flyHeights.keys().next().value);
    }
  }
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
      if (t.coarse) t.pri *= FLY_PEN;       // 高さが粗いものは後回しに（上の FLY_PEN）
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
  if (flyModels > out.length && !evictTimer) evictTimer = setTimeout(() => { evictTimer = 0; changed(); }, KEEP_MS + 50);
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
  // 使った時間で切り上げる（少なくとも 1 枚）。前は、前のコマが 14 ms より重ければ 1 枚だけにしていて、描くのが重いだけの
  // ときも載せるのが止まり、展開の終わったタイルが 1 秒以上待っていた
  const still = isStill(now), lim = still ? UPLOADS_STILL : UPLOADS_PER_FRAME, ms = still ? UPLOAD_MS_STILL : UPLOAD_MS;
  for (let n = 0; n < lim && uploads.length && (!n || performance.now() - now < ms); n++) upload(uploads.shift());
  restale();
  if (uploads.length) redraw();
}

return {
  get mapsRev() { return mapsRev; },
  RAW, hevcStat, flySphere, groundAt, flyHeights, flyRoots, uploads, capturedKnown, z20Key, capturedOf, readyLog, flyLog, selectFlyover, flyUploads,
  get hevc() { return hevc; }, get flyActive() { return flyActive; }, get flyModels() { return flyModels; },
};
}
