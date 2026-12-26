// 走る車と電車の簡単な形（gpu-traffic.js が ?carve=1 のときに描く。ふだんは gpu-models.js の細かい形）。どれも箱・角柱・円柱を組み合わせて、ここで作る（外から取った 3D モデルは使わない）。
// 長さの単位は m。x が前、y が左、z が上で、原点は車体の真ん中の真下（地面かレールの上）。
// 1 頂点 = 位置 3・法線 3・材質 1（MAT）。窓・灯火・帯は、面から 1〜2 cm 浮かせた板で描く
// 電車は、形の寸法と塗り分けを、写真や公開されている寸法（長さ・幅・高さ・ドアの数など）をもとに、だいたい似せたもの:
// - 万葉線 MLRV1000 形（アイトラム）: 2 車体の連接の低床車。長さ 18.4 m、幅 2.4 m。前は傾いた大きな窓、屋根に 1 本腕のパンタグラフ
// - キハ 40 形（氷見線・城端線）: 長さ 21.3 m、幅 2.9 m の気動車。平らな前面に窓 2 つと真ん中の貫通扉、前照灯は上に 2 つ
// - 521 系（あいの風とやま鉄道）: 長さ 20 m、幅 2.95 m の電車 2 両。片側 3 つのドア、前照灯は下に
'use strict';
function makeVehicleMeshes() {
const MAT = { PAINT: 0, GLASS: 1, DARK: 2, GREY: 3, HEAD: 4, TAIL: 5, ACCENT: 6, WHITE: 7, HUB: 8, WIN: 9, SIGN: 10, COPPER: 11 };
const E = 0.015;             // 板を浮かせる距離 [m]

class Mesh {
  constructor() { this.v = []; }
  tri(a, b, c, n, m) { for (const p of [a, b, c]) this.v.push(p[0], p[1], p[2], n[0], n[1], n[2], m); }
  // 四角（a b c d の順に周る）。法線は out（外向きの目安の点）から離れる向きにそろえる
  quad(a, b, c, d, m, inside) {
    const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], w = [d[0] - a[0], d[1] - a[1], d[2] - a[2]];
    let n = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]];
    const l = Math.hypot(n[0], n[1], n[2]) || 1;
    n = n.map(x => x / l);
    if (inside) {
      const c0 = [(a[0] + c[0]) / 2 - inside[0], (a[1] + c[1]) / 2 - inside[1], (a[2] + c[2]) / 2 - inside[2]];
      if (c0[0] * n[0] + c0[1] * n[1] + c0[2] * n[2] < 0) n = n.map(x => -x);
    }
    this.tri(a, b, c, n, m); this.tri(a, c, d, n, m);
  }
  box(x0, x1, y0, y1, z0, z1, m) {
    const c = [(x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2];
    const P = (x, y, z) => [x, y, z];
    this.quad(P(x1, y0, z0), P(x1, y1, z0), P(x1, y1, z1), P(x1, y0, z1), m, c);
    this.quad(P(x0, y0, z0), P(x0, y1, z0), P(x0, y1, z1), P(x0, y0, z1), m, c);
    this.quad(P(x0, y1, z0), P(x1, y1, z0), P(x1, y1, z1), P(x0, y1, z1), m, c);
    this.quad(P(x0, y0, z0), P(x1, y0, z0), P(x1, y0, z1), P(x0, y0, z1), m, c);
    this.quad(P(x0, y0, z1), P(x1, y0, z1), P(x1, y1, z1), P(x0, y1, z1), m, c);
    this.quad(P(x0, y0, z0), P(x1, y0, z0), P(x1, y1, z0), P(x0, y1, z0), m, c);
  }
  // 横から見た形（凸の多角形 [x, z]）を、左右へ幅 2 x hw(z) で押し出す。edgeMat(i): 辺 i（点 i から i+1）の面の材質、sideMat: 横の面
  side(prof, hw, edgeMat, sideMat) {
    const n = prof.length, c = [prof.reduce((s, p) => s + p[0], 0) / n, 0, prof.reduce((s, p) => s + p[1], 0) / n];
    for (let i = 0; i < n; i++) {
      const [xa, za] = prof[i], [xb, zb] = prof[(i + 1) % n];
      this.quad([xa, -hw(za), za], [xb, -hw(zb), zb], [xb, hw(zb), zb], [xa, hw(za), za], edgeMat(i), c);
    }
    for (const s of [1, -1]) {
      for (let i = 1; i + 1 < n; i++) {
        const P = k => [prof[k][0], s * hw(prof[k][1]), prof[k][1]];
        const a = P(0), b = P(i), d = P(i + 1);
        this.tri(a, b, d, [0, s, 0], sideMat);
      }
    }
  }
  // 横の面に貼る板（x0〜x1、z0〜z1。左右両方）
  sideRect(x0, x1, z0, z1, hw, m, only) {
    for (const s of only ? [only] : [1, -1]) {
      const y = z => s * (hw(z) + E);
      this.tri([x0, y(z0), z0], [x1, y(z0), z0], [x1, y(z1), z1], [0, s, 0], m);
      this.tri([x0, y(z0), z0], [x1, y(z1), z1], [x0, y(z1), z1], [0, s, 0], m);
    }
  }
  // 横から見た形の辺 i の面に貼る板。t0〜t1 は辺に沿った割合、y0〜y1 は横の位置 [m]
  edgeRect(prof, i, t0, t1, y0, y1, m) {
    const [xa, za] = prof[i], [xb, zb] = prof[(i + 1) % prof.length];
    let nx = zb - za, nz = -(xb - xa);
    const l = Math.hypot(nx, nz) || 1; nx /= l; nz /= l;
    const cx = prof.reduce((s, p) => s + p[0], 0) / prof.length, cz = prof.reduce((s, p) => s + p[1], 0) / prof.length;
    if ((xa - cx) * nx + (za - cz) * nz < 0) { nx = -nx; nz = -nz; }
    const P = (t, y) => [xa + (xb - xa) * t + nx * E, y, za + (zb - za) * t + nz * E];
    const n = [nx, 0, nz];
    this.tri(P(t0, y0), P(t1, y0), P(t1, y1), n, m); this.tri(P(t0, y0), P(t1, y1), P(t0, y1), n, m);
  }
  // 前か後ろの平らな面（x = x、外向き sx = ±1）に貼る板
  endRect(x, sx, y0, y1, z0, z1, m) {
    const X = x + sx * E, n = [sx, 0, 0];
    this.tri([X, y0, z0], [X, y1, z0], [X, y1, z1], n, m); this.tri([X, y0, z0], [X, y1, z1], [X, y0, z1], n, m);
  }
  // 断面（凸の多角形 [y, z]）を x0〜x1 へ押し出す。両端はふたをする
  section(sec, x0, x1, m, capMat) {
    const n = sec.length, c = [(x0 + x1) / 2, 0, sec.reduce((s, p) => s + p[1], 0) / n];
    for (let i = 0; i < n; i++) {
      const [ya, za] = sec[i], [yb, zb] = sec[(i + 1) % n];
      this.quad([x0, ya, za], [x1, ya, za], [x1, yb, zb], [x0, yb, zb], m, c);
    }
    for (const [x, s] of [[x0, -1], [x1, 1]]) {
      for (let i = 1; i + 1 < n; i++) this.tri([x, sec[0][0], sec[0][1]], [x, sec[i][0], sec[i][1]], [x, sec[i + 1][0], sec[i + 1][1]], [s, 0, 0], capMat);
    }
  }
  // 車輪（軸は y。y0〜y1）と、外側の面のホイール
  wheel(x, z, r, y0, y1, k = 12) {
    for (let i = 0; i < k; i++) {
      const a0 = i / k * 2 * Math.PI, a1 = (i + 1) / k * 2 * Math.PI;
      const p = a => [x + r * Math.cos(a), z + r * Math.sin(a)];
      const [xa, za] = p(a0), [xb, zb] = p(a1), nm = [(Math.cos(a0) + Math.cos(a1)) / 2, 0, (Math.sin(a0) + Math.sin(a1)) / 2];
      this.tri([xa, y0, za], [xb, y0, zb], [xb, y1, zb], nm, MAT.DARK); this.tri([xa, y0, za], [xb, y1, zb], [xa, y1, za], nm, MAT.DARK);
      const out = y1 > y0 ? 1 : -1, yo = y1, yh = y1 + out * 0.008, rh = r * 0.58;
      this.tri([x, yo, z], [xa, yo, za], [xb, yo, zb], [0, out, 0], MAT.DARK);
      this.tri([x, yh, z], [x + rh * Math.cos(a0), yh, z + rh * Math.sin(a0)], [x + rh * Math.cos(a1), yh, z + rh * Math.sin(a1)], [0, out, 0], MAT.HUB);
    }
  }
  // 2 点を結ぶ細い棒（y は y0〜y1、x-z 面での太さ t）
  beam(a, b, y0, y1, t, m) {
    const dx = b[0] - a[0], dz = b[1] - a[1], l = Math.hypot(dx, dz) || 1, nx = -dz / l * t / 2, nz = dx / l * t / 2;
    const P = [[a[0] + nx, a[1] + nz], [b[0] + nx, b[1] + nz], [b[0] - nx, b[1] - nz], [a[0] - nx, a[1] - nz]];
    this.side(P, () => (y1 - y0) / 2, () => m, m);
    if (y0 + y1) { const o = (y0 + y1) / 2, start = this.v.length - P.length * 6 * 7 - 2 * 2 * 3 * 7; for (let i = start; i < this.v.length; i += 7) this.v[i + 1] += o; }
  }
  done(len, wid, hgt) { return { verts: new Float32Array(this.v), count: this.v.length / 7, len, wid, hgt }; }
}

