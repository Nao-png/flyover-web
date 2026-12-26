// WebGPU 版のビューア（gpu.html）の地面のタイル: Web メルカトルの四分木（衛星画像のタイルと 1 対 1）を選び（selectGround）、
// 衛星画像と地形を読んで（load）GPU に載せる（groundUpload）。北極と南極のふた（caps）も。gpu-render.js から切り出したもの
// （中身は前と同じ）。makeGround の o: cam（カメラ）、fovy（縦の画角）、hostBase（タイルを取りに行くサーバー）、NIGHT（夜景か）、
// LOAD_CENTER、groundLayout・linear・uniformBuffer（描くときのバインドグループの形、サンプラー、タイルごとの値）、TERRAIN_MAX・geoTile・sampleHeight（地形）、
// 写真のテクスチャの関数（gpu-textures.js の dropTexture・decodeImage・bitmapTexture・yuvTextures・tex1・noLight）、
// changed（タイルを読み終えたときに呼ぶ。描き直して選び直す）。返すもののうち active（読み込み中の数）と loadedCount（載せた数）は、
// 変わっていく値なので、そのつど読む
'use strict';
function makeGround(device, o) {
const { A, RAD, add, sub, mul, dot, len, norm, clamp, ecef, geodetic, mercLat } = GM;
const { cam, fovy, hostBase, NIGHT, LOAD_CENTER, groundLayout, linear, uniformBuffer, TERRAIN_MAX, geoTile, sampleHeight,
  dropTexture, decodeImage, bitmapTexture, yuvTextures, tex1, noLight, changed } = o;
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
    active--; t.abort = null; changed();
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
      // 高い山は海の高さの地平線より先でも頭が見えるので、タイルのいちばん高い所が地平線から出る距離 √(2 x 地球の半径 x 高さ)
      // だけ先まで見る（水平に近く見ると、遠くの山が消えていた）
      const top = Math.sqrt(Math.max(t._range[1], 0) * 2 * A);
      if (!t.corners.some(p => len(sub(p, camPos)) < hz + top + t.radius * 0.5 + 2000 || dot(norm(p), sub(camPos, p)) > 0)) return false;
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

return {
  indices, indexBuffer, heightRange, UNKNOWN_RANGE, GROUND_UPLOADS_PER_FRAME, groundUploads, groundUpload,
  frustumPlanes, sphereOut, selectGround,
  get active() { return active; }, get loadedCount() { return loadedCount; },
};
}
