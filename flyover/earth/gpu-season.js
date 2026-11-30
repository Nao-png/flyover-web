// WebGPU 版のビューア（gpu.html）の季節の色（?season=）で、スプラットが木の葉かどうかの印を付ける処理。
// 今のビューア（earth.js）のものをもとにしている（glb のバイト列をその場で書き換える。Cesium は使っていない）。
// 速くするため、DataView ではなく型付き配列で読み書きし、Map と Set の代わりに型付き配列の表（開番地法）、中央値は
// 並べ替えずに選ぶ（quickselect）。結果は前と同じ（スプラットのある手元の 218 タイルでビット単位で一致。13.5 秒 → 4.8 秒）
'use strict';
// メッシュの材質の写真の色を見て、(u, v) が葉の緑かを返す関数を作る（写真がなければ null）。水面などの
// くり返して貼る画像は見ない。緑の決め方: 色相 50〜165°（銅ぶきの屋根の青緑は外す）、彩度 0.15 以上、
// 色の差 0.05 以上

function isLeafGreen(r, g, b) {
  const mx = r >= g ? (r >= b ? r : b) : (g >= b ? g : b);
  const mn = r <= g ? (r <= b ? r : b) : (g <= b ? g : b);
  const d = mx - mn;
  if (d < 12.75 || d < 0.15 * mx) return false;
  let h;
  if (mx === g) h = 60 * ((b - r) / d + 2);
  else if (mx === r) h = 60 * (((g - b) / d + 6) % 6);
  else h = 60 * ((r - g) / d + 4);
  return h >= 50 && h <= 165;
}

// arr の小さいほうから k 番目の値（arr を並べ替える。O(n)）
function quickselect(arr, k) {
  let left = 0, right = arr.length - 1;
  while (left < right) {
    const pivot = arr[(left + right) >> 1];
    let i = left, j = right;
    while (i <= j) {
      while (arr[i] < pivot) i++;
      while (arr[j] > pivot) j--;
      if (i <= j) {
        const t = arr[i]; arr[i] = arr[j]; arr[j] = t;
        i++; j--;
      }
    }
    if (k <= j) right = j;
    else if (k >= i) left = i;
    else break;
  }
  return arr[k];
}

// 0 以上の整数（float64）から int32 への表（開番地法。空きは -1）
class FlatIntMap {
  constructor(initialCap) {
    let cap = 16;
    while (cap < initialCap * 2) cap <<= 1;
    this.mask = cap - 1;
    this.keys = new Float64Array(cap).fill(-1);
    this.vals = new Int32Array(cap);
    this.size = 0;
  }
  _hash(k) {
    // 36 ビットほどの整数の下と上の 32 ビットを混ぜる
    const lo = k | 0;
    const hi = Math.floor(k / 4294967296) | 0;
    let h = (lo ^ (hi * 0x9e3779b1)) | 0;
    h = Math.imul(h ^ (h >>> 16), 0x45d9f3b);
    h = Math.imul(h ^ (h >>> 16), 0x45d9f3b);
    return (h ^ (h >>> 16)) & this.mask;
  }
  _grow() {
    const oldK = this.keys, oldV = this.vals;
    const cap = oldK.length << 1;
    this.mask = cap - 1;
    this.keys = new Float64Array(cap).fill(-1);
    this.vals = new Int32Array(cap);
    for (let i = 0; i < oldK.length; i++) {
      const k = oldK[i];
      if (k >= 0) {
        let s = this._hash(k);
        while (this.keys[s] >= 0) s = (s + 1) & this.mask;
        this.keys[s] = k;
        this.vals[s] = oldV[i];
      }
    }
  }
  inc(k) {
    if ((this.size + 1) * 2 > this.keys.length) this._grow();
    let s = this._hash(k);
    while (true) {
      const ck = this.keys[s];
      if (ck === k) { this.vals[s]++; return; }
      if (ck < 0) { this.keys[s] = k; this.vals[s] = 1; this.size++; return; }
      s = (s + 1) & this.mask;
    }
  }
  set(k, v) {
    if ((this.size + 1) * 2 > this.keys.length) this._grow();
    let s = this._hash(k);
    while (true) {
      const ck = this.keys[s];
      if (ck === k) { this.vals[s] = v; return; }
      if (ck < 0) { this.keys[s] = k; this.vals[s] = v; this.size++; return; }
      s = (s + 1) & this.mask;
    }
  }
  getOrDefault(k, def) {
    let s = this._hash(k);
    while (true) {
      const ck = this.keys[s];
      if (ck === k) return this.vals[s];
      if (ck < 0) return def;
      s = (s + 1) & this.mask;
    }
  }
  has(k) {
    let s = this._hash(k);
    while (true) {
      const ck = this.keys[s];
      if (ck === k) return true;
      if (ck < 0) return false;
      s = (s + 1) & this.mask;
    }
  }
}