// ---------------------------------------------------------------- 車
// 乗用車の形: 下の車体（横から見た形）と、窓の箱（上ほど細い）。L 長さ、W 幅、H 高さ、belt 窓の下の高さ、
// cab [後ろ下, 前下, 後ろ上, 前上] の x、r 車輪の半径、wb 前輪と後輪の x、nose 前の上の角の形
function car({ L, W, H, belt, cab, r, wb, hood, tail }) {
  const m = new Mesh(), hw0 = W / 2, x1 = L / 2, x0 = -L / 2, zb = 0.24;
  const low = [[x0, zb], [x1, zb], [x1 + 0.02, belt - 0.32], [x1 - 0.12, belt - 0.12], [x1 - hood, belt], [x0 + tail, belt + 0.02], [x0 - 0.02, belt - 0.2]];
  const lowHw = () => hw0;
  m.side(low, lowHw, i => i === 0 ? MAT.DARK : MAT.PAINT, MAT.PAINT);
  const ct = H, cb = belt;
  const hwC = z => hw0 - 0.07 - (z - cb) / (ct - cb) * 0.2;
  const prof = [[cab[0], cb], [cab[1], cb], [cab[3], ct], [cab[2], ct]];
  m.side(prof, hwC, i => i === 2 ? MAT.PAINT : MAT.GLASS, MAT.GLASS);
  // 柱（真ん中）と、窓の下の黒い縁
  const bx = (cab[0] + cab[1]) / 2 - 0.15;
  m.sideRect(bx - 0.06, bx + 0.06, cb + 0.02, ct - 0.04, hwC, MAT.PAINT);
  // 灯火とグリル、バンパー
  const zl = belt - 0.24;
  m.endRect(x1 + 0.02, 1, hw0 - 0.32, hw0 - 0.08, zl - 0.06, zl + 0.06, MAT.HEAD);
  m.endRect(x1 + 0.02, 1, -hw0 + 0.08, -hw0 + 0.32, zl - 0.06, zl + 0.06, MAT.HEAD);
  m.endRect(x1 + 0.02, 1, -0.4, 0.4, zb + 0.12, zl - 0.02, MAT.DARK);
  m.endRect(x0 - 0.02, -1, hw0 - 0.3, hw0 - 0.06, belt - 0.2, belt - 0.08, MAT.TAIL);
  m.endRect(x0 - 0.02, -1, -hw0 + 0.06, -hw0 + 0.3, belt - 0.2, belt - 0.08, MAT.TAIL);
  m.endRect(x0 - 0.02, -1, -0.3, 0.3, zb + 0.14, zb + 0.3, MAT.WHITE);    // ナンバー
  for (const x of wb) for (const s of [1, -1]) m.wheel(x, r, r, s * (hw0 - 0.22), s * (hw0 + 0.012));
  return m.done(L, W, H);
}
// 軽トラック: 前の運転席と、後ろの荷台
function keiTruck() {
  const m = new Mesh(), L = 3.39, W = 1.47, hw = W / 2, x1 = L / 2, x0 = -L / 2;
  m.side([[x1 - 1.3, 0.3], [x1, 0.3], [x1, 0.95], [x1 - 0.12, 1.75], [x1 - 1.3, 1.78]], () => hw, i => i === 2 ? MAT.GLASS : MAT.PAINT, MAT.PAINT);
  m.sideRect(x1 - 1.0, x1 - 0.2, 1.05, 1.68, z => hw, MAT.GLASS);
  m.box(x0, x1 - 1.3, -hw, hw, 0.55, 0.62, MAT.PAINT);                  // 荷台の床
  m.box(x0, x1 - 1.3, hw - 0.04, hw, 0.62, 0.9, MAT.PAINT);              // あおり
  m.box(x0, x1 - 1.3, -hw, -hw + 0.04, 0.62, 0.9, MAT.PAINT);
  m.box(x0, x0 + 0.04, -hw, hw, 0.62, 0.9, MAT.PAINT);
  m.box(x0 + 0.1, x1 - 1.3, -hw + 0.1, hw - 0.1, 0.3, 0.55, MAT.DARK);
  m.endRect(x1, 1, hw - 0.3, hw - 0.06, 0.62, 0.76, MAT.HEAD); m.endRect(x1, 1, -hw + 0.06, -hw + 0.3, 0.62, 0.76, MAT.HEAD);
  m.endRect(x0 - 0.01, -1, hw - 0.2, hw - 0.04, 0.45, 0.55, MAT.TAIL); m.endRect(x0 - 0.01, -1, -hw + 0.04, -hw + 0.2, 0.45, 0.55, MAT.TAIL);
  for (const x of [1.0, -0.9]) for (const s of [1, -1]) m.wheel(x, 0.28, 0.28, s * (hw - 0.2), s * (hw + 0.012));
  return m.done(L, W, 1.78);
}
// 路線バス（左側にドア 2 つ）
function bus() {
  const m = new Mesh(), L = 10.5, W = 2.49, hw = W / 2, x1 = L / 2, x0 = -L / 2;
  m.side([[x0, 0.35], [x1, 0.35], [x1, 2.95], [x1 - 0.15, 3.08], [x0 + 0.1, 3.08], [x0, 2.98]], () => hw, i => i === 0 ? MAT.DARK : MAT.PAINT, MAT.PAINT);
  m.endRect(x1, 1, -hw + 0.1, hw - 0.1, 1.0, 2.55, MAT.GLASS);
  m.endRect(x1, 1, -hw + 0.2, hw - 0.2, 2.62, 2.9, MAT.SIGN);
  m.endRect(x0, -1, -hw + 0.3, hw - 0.3, 1.7, 2.5, MAT.GLASS);
  for (let x = x0 + 0.6; x < x1 - 1.6; x += 1.25) m.sideRect(x, x + 1.08, 1.3, 2.4, () => hw, MAT.WIN);
  m.sideRect(x0 + 0.3, x1 - 0.3, 0.75, 0.95, () => hw, MAT.ACCENT);
  for (const xd of [x1 - 1.55, -0.6]) m.sideRect(xd, xd + 1.0, 0.4, 2.5, () => hw, MAT.GLASS, 1);
  m.endRect(x1, 1, hw - 0.45, hw - 0.12, 0.6, 0.8, MAT.HEAD); m.endRect(x1, 1, -hw + 0.12, -hw + 0.45, 0.6, 0.8, MAT.HEAD);
  m.endRect(x0, -1, hw - 0.35, hw - 0.1, 0.7, 1.1, MAT.TAIL); m.endRect(x0, -1, -hw + 0.1, -hw + 0.35, 0.7, 1.1, MAT.TAIL);
  for (const x of [3.0, -2.4]) for (const s of [1, -1]) m.wheel(x, 0.48, 0.48, s * (hw - 0.3), s * (hw + 0.012));
  return m.done(L, W, 3.08);
}
// 箱型のトラック
function truck() {
  const m = new Mesh(), L = 8.0, W = 2.3, hw = W / 2, x1 = L / 2, x0 = -L / 2;
  m.side([[x1 - 1.8, 0.45], [x1, 0.45], [x1, 1.5], [x1 - 0.15, 2.55], [x1 - 1.8, 2.6]], () => hw, i => i === 2 ? MAT.GLASS : MAT.PAINT, MAT.PAINT);
  m.sideRect(x1 - 1.3, x1 - 0.3, 1.55, 2.4, () => hw, MAT.GLASS);
  m.box(x0, x1 - 1.9, -hw, hw, 0.95, 3.0, MAT.WHITE);
  m.sideRect(x0 + 0.2, x1 - 2.1, 1.1, 1.3, () => hw, MAT.ACCENT);
  m.box(x0 + 0.3, x1 - 0.2, -0.5, 0.5, 0.45, 0.95, MAT.DARK);
  m.endRect(x1, 1, hw - 0.4, hw - 0.1, 0.6, 0.8, MAT.HEAD); m.endRect(x1, 1, -hw + 0.1, -hw + 0.4, 0.6, 0.8, MAT.HEAD);
  m.endRect(x0, -1, hw - 0.3, hw - 0.08, 0.95, 1.15, MAT.TAIL); m.endRect(x0, -1, -hw + 0.08, -hw + 0.3, 0.95, 1.15, MAT.TAIL);
  for (const x of [2.8, -1.8, -2.9]) for (const s of [1, -1]) m.wheel(x, 0.5, 0.5, s * (hw - 0.3), s * (hw + 0.012));
  return m.done(L, W, 3.0);
}

// ---------------------------------------------------------------- 電車
// 1 本腕のパンタグラフ（屋根の高さ z0、真ん中 x）
function pantograph(m, x, z0, up = 0.7) {
  m.box(x - 0.6, x + 0.6, -0.5, 0.5, z0, z0 + 0.12, MAT.GREY);
  const a = [x + 0.5, z0 + 0.15], b = [x - 0.55, z0 + 0.15 + up * 0.55], c = [x + 0.35, z0 + 0.15 + up];
  m.beam(a, b, -0.35, 0.35, 0.06, MAT.DARK);
  m.beam(b, c, -0.05, 0.05, 0.05, MAT.DARK);
  m.box(c[0] - 0.12, c[0] + 0.12, -0.85, 0.85, c[1], c[1] + 0.05, MAT.GREY);
}
// アイトラムの運転台（xs〜x1）。前へ行くほど細く（上から見て角が丸い）、屋根の角は丸く、前の窓は少し後ろへ傾いて横まで
// 回り込む。断面（角の丸い四角）を x の向きに並べてつなぎ、前の面は格子に分けて、場所ごとに材質を決める。
// 前面（写真をもとに）: 横から前まで一続きの大きな黒い窓（上の方に行き先の表示）。その下も黒く（真ん中は少し下まで）、
// 左右の下の角に、台形の銀の枠と、丸い前照灯と尾灯。その下は赤
function aitramNose(m, xs, x1, zb, zt) {
  const S = [0, 0.25, 0.5, 0.7, 0.84, 0.93, 0.98, 1];
  const hwS = s => 1.2 - 0.38 * s ** 3;                   // 上から見た半分の幅
  const topS = s => zt - 0.14 * s ** 2;                    // 屋根の高さ
  const rS = s => 0.22 + 0.28 * s ** 2;                    // 屋根の角の丸み
  const ZG = 1.25;                                         // 前の窓の下の高さ
  const lean = (z, s) => s * 0.3 * Math.max(0, (z - ZG) / (zt - ZG)) ** 1.6;   // 前の窓の傾き
  const ZS = [zb, 0.5, 0.84, 0.92, ZG, 1.9, 2.55];   // 側面の点の高さ（材質の境に合わせる）
  // 断面 s の周りの点 [y, z]（左下から左の側面を上り、屋根の丸みを回って右へ下りる）
  const ring = s => {
    const w = hwS(s), t = topS(s), r = rS(s), out = [];
    for (const z of ZS) if (z < t - r) out.push([w, z]);
    for (let k = 0; k <= 4; k++) { const a = k / 4 * Math.PI / 2; out.push([w - r + r * Math.cos(a), t - r + r * Math.sin(a)]); }
    const n = out.length;
    for (let k = n - 1; k >= 0; k--) out.push([-out[k][0], out[k][1]]);
    return out;
  };
  const P = (s, [y, z]) => [xs + s * (x1 - xs) - lean(z, s), y, z];
  const inside = [xs, 0, (zb + zt) / 2];
  const glassZ = z => z > ZG && z < 2.95;
  for (let i = 0; i + 1 < S.length; i++) {
    const A = ring(S[i]), B = ring(S[i + 1]), sm = (S[i] + S[i + 1]) / 2;
    for (let k = 0; k + 1 < A.length; k++) {
      const zm = (A[k][1] + A[k + 1][1]) / 2;
      let mat = MAT.PAINT;
      if (glassZ(zm) && sm > 0.15 && (zm < 2.55 || sm > 0.8)) mat = MAT.GLASS;   // 運転台の横の窓から前の窓まで、柱も黒く一続き
      m.quad(P(S[i], A[k]), P(S[i + 1], B[k]), P(S[i + 1], B[k + 1]), P(S[i], A[k + 1]), mat, inside);
    }
    const n = A.length;                                                             // 底
    m.quad(P(S[i], A[n - 1]), P(S[i + 1], B[n - 1]), P(S[i + 1], B[0]), P(S[i], A[0]), MAT.DARK, inside);
  }
  // 前の面: 高さの帯ごとに、横を格子に分ける
  const F = ring(1), half = F.slice(0, F.length / 2), w1 = hwS(1);
  const YS = [0, 0.32, 0.5, w1 - 0.06];
  const front = (y, z) => {
    const ay = Math.abs(y);
    if (glassZ(z)) return z > 2.55 && z < 2.8 && ay < 0.5 ? MAT.SIGN : MAT.GLASS;
    if (z > 0.92 && z < ZG) return MAT.DARK;                  // 窓の下も黒（左右の端には灯火の枠を下で足す）
    if (z > 0.84 && z < ZG && ay < 0.32) return MAT.DARK;     // 真ん中は、灯火の枠より少し下まで黒
    return MAT.PAINT;
  };
  for (let k = 0; k + 1 < half.length; k++) {
    const [wa, za] = half[k], [wb, zb2] = half[k + 1], zm = (za + zb2) / 2;
    const ys = [...YS.filter(y => y < Math.min(wa, wb)), Math.min(wa, wb)];
    for (const sg of [1, -1]) {
      for (let j = 0; j + 1 < ys.length; j++) {
        const y0 = sg * ys[j], y1 = sg * ys[j + 1];
        const ja = j + 2 === ys.length ? sg * wa : y1, jb = j + 2 === ys.length ? sg * wb : y1;
        m.quad(P(1, [y0, za]), P(1, [ja, za]), P(1, [jb, zb2]), P(1, [y0, zb2]), front((y0 + y1) / 2, zm), inside);
      }
    }
  }
  // 灯火（左右の下の角）: 内側の辺が下へ行くほど真ん中に寄る、台形の銀の枠に、丸い灯火が 2 つ（外の上が前照灯、
  // 内の下が尾灯）。黒い面の少し前に置く
  const fan = (pts, x, mat) => {
    const c = pts.reduce((a, p) => [a[0] + p[0] / pts.length, a[1] + p[1] / pts.length], [0, 0]);
    for (let k = 0; k < pts.length; k++) {
      const p = pts[k], q = pts[(k + 1) % pts.length];
      m.tri([x, c[0], c[1]], [x, p[0], p[1]], [x, q[0], q[1]], [1, 0, 0], mat);
    }
  };
  const circle = (y, z, r, n = 14) => Array.from({ length: n }, (_, k) => [y + r * Math.cos(k / n * 2 * Math.PI), z + r * Math.sin(k / n * 2 * Math.PI)]);
  for (const sg of [1, -1]) {
    fan([[sg * (w1 - 0.05), 1.22], [sg * 0.43, 1.22], [sg * 0.33, 0.93], [sg * (w1 - 0.05), 0.95]], x1 + 0.006, MAT.GREY);
    fan(circle(sg * (w1 - 0.19), 1.11, 0.07), x1 + 0.012, MAT.HEAD);
    fan(circle(sg * 0.5, 1.02, 0.05), x1 + 0.012, MAT.TAIL);
  }
}
// アイトラム（MLRV1000 形）の 1 車体。前（+x）に運転台（長さ NOSE）。長さ 9.2 m、幅 2.4 m。panto: パンタグラフを載せるか
const AITRAM_NOSE = 1.6;
function aitramCar(panto) {
  const m = new Mesh(), L = 9.2, hw0 = 1.2, x1 = L / 2, x0 = -L / 2, zb = 0.28, zt = 3.25, xs = x1 - AITRAM_NOSE;
  const hw = z => hw0 - Math.max(0, z - 2.95) * 0.5;
  const prof = [[x0, zb], [xs, zb], [xs, zt], [x0, zt]];
  m.side(prof, hw, i => i === 0 ? MAT.DARK : MAT.PAINT, MAT.PAINT);
  aitramNose(m, xs, x1, zb, zt);
  m.sideRect(x0 + 0.1, xs, zb + 0.02, 0.95, hw, MAT.ACCENT);              // 裾の色
  // 窓とドア（片側に両開きのドア 1 つ。ドアは窓の高さより下まで）
  const doorX = x0 + 2.2;
  for (const s of [1, -1]) {
    m.sideRect(doorX - 0.65, doorX + 0.65, 0.32, 2.5, hw, MAT.GLASS, s);
    m.sideRect(doorX - 0.02, doorX + 0.02, 0.32, 2.5, hw, MAT.DARK, s);
  }
  for (const [a, b] of [[x0 + 0.25, doorX - 0.8], [doorX + 0.8, xs - 0.15]]) m.sideRect(a, b, 1.05, 2.45, hw, MAT.WIN);
  m.box(x0 + 1.0, x0 + 3.5, -0.75, 0.75, zt, zt + 0.32, MAT.GREY);         // 屋根の機器
  if (panto) pantograph(m, x1 - 2.6, zt);
  else m.box(x1 - 3.5, x1 - 1.2, -0.7, 0.7, zt, zt + 0.35, MAT.GREY);
  m.box(x0 - 0.15, x0 + 0.01, -0.85, 0.85, 0.5, 2.6, MAT.GREY);            // つなぎ目のほろ
  m.box(x0 + 0.6, x0 + 2.0, -0.9, 0.9, 0.12, zb, MAT.DARK);                // 台車
  m.box(x1 - 2.6, x1 - 1.2, -0.9, 0.9, 0.12, zb, MAT.DARK);
  return m.done(L, 2.4, zt);
}
// キハ 40 形。長さ 21.3 m、幅 2.9 m。両端に運転台
function kiha40() {
  const m = new Mesh(), L = 21.3, hw = 1.45, x1 = L / 2, x0 = -L / 2, zf = 1.15;
  const sec = [[-hw, zf], [hw, zf], [hw, 3.3], [1.2, 3.58], [0.55, 3.7], [-0.55, 3.7], [-1.2, 3.58], [-hw, 3.3]];
  m.section(sec, x0, x1, MAT.PAINT, MAT.PAINT);
  const sh = () => hw;
  m.sideRect(x0, x1, zf, zf + 0.5, sh, MAT.ACCENT);                       // 裾（塗り分けのあるとき）
  // 側面: 両端近くに片開きのドア、その間に 2 段の窓
  for (const sx of [1, -1]) {
    const xd = sx * (x1 - 1.9);
    m.sideRect(xd - 0.5, xd + 0.5, zf + 0.05, 3.0, sh, MAT.DARK);
    m.sideRect(xd - 0.4, xd + 0.4, 2.0, 2.85, sh, MAT.WIN);
    m.sideRect(sx * (x1 - 0.9) - 0.3, sx * (x1 - 0.9) + 0.3, 2.0, 2.8, sh, MAT.GLASS);   // 運転台の窓
  }
  for (let i = 0; i < 11; i++) {
    const x = x0 + 3.2 + i * 1.36;
    m.sideRect(x, x + 1.15, 1.95, 2.85, sh, MAT.WIN);
    m.sideRect(x, x + 1.15, 2.38, 2.42, sh, MAT.PAINT);                   // 上下の窓の境
  }
  // 前面（両端）: 窓 2 つと貫通扉、上に前照灯 2 つ、下の左右に尾灯
  for (const [x, s] of [[x1, 1], [x0, -1]]) {
    m.endRect(x, s, 0.55, 1.3, 2.05, 2.85, MAT.GLASS); m.endRect(x, s, -1.3, -0.55, 2.05, 2.85, MAT.GLASS);
    m.endRect(x, s, -0.38, 0.38, zf + 0.1, 2.95, MAT.DARK);
    m.endRect(x + s * 0.005, s, -0.3, 0.3, 2.1, 2.85, MAT.GLASS);
    m.endRect(x, s, 0.2, 0.42, 3.15, 3.38, MAT.HEAD); m.endRect(x, s, -0.42, -0.2, 3.15, 3.38, MAT.HEAD);
    m.endRect(x, s, 0.95, 1.2, 1.5, 1.7, MAT.TAIL); m.endRect(x, s, -1.2, -0.95, 1.5, 1.7, MAT.TAIL);
    m.box(x - 0.05 + s * 0.05, x + s * 0.3, -0.3, 0.3, 0.9, 1.1, MAT.DARK);   // 連結器
  }
  // 屋根の冷房と排気筒、床下の機器と台車
  for (const x of [-4.2, 4.2]) m.box(x - 0.9, x + 0.9, -0.75, 0.75, 3.65, 3.98, MAT.GREY);
  m.box(-0.3, 0.3, 0.6, 0.85, 3.6, 4.05, MAT.DARK);
  m.box(x0 + 4.5, x1 - 4.5, -1.1, 1.1, 0.55, zf, MAT.DARK);
  for (const xc of [x1 - 3.5, x0 + 3.5]) {
    m.box(xc - 1.3, xc + 1.3, -1.05, 1.05, 0.25, 0.85, MAT.DARK);
    for (const xw of [xc - 1.05, xc + 1.05]) for (const s of [1, -1]) m.wheel(xw, 0.43, 0.43, s * 0.7, s * 0.82, 10);
  }
  return m.done(L, 2.9, 3.98);
}
// 521 系の 1 両（前 +x に運転台）。panto: パンタグラフを載せるか
function e521(panto) {
  const m = new Mesh(), L = 20.0, hw = 1.475, x1 = L / 2, x0 = -L / 2, zf = 1.1;
  const hwz = z => hw - Math.max(0, z - 3.25) * 0.9;
  const prof = [[x0, zf], [x1 - 0.1, zf], [x1, 1.6], [x1, 2.2], [x1 - 0.35, 3.45], [x1 - 0.6, 3.62], [x0, 3.62]];
  m.side(prof, hwz, () => MAT.PAINT, MAT.PAINT);
  m.edgeRect(prof, 3, 0.05, 0.8, -1.25, 1.25, MAT.GLASS);
  m.edgeRect(prof, 3, 0.82, 0.97, -0.8, 0.8, MAT.SIGN);
  m.edgeRect(prof, 2, 0.15, 0.85, 0.85, 1.25, MAT.HEAD); m.edgeRect(prof, 2, 0.15, 0.85, -1.25, -0.85, MAT.HEAD);
  m.edgeRect(prof, 2, 0.15, 0.85, 0.6, 0.8, MAT.TAIL); m.edgeRect(prof, 2, 0.15, 0.85, -0.8, -0.6, MAT.TAIL);
  m.edgeRect(prof, 1, 0, 1, -1.4, 1.4, MAT.ACCENT);
  m.sideRect(x0, x1 - 0.1, 2.95, 3.1, hwz, MAT.ACCENT);                   // 窓の上の帯
  m.sideRect(x0, x1 - 0.1, 1.55, 1.7, hwz, MAT.ACCENT);                   // 窓の下の帯
  const doors = [x0 + 3.0, 0, x1 - 3.6];
  for (const xd of doors) { m.sideRect(xd - 0.65, xd + 0.65, zf + 0.05, 3.0, hwz, MAT.GREY); m.sideRect(xd - 0.5, xd + 0.5, 1.95, 2.8, hwz, MAT.WIN); }
  for (const [a, b] of [[x0 + 0.3, doors[0] - 0.9], [doors[0] + 0.9, doors[1] - 0.9], [doors[1] + 0.9, doors[2] - 0.9], [doors[2] + 0.9, x1 - 1.4]]) {
    if (b - a > 0.5) m.sideRect(a, b, 1.85, 2.85, hwz, MAT.WIN);
  }
  m.endRect(x0, -1, -0.45, 0.45, zf + 0.1, 3.0, MAT.DARK);                // 後ろの貫通路
  if (panto) pantograph(m, x0 + 5.5, 3.62, 0.8);
  m.box(x1 - 7, x1 - 4.5, -0.8, 0.8, 3.6, 3.9, MAT.GREY);
  m.box(x0 + 4.5, x1 - 4.5, -1.1, 1.1, 0.5, zf, MAT.DARK);
  for (const xc of [x1 - 3.5, x0 + 3.5]) {
    m.box(xc - 1.3, xc + 1.3, -1.05, 1.05, 0.25, 0.85, MAT.DARK);
    for (const xw of [xc - 1.05, xc + 1.05]) for (const s of [1, -1]) m.wheel(xw, 0.43, 0.43, s * 0.7, s * 0.82, 10);
  }
  return m.done(L, 2.95, 3.9);
}