// 0 以上の整数（float64）から float64 への表（同じ作り。setMin で小さいほうを残す）
class FlatFloatMap {
  constructor(initialCap) {
    let cap = 16;
    while (cap < initialCap * 2) cap <<= 1;
    this.mask = cap - 1;
    this.keys = new Float64Array(cap).fill(-1);
    this.vals = new Float64Array(cap);
    this.size = 0;
  }
  _hash(k) {
    let h = Math.imul((k | 0) ^ (Math.floor(k / 4294967296) | 0), 0x45d9f3b);
    return (h ^ (h >>> 16)) & this.mask;
  }
  _grow() {
    const oldK = this.keys, oldV = this.vals;
    const cap = oldK.length << 1;
    this.mask = cap - 1;
    this.keys = new Float64Array(cap).fill(-1);
    this.vals = new Float64Array(cap);
    for (let i = 0; i < oldK.length; i++) {
      const k = oldK[i];
      if (k >= 0) {
        let s = this._hash(k);
        while (this.keys[s] >= 0) s = (s + 1) & this.mask;
        this.keys[s] = k;
        this.vals[s] = oldV[i];
      }
    }
  }
  setMin(k, v) {
    if ((this.size + 1) * 2 > this.keys.length) this._grow();
    let s = this._hash(k);
    while (true) {
      const ck = this.keys[s];
      if (ck === k) { if (v < this.vals[s]) this.vals[s] = v; return; }
      if (ck < 0) { this.keys[s] = k; this.vals[s] = v; this.size++; return; }
      s = (s + 1) & this.mask;
    }
  }
  get(k) {
    let s = this._hash(k);
    while (true) {
      const ck = this.keys[s];
      if (ck === k) return this.vals[s];
      if (ck < 0) return Infinity;
      s = (s + 1) & this.mask;
    }
  }
}

async function meshSampler(g, buf, jl, m, planes) {
  const hv = m.extras && m.extras.hevc;
  if (hv) {
    const p = planes && planes[hv.slab];
    if (!p) return null;
    const pw = p.w, ph = p.h, cw = (pw + 1) >> 1, py = p.y, puv = p.uv;
    return (u, v) => {
      let x = Math.floor(u * pw), y = Math.floor(v * ph);
      if (x < 0) x = 0; else if (x >= pw) x = pw - 1;
      if (y < 0) y = 0; else if (y >= ph) y = ph - 1;
      const Y = py[y * pw + x];
      const o = ((y >> 1) * cw + (x >> 1)) * 2;
      const U = puv[o] - 128, V = puv[o + 1] - 128;
      return isLeafGreen(Y + 1.402 * V, Y - 0.344136 * U - 0.714136 * V, Y + 1.772 * U);
    };
  }
  const bt = m.pbrMetallicRoughness && m.pbrMetallicRoughness.baseColorTexture;
  if (!bt || m.alphaMode === 'BLEND') return null;            // スプラットの材質
  const tex = g.textures[bt.index];
  if (tex.sampler === 1) return null;                         // くり返して貼る画像（水面など）
  const im = g.images[tex.source], bv = g.bufferViews[im.bufferView];
  const S = 256, o = 28 + jl + (bv.byteOffset || 0);
  const bmp = await createImageBitmap(new Blob([buf.subarray(o, o + bv.byteLength)], { type: im.mimeType }),
                                      { resizeWidth: S, resizeHeight: S, resizeQuality: 'low' });
  const cv = new OffscreenCanvas(S, S), cx = cv.getContext('2d', { willReadFrequently: true });
  cx.drawImage(bmp, 0, 0);
  bmp.close();
  const px = cx.getImageData(0, 0, S, S).data;
  return (u, v) => {
    let x = Math.floor(u * S), y = Math.floor(v * S);
    if (x < 0) x = 0; else if (x >= S) x = S - 1;
    if (y < 0) y = 0; else if (y >= S) y = S - 1;
    const i = 4 * (y * S + x);
    return isLeafGreen(px[i], px[i + 1], px[i + 2]);
  };
}