// E7 系の 1 両。lead: 前（+x）に長い鼻のある先頭車（長さ 26.05 m）、でなければ中間車（25 m）。幅 3.38 m、高さ 3.7 m。
// 断面は角の丸い四角で、鼻はそれを前へ行くほど低く細くしたもの。写真から切り出すときは、隣の車両に隠れて写っていない
// 側面の下（窓の下の帯から下）にこれを使う
function e7(lead) {
  const m = new Mesh(), L = lead ? 26.05 : 25, x1 = L / 2, x0 = -L / 2, NOSE = 9.1, xs = lead ? x1 - NOSE : x1;
  const ZB = 0.6, ZT = 3.7, HW = 1.69;
  // 断面 s（0 から鼻の先 1 へ）: 下と上の高さ、半分の幅、上の角の丸み（上の高さは、写真の E7 系の鼻の上の線に合わせた。
  // 先の高さ 1.15 m）
  // 鼻の先（s > 0.9）は、上から見て丸くなるよう、幅を円の形でしぼり、下も少し持ち上げる
  const sec = s => {
    const f = s > 0.9 ? Math.sqrt(Math.max(0, 1 - ((s - 0.9) / 0.1) ** 2)) : 1, zb = ZB + 0.35 * s ** 2, zt = ZT - (ZT - 1.15) * s ** 1.6;
    return [zb + (zt - zb) * 0.35 * (1 - f), zt, HW * (1 - 0.75 * s ** 2.2) * Math.max(f, 0.03), 0.55 + 0.6 * s];
  };
  // 上の角の丸みの半径。鼻（s > 0.5）では 0.45 m までにする（丸みが大きいと、鼻の上の青が横の低い所まで回り込むので）
  const TOP = [1, 0.96, 0.9, 0.8, 0.6, 0.4, 0.2];     // 上の面の点の、半分の幅に対する割合（0.8〜0.9 が鼻の銅色の線）
  const topR = s => { const [zb, zt, hw, r0] = sec(s); return Math.min(r0, hw * 0.95, (zt - zb) * 0.6, 0.45 + Math.max(0, 0.6 - s) * 5); };
  const ring = s => {
    const [zb, zt, hw, r0] = sec(s), r = topR(s), rb = Math.min(0.15, hw * 0.3), out = [];
    for (let k = 0; k <= 2; k++) { const a = -Math.PI / 2 + k / 2 * Math.PI / 2; out.push([hw - rb + rb * Math.cos(a), zb + rb + rb * Math.sin(a)]); }
    for (const z of [0.95, 1.75, 1.9, 2.2, 2.45]) out.push([hw, Math.min(Math.max(z, zb + rb), zt - r)]);   // 点の数はどの断面も同じに
    // 上: 幅のきまった割合（TOP）の点で、肩の丸い形（超楕円）。どの断面も同じ割合の所に点があるので、割合で分けた色の
    // 境目が長さの向きになめらかに通る
    for (const f of TOP) out.push([hw * f, zt - r + r * (1 - f ** 4) ** 0.25]);
    const n = out.length;
    for (let k = n - 1; k >= 0; k--) out.push([-out[k][0], out[k][1]]);
    return out;
  };
  // 材質: 下の端のスカート、白い車体、窓。鼻（0.6 < s < 0.97）は実物（上から見た写真）のように、上の面の真ん中（半分の幅の
  // 8 割まで）が青、そのふちに銅色の線（9 割まで）、外の肩と横は白。鼻の先のふちも白（ayc: 面の真ん中の、真ん中の線からの
  // 横のずれ）
  const mat = (z, s, ay, hw, ayc) => {
    if (s > 0.76 && s < 0.9 && z > 1.12 && z < 1.4 && ay > hw * 0.45) return s < 0.84 ? MAT.HEAD : MAT.TAIL;
    if (s > 0.15 && s < 0.6 && ay < hw * 0.75 && z > sec(s)[1] - 0.75) return MAT.GLASS;          // 運転台の窓
    if (s > 0.6 && s < 0.97 && z > sec(s)[1] - topR(s) + 1e-3 && ayc < hw * 0.9) return ayc < hw * 0.8 ? MAT.ACCENT : MAT.COPPER;
    return z < 0.95 ? MAT.DARK : MAT.PAINT;     // 窓の下も帯は付けず車体の色（下の端のスカートは暗く）
  };
  const S = lead ? [0, 0.12, 0.25, 0.38, 0.5, 0.62, 0.72, 0.8, 0.86, 0.9, 0.93, 0.955, 0.975, 0.99, 1] : [0];
  const X = s => xs + s * NOSE;
  const inside = [xs - 2, 0, 2];
  // 鼻より後ろも 1 m ほどごとに区切る（写真に合わせて形を伸び縮みさせるとき、長さの向きに形を変えられるよう）
  const nb = Math.max(1, Math.round(xs - x0)), body = Array.from({ length: nb }, (_, i) => [x0 + (xs - x0) * i / nb, 0]);
  const stations = [...body, ...S.map(s => [X(s), s])];
  for (let i = 0; i + 1 < stations.length; i++) {
    const [xa, sa] = stations[i], [xb, sb] = stations[i + 1], A = ring(sa), B = ring(sb), hwm = sec((sa + sb) / 2)[2];
    for (let k = 0; k + 1 < A.length; k++) {
      const zm = (A[k][1] + A[k + 1][1] + B[k][1] + B[k + 1][1]) / 4, ay = (Math.abs(A[k][0]) + Math.abs(B[k][0])) / 2;
      const ayc = Math.abs(A[k][0] + A[k + 1][0] + B[k][0] + B[k + 1][0]) / 4;
      const mt = mat(zm, (sa + sb) / 2, ay, hwm, ayc), c = [inside[0], 0, (zm + 2) / 2];
      // 灯火の所は、昼は灰色のレンズに見えるよう車体を灰色にする
      m.quad([xa, ...A[k]], [xb, ...B[k]], [xb, ...B[k + 1]], [xa, ...A[k + 1]], mt === MAT.HEAD || mt === MAT.TAIL ? (mt === MAT.HEAD ? MAT.GREY : MAT.PAINT) : mt, c);
      if (mt === MAT.HEAD || mt === MAT.TAIL) {    // 灯火は車体の少し外に重ねる（昼は灯火を描かないので、車体に穴があかないよう）
        const o = ([y, z]) => [y * 1.015, z];
        m.quad([xa, ...o(A[k])], [xb, ...o(B[k])], [xb, ...o(B[k + 1])], [xa, ...o(A[k + 1])], mt, c);
      }
    }
    const n = A.length;
    m.quad([xa, ...A[n - 1]], [xb, ...B[n - 1]], [xb, ...B[0]], [xa, ...A[0]], MAT.DARK, [xa, 0, 2]);   // 底
  }
  // 端のふた（つなぎ目の側は暗い色。鼻の先は小さい）
  for (const [x, s, sg] of lead ? [[x0, 0, -1], [x1, 1, 1]] : [[x0, 0, -1], [x1, 0, 1]]) {
    const R = ring(s), c = [x, 0, (sec(s)[0] + sec(s)[1]) / 2];
    for (let k = 0; k < R.length; k++) m.tri(c, [x, ...R[k]], [x, ...R[(k + 1) % R.length]], [sg, 0, 0], s ? MAT.PAINT : MAT.DARK);   // 下の辺まで閉じる
  }
  // 側面の小さな窓（写真がないときに見える）
  for (let x = x0 + 1.5; x < (lead ? xs - 1.5 : x1 - 1.5); x += 1.04) m.sideRect(x, x + 0.6, 2.2, 2.45, () => HW, MAT.WIN);
  // 台車と車輪
  for (const xc of [(lead ? -0.5 : 0) - 8.75, (lead ? -0.5 : 0) + 8.75]) {
    m.box(xc - 1.4, xc + 1.4, -1.1, 1.1, 0.25, 0.75, MAT.DARK);
    for (const xw of [xc - 1.25, xc + 1.25]) for (const s of [1, -1]) m.wheel(xw, 0.43, 0.43, s * 0.72, s * 0.84, 10);
  }
  return m.done(L, 2 * HW, ZT);
}

const meshes = {
  sedan: car({ L: 4.6, W: 1.78, H: 1.44, belt: 0.86, cab: [-1.55, 0.85, -0.95, 0.05], r: 0.32, wb: [1.38, -1.32], hood: 1.1, tail: 0.6 }),
  kei: car({ L: 3.39, W: 1.47, H: 1.68, belt: 0.85, cab: [-1.66, 1.15, -1.6, 0.5], r: 0.28, wb: [1.17, -1.15], hood: 0.55, tail: 0.02 }),
  minivan: car({ L: 4.7, W: 1.8, H: 1.85, belt: 0.95, cab: [-2.32, 1.5, -2.22, 0.6], r: 0.33, wb: [1.45, -1.4], hood: 0.85, tail: 0.02 }),
  compact: car({ L: 3.95, W: 1.7, H: 1.52, belt: 0.88, cab: [-1.88, 0.85, -1.75, -0.05], r: 0.3, wb: [1.25, -1.2], hood: 1.0, tail: 0.05 }),
  keiTruck: keiTruck(), bus: bus(), truck: truck(),
  aitramA: aitramCar(true), aitramB: aitramCar(false), kiha40: kiha40(), e521a: e521(true), e521b: e521(false),
  e7a: e7(true), e7m: e7(false),
};
return { MAT, meshes };
}