// スプラットごとに 3 つの印を、頂点の色の最下位ビットに入れる（色は 65535 分の 1 しか変わらない）。glb を
// Cesium に渡す前に、buf をその場で書き換える
// - 赤: 葉らしい形（詰まった三角形）か。建物の縁や手すりのスプラットは細長い線（いちばん長い辺の 2 乗 ÷ 面積の
//   中央値が宮内庁の屋根の青緑で 92）、葉は詰まった三角形（大手町の街路樹で 4〜5、新宿御苑で 4 前後。
//   正三角形で 2.3）なので、12 で分ける
// - 緑: まわりにスプラットが多い（茂みの中）か。木は数十〜百数十の塊になる。建物の縁は線なので少ない
//   （詰まった形のものでも）
// - 青: 緑のままにするか。木の一部がメッシュ（写真を貼った形）でできている所（大手町の街路樹など）では、
//   メッシュの緑は変えない（木のメッシュの写真まで塗ると、そばのビルの壁まで色が付いた）ので、スプラットも
//   変えずに木ごと緑のままにする。写真が緑で地面より 2.5 m 以上高いメッシュのすぐそばのスプラットと、それを
//   多く（3 割以上）含む葉のスプラットの塊（升目でつながったもの）が対象。写真の色は、HEVC の面（planes）か、
//   glb の中の JPEG を縮めて読む。細かいタイル（fine、ズーム 19 以上）だけで見る。粗いタイルでは森の樹冠も
//   メッシュになっているが、大きなスプラットがそれを覆うので、変えても緑は見えない（緑のままにすると、遠くから
//   見た森がまるごと緑になる）。そのため、メッシュのある木は、近づくと緑に変わる
async function markTreeSplats(buf, planes, fine) {
  const baseOff = buf.byteOffset;
  const dv = new DataView(buf.buffer, baseOff, buf.byteLength);
  const jl = dv.getUint32(12, true);
  const g = JSON.parse(new TextDecoder().decode(buf.subarray(20, 20 + jl)));
  const prims = g.meshes[0].primitives;
  const splat = prims.find(p => p.attributes.COLOR_0 !== undefined);
  if (!splat) return;
  const start = i => {
    const a = g.accessors[i];
    return 28 + jl + (g.bufferViews[a.bufferView].byteOffset || 0) + (a.byteOffset || 0);
  };
  const po = start(splat.attributes.POSITION), co = start(splat.attributes.COLOR_0);
  const nv = g.accessors[splat.attributes.POSITION].count, n = Math.floor(nv / 3);

  // 頂点の位置（int16 が 4 つで 8 バイトずつ）。形（いちばん長い辺の 2 乗 ÷ 面積）と中心
  const posView = new Int16Array(buf.buffer, baseOff + po, nv * 4);
  const edge = new Float32Array(n), cx = new Float32Array(3 * n), leafy = new Uint8Array(n);
  for (let k = 0; k < n; k++) {
    const p0 = 12 * k;
    const x0 = posView[p0], y0 = posView[p0 + 1], z0 = posView[p0 + 2];
    const x1 = posView[p0 + 4], y1 = posView[p0 + 5], z1 = posView[p0 + 6];
    const x2 = posView[p0 + 8], y2 = posView[p0 + 9], z2 = posView[p0 + 10];
    const ax = x1 - x0, ay = y1 - y0, az = z1 - z0;
    const bx = x2 - x0, by = y2 - y0, bz = z2 - z0;
    const dx = bx - ax, dy = by - ay, dz = bz - az;
    const a2 = ax * ax + ay * ay + az * az;
    const b2 = bx * bx + by * by + bz * bz;
    const c2 = dx * dx + dy * dy + dz * dz;
    const L2 = a2 >= b2 ? (a2 >= c2 ? a2 : c2) : (b2 >= c2 ? b2 : c2);
    const nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
    const cr = Math.hypot(nx, ny, nz);   // 面積の 2 倍
    leafy[k] = (cr > 0 && 2 * L2 / cr < 12) ? 1 : 0;
    edge[k] = Math.sqrt(L2);
    const c3 = 3 * k;
    cx[c3] = (x0 + x1 + x2) / 3;
    cx[c3 + 1] = (y0 + y1 + y2) / 3;
    cx[c3 + 2] = (z0 + z1 + z2) / 3;
  }

  // まわりの数: いちばん長い辺の中央値 × 1.5 を升目にして、中心が入る升目を数え、近い角を囲む 2 × 2 × 2 升の
  // 合計を見る
  const cell = 1.5 * (n ? quickselect(edge, n >> 1) : 1) || 1;
  const cellOf = new Int32Array(3 * n);
  const floorKeys = new Float64Array(n);
  const counts = new FlatIntMap(Math.max(64, n >> 2));
  for (let k = 0; k < n; k++) {
    const c3 = 3 * k;
    const x = cx[c3] / cell, y = cx[c3 + 1] / cell, z = cx[c3 + 2] / cell;
    cellOf[c3] = Math.round(x) + 2048;
    cellOf[c3 + 1] = Math.round(y) + 2048;
    cellOf[c3 + 2] = Math.round(z) + 2048;
    const fx = Math.floor(x) + 2048, fy = Math.floor(y) + 2048, fz = Math.floor(z) + 2048;
    const kk = fx + 4096 * (fy + 4096 * fz);
    floorKeys[k] = kk;
    counts.inc(kk);
  }

  // 写真が緑で、地面より 2.5 m 以上高いメッシュの升目。地面の写真にも上から見た木が写っているので、
  // 高さを見ないと、木の下の地面がどこでも緑になる（新宿御苑がまるごと緑のままになった）。地面の高さは、
  // 上向き（タイルの中心の向き）に測ったメッシュの頂点の高さの、まわり 3 × 3 の柱（1 本 8 m 以上）の最小
  const green = new FlatIntMap(1024);
  if (fine) {
    const T = g.nodes[0].translation || [0, 0, 1], step = (g.nodes[0].scale || [1])[0];
    const tlen = Math.hypot(T[0], T[1], T[2]);
    const ux = T[0] / tlen, uy = T[1] / tlen, uz = T[2] / tlen;
    let ev0x, ev0y, ev0z;
    if (Math.abs(uz) < 0.9) { ev0x = uy; ev0y = -ux; ev0z = 0; }
    else { ev0x = 0; ev0y = uz; ev0z = -uy; }
    const evl = Math.hypot(ev0x, ev0y, ev0z);
    const evx = ev0x / evl, evy = ev0y / evl, evz = ev0z / evl;
    const nvx = uy * evz - uz * evy, nvy = uz * evx - ux * evz, nvz = ux * evy - uy * evx;
    const col = Math.max(8 / step, 2 * cell), rise = 2.5 / step;

    const meshes = prims.filter(p => p !== splat && p.indices !== undefined);
    const ground = new FlatFloatMap(1024);
    for (let mi = 0; mi < meshes.length; mi++) {
      const p = meshes[mi];
      const pp = start(p.attributes.POSITION), cnt = g.accessors[p.attributes.POSITION].count;
      const pv = new Int16Array(buf.buffer, baseOff + pp, cnt * 4);
      for (let j = 0; j < cnt; j++) {
        const j4 = j << 2;
        const x = pv[j4], y = pv[j4 + 1], z = pv[j4 + 2];
        const k = (Math.floor((evx * x + evy * y + evz * z) / col) + 2048) * 4096
                + Math.floor((nvx * x + nvy * y + nvz * z) / col) + 2048;
        ground.setMin(k, ux * x + uy * y + uz * z);
      }
    }

    const samplers = await Promise.all(g.materials.map(m => meshSampler(g, buf, jl, m, planes)));
    for (let mi = 0; mi < meshes.length; mi++) {
      const p = meshes[mi];
      const sample = samplers[p.material];
      if (!sample) continue;
      const pp = start(p.attributes.POSITION), ip = start(p.indices), uo = start(p.attributes.TEXCOORD_0);
      const ia = g.accessors[p.indices], ua = g.accessors[p.attributes.TEXCOORD_0];
      const big = ia.componentType === 5125, uf = ua.componentType === 5126;
      const pv = new Int16Array(buf.buffer, baseOff + pp, g.accessors[p.attributes.POSITION].count * 4);
      const iv = big ? new Uint32Array(buf.buffer, baseOff + ip, ia.count)
                     : new Uint16Array(buf.buffer, baseOff + ip, ia.count);
      const uvv = uf ? new Float32Array(buf.buffer, baseOff + uo, ua.count * 2)
                     : new Uint16Array(buf.buffer, baseOff + uo, ua.count * 2);
      const uvDiv = uf ? 1 : 65535;

      for (let q = 0; q + 2 < ia.count; q += 3) {
        const v0 = iv[q], v1 = iv[q + 1], v2 = iv[q + 2];
        const p0 = v0 << 2, p1 = v1 << 2, p2 = v2 << 2;
        const x0 = pv[p0], y0 = pv[p0 + 1], z0 = pv[p0 + 2];
        const x1 = pv[p1], y1 = pv[p1 + 1], z1 = pv[p1 + 2];
        const x2 = pv[p2], y2 = pv[p2 + 1], z2 = pv[p2 + 2];
        const L = Math.max(Math.hypot(x1 - x0, y1 - y0, z1 - z0), Math.hypot(x2 - x1, y2 - y1, z2 - z1),
                           Math.hypot(x0 - x2, y0 - y2, z0 - z2));
        const ns = Math.min(Math.ceil(L / cell), 24) || 1;
        const u0 = uvv[v0 << 1] / uvDiv, t0 = uvv[(v0 << 1) + 1] / uvDiv;
        const u1 = uvv[v1 << 1] / uvDiv, t1 = uvv[(v1 << 1) + 1] / uvDiv;
        const u2 = uvv[v2 << 1] / uvDiv, t2 = uvv[(v2 << 1) + 1] / uvDiv;

        for (let i = 0; i <= ns; i++) {
          const w1 = (i + 1 / 3) / (ns + 1);
          for (let j = 0; j <= ns - i; j++) {
            const w2 = (j + 1 / 3) / (ns + 1);
            const w0 = 1 - w1 - w2;
            if (!sample(w0 * u0 + w1 * u1 + w2 * u2, w0 * t0 + w1 * t1 + w2 * t2)) continue;
            const px = w0 * x0 + w1 * x1 + w2 * x2;
            const py = w0 * y0 + w1 * y1 + w2 * y2;
            const pz = w0 * z0 + w1 * z1 + w2 * z2;
            const ck = (Math.floor((evx * px + evy * py + evz * pz) / col) + 2048) * 4096
                     + Math.floor((nvx * px + nvy * py + nvz * pz) / col) + 2048;
            let lo = Infinity;
            for (let a = -1; a <= 1; a++) {
              const row = ck + a * 4096;
              let h = ground.get(row - 1); if (h < lo) lo = h;
              h = ground.get(row); if (h < lo) lo = h;
              h = ground.get(row + 1); if (h < lo) lo = h;
            }
            if (ux * px + uy * py + uz * pz - lo < rise) continue;
            const gx = Math.floor(px / cell) + 2048;
            const gy = Math.floor(py / cell) + 2048;
            const gz = Math.floor(pz / cell) + 2048;
            green.set(gx + 4096 * (gy + 4096 * gz), 1);
          }
        }
      }
    }
  }

  // 葉のスプラットの塊（升目が隣り合うものをつなぐ）ごとに、緑のメッシュのそばのものの割合を見る
  const keep = new Uint8Array(n);
  if (green.size) {
    const near = new Uint8Array(n);
    for (let k = 0; k < n; k++) {
      const c3 = 3 * k, rx = cellOf[c3] - 1, ry = cellOf[c3 + 1] - 1, rz = cellOf[c3 + 2] - 1;
      let hit = 0;
      for (let i = 0; i < 8; i++) {
        const kk = (rx + (i & 1)) + 4096 * ((ry + ((i >> 1) & 1)) + 4096 * (rz + (i >> 2)));
        if (green.has(kk)) { hit = 1; break; }
      }
      near[k] = hit;
    }

    // 升目に 0 からの番号を振り、番号の配列でつなぐ（Union-Find）
    const cellToId = new FlatIntMap(Math.max(64, n >> 2));
    let numCells = 0;
    const cellKeys = new Float64Array(n);
    for (let k = 0; k < n; k++) {
      if (!leafy[k]) continue;
      const fk = floorKeys[k];
      if (cellToId.getOrDefault(fk, -1) < 0) {
        cellToId.set(fk, numCells);
        cellKeys[numCells] = fk;
        numCells++;
      }
    }
    const par = new Int32Array(numCells);
    for (let i = 0; i < numCells; i++) par[i] = i;
    const find = a => {
      while (par[a] !== a) { par[a] = par[par[a]]; a = par[a]; }
      return a;
    };
    for (let id = 0; id < numCells; id++) {
      const a = cellKeys[id];
      const x = a % 4096, y = Math.floor(a / 4096) % 4096, z = Math.floor(a / 16777216);
      for (let dz = -1; dz <= 1; dz++) {
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const b = (x + dx) + 4096 * ((y + dy) + 4096 * (z + dz));
            if (b > a) {
              const bid = cellToId.getOrDefault(b, -1);
              if (bid >= 0) {
                const ra = find(id), rb = find(bid);
                if (ra !== rb) par[ra] = rb;
              }
            }
          }
        }
      }
    }
    const tot = new Int32Array(numCells), hits = new Int32Array(numCells);
    for (let k = 0; k < n; k++) {
      if (!leafy[k]) continue;
      const r = find(cellToId.getOrDefault(floorKeys[k], 0));
      tot[r]++;
      if (near[k]) hits[r]++;
    }
    for (let k = 0; k < n; k++) {
      if (near[k]) { keep[k] = 1; continue; }
      if (!leafy[k]) continue;
      const r = find(cellToId.getOrDefault(floorKeys[k], 0));
      keep[k] = hits[r] >= 0.3 * tot[r] ? 1 : 0;
    }
  }

  // 頂点の色（uint16 が 4 つで 8 バイトずつ）に書く
  const colView = new Uint16Array(buf.buffer, baseOff + co, nv * 4);
  for (let k = 0; k < n; k++) {
    const c3 = 3 * k, rx = cellOf[c3] - 1, ry = cellOf[c3 + 1] - 1, rz = cellOf[c3 + 2] - 1;
    let sum = 0;
    for (let i = 0; i < 8; i++) {
      const kk = (rx + (i & 1)) + 4096 * ((ry + ((i >> 1) & 1)) + 4096 * (rz + (i >> 2)));
      sum += counts.getOrDefault(kk, 0);
    }
    const lk = leafy[k], many = sum >= 60 ? 1 : 0, kk = keep[k];
    const base = 12 * k;
    colView[base]     = (colView[base]     & ~1) | lk;
    colView[base + 1] = (colView[base + 1] & ~1) | many;
    colView[base + 2] = (colView[base + 2] & ~1) | kk;
    colView[base + 4] = (colView[base + 4] & ~1) | lk;
    colView[base + 5] = (colView[base + 5] & ~1) | many;
    colView[base + 6] = (colView[base + 6] & ~1) | kk;
    colView[base + 8] = (colView[base + 8] & ~1) | lk;
    colView[base + 9] = (colView[base + 9] & ~1) | many;
    colView[base + 10] = (colView[base + 10] & ~1) | kk;
  }
}

if (typeof module !== 'undefined') module.exports = { markTreeSplats, isLeafGreen };
