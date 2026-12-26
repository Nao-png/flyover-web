// 走る車と電車の、細かい形（gpu-traffic.js が描く）。参考写真（Wikimedia Commons）を見て作った。電車は公開されている寸法に合わせ、車・バス・トラックはおおよその寸法。
// なめらかな車体の面と、それに貼る絵（窓・扉・灯火・塗り分け）を、どちらもここで作る。写真そのものは使っていない。
// 長さの単位は m。x が前、y が左、z が上で、原点は車体の真ん中の真下（地面かレールの上）。
// - 形: 車体の断面を前後に並べてつなぐ（Body.loft）。法線は、面の折れ目が 40 度より浅い所だけなめらかにする
// - 絵: 横・上・前・後ろから見た図を、1 枚の大きな絵（ATLAS x ATLAS_H 画素）に並べて描く。1 枚目が色、2 枚目が性質
//   （赤 = ガラス、緑 = 夜に灯る窓、青 = 車ごとの色を掛ける所）
// 寸法（長さ・幅・高さ）: 万葉線 MLRV1000 形 18.4 m（車体 8.74 m が 2 つ）・2.4 m、キハ 40 系 21.3・2.9 m、
// 521 系 20.1・2.95 m、E7 系 先頭車 26・中間車 25・3.38・3.65 m（日本語版 Wikipedia の諸元表）
'use strict';
function makeVehicleModels(MAT, LAMP_ONLY) {
const ATLAS = 4096, ATLAS_H = 2048, PAD = 8;
const mk = () => { const c = new OffscreenCanvas(ATLAS, ATLAS_H); return [c, c.getContext('2d')]; };
const [colorCv, CC] = mk(), [maskCv, MC] = mk();
CC.fillStyle = '#222'; CC.fillRect(0, 0, ATLAS, ATLAS_H);
MC.fillStyle = '#000'; MC.fillRect(0, 0, ATLAS, ATLAS_H);
// 図の置き場所: 高さの近い図を、同じ段に左から詰める
const shelves = [];
let used = 0;
function alloc(w, h) {
  let best = null;
  for (const f of shelves) if (f.x + w <= ATLAS && h <= f.h && (!best || f.h < best.h)) best = f;
  if (!best || best.h > h * 1.35 + 8) {
    if (used + h <= ATLAS_H) { best = { x: 0, y: used, h }; used += h; shelves.push(best); } else if (!best) throw new Error('車の絵が入りきらない');
  }
  const p = [best.x, best.y];
  best.x += w;
  return p;
}
// 同じ絵を使う形（パンタグラフのあるなしなど）を作る間は、前に描いた図をそのまま返す
const drawn = new Map();
let replay = null, record = null;
function shared(key, f) {
  if (drawn.has(key)) replay = [...drawn.get(key)]; else drawn.set(key, record = []);
  const m = f();
  replay = record = null;
  return m;
}
// 塗り方: c 色、t 車ごとの色を掛ける、g ガラス、w 夜に灯る窓
const S = (c, o = {}) => ({ c, ...o });
const TINT = S('#ffffff', { t: 1 }), GAP = S('#6d6f72', { t: 1 }), GLASS = S('#0b0f13', { g: 1 }), WIN = S('#2a3338', { g: 1, w: 1 });
const BLACK = S('#15171a'), DARK = S('#232528'), GREY = S('#7d8184'), SILVER = S('#c3c7ca'), LENS = S('#dfe6ea'), TAILC = S('#9c1218');
// 図 1 枚。横 a0〜a1、縦 b0〜b1 [m]（縦は上が正）
class Art {
  constructor(a0, a1, b0, b1, ppm, bg) {
    if (replay) return replay.shift();
    if (record) record.push(this);
    this.w = Math.ceil((a1 - a0) * ppm); this.h = Math.ceil((b1 - b0) * ppm);
    const [X, Y] = alloc(this.w + PAD * 2, this.h + PAD * 2);
    Object.assign(this, { a0, b1, ppm, X: X + PAD, Y: Y + PAD, bx: [X, Y, this.w + PAD * 2, this.h + PAD * 2] });
    const e = PAD / ppm;
    this.rect(a0 - e, a1 + e, b0 - e, b1 + e, bg);
  }
  uv(a, b) { return [(this.X + (a - this.a0) * this.ppm) / ATLAS, (this.Y + (this.b1 - b) * this.ppm) / ATLAS_H]; }
  paint(st, f) {
    if (replay) return this;
    const v = k => Math.round((st[k] || 0) * 255);
    for (const [c, col] of [[CC, st.c], [MC, `rgb(${v('g')},${v('w')},${v('t')})`]]) {
      c.save(); c.beginPath(); c.rect(...this.bx); c.clip();
      c.setTransform(this.ppm, 0, 0, -this.ppm, this.X - this.a0 * this.ppm, this.Y + this.b1 * this.ppm);
      c.fillStyle = c.strokeStyle = typeof col === 'function' ? col(c) : col; c.lineJoin = c.lineCap = 'round';
      c.beginPath(); f(c); c.restore();
    }
    return this;
  }
  rect(a0, a1, b0, b1, st, r = 0) { return this.paint(st, c => { c.roundRect(Math.min(a0, a1), Math.min(b0, b1), Math.abs(a1 - a0), Math.abs(b1 - b0), r); c.fill(); }); }
  poly(p, st) { return this.paint(st, c => { p.forEach((q, i) => i ? c.lineTo(...q) : c.moveTo(...q)); c.closePath(); c.fill(); }); }
  circ(a, b, r, st, ry = r) { return this.paint(st, c => { c.ellipse(a, b, r, ry, 0, 0, 7); c.fill(); }); }
  line(p, w, st) { return this.paint(st, c => { c.lineWidth = w; p.forEach((q, i) => i ? c.lineTo(...q) : c.moveTo(...q)); c.stroke(); }); }
  // 点をなめらかに通る線で囲んだ形（edge: 上の線、back: 下の線）
  wave(top, low, st) { return this.paint(st, c => {
    const run = (p, first) => { if (first) c.moveTo(...p[0]); else c.lineTo(...p[0]);
      for (let i = 1; i < p.length - 1; i++) c.quadraticCurveTo(p[i][0], p[i][1], (p[i][0] + p[i + 1][0]) / 2, (p[i][1] + p[i + 1][1]) / 2);
      c.lineTo(...p[p.length - 1]); };
    run(top, true); run([...low].reverse(), false); c.closePath(); c.fill();
  }); }
  // 文字（真ん中が a, b、高さ h [m]）。flip: 左の側面（見る人からは x が左向き）
  text(s, a, b, h, st, flip, weight = 'bold') { return this.paint(st, c => {
    c.translate(a, b); c.scale((flip ? -1 : 1) * h / 40, -h / 40); c.font = weight + ' 40px sans-serif'; c.textAlign = 'center'; c.textBaseline = 'middle';
    c.fillText(s, 0, 0);
  }); }
}
const swatches = new Map();
function swatch(st) {        // 1 色だけの所
  const k = JSON.stringify(st);
  if (!swatches.has(k)) { const o = [replay, record]; replay = record = null; swatches.set(k, new Art(0, 1, 0, 1, 8, st).uv(0.5, 0.5)); [replay, record] = o; }
  return swatches.get(k);
}
const lerp = (a, b, t) => a + (b - a) * t;
// 折れ線 [[x, z], …]（x の小さい順）の x での値。smooth: 点のまわりで少しなめらかに
function at(p, x) {
  if (x <= p[0][0]) return p[0][1];
  for (let i = 1; i < p.length; i++) if (x <= p[i][0]) return lerp(p[i - 1][1], p[i][1], (x - p[i - 1][0]) / (p[i][0] - p[i - 1][0]));
  return p[p.length - 1][1];
}
const soft = (p, x, r) => { let s = 0; for (let k = -3; k <= 3; k++) s += at(p, x + k / 3 * r); return s / 7; };

// ---------------------------------------------------------------- 形
class Body {
  constructor() { this.t = []; this.lamps = []; }
  // 三角形。view: 絵を選ぶ [図の名前, …] を返す関数か、1 色の uv
  tri(a, b, c, uv, out) {
    const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], w = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    let n = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]];
    const l = Math.hypot(...n);
    if (l < 1e-9) return;
    if (out && n[0] * out[0] + n[1] * out[1] + n[2] * out[2] < 0) n = n.map(x => -x);
    this.t.push({ P: [a, b, c], n, l, uv });
  }
  quad(a, b, c, d, uv, out) { this.tri(a, b, c, uv, out); this.tri(a, c, d, uv, out); }
  // 角ごとに絵の場所を決めた四角
  quadUV([a, b, c, d], [p, q, r, s], out) { this.tri(a, b, c, [p, q, r], out); this.tri(a, c, d, [p, r, s], out); }
  // 断面 rows[i] = 左半分の点 [x, y, z]（下の真ん中から、左の側面を上って、上の真ん中まで）を、後ろから前へつなぐ。
  // 右半分は左右に映す。両端はふたをする
  loft(rows, uv) {
    for (const s of [1, -1]) {
      const M = p => [p[0], p[1] * s, p[2]];
      for (let i = 0; i + 1 < rows.length; i++) for (let j = 0; j + 1 < rows[i].length; j++) {
        const a = M(rows[i][j]), b = M(rows[i][j + 1]), c = M(rows[i + 1][j + 1]), d = M(rows[i + 1][j]);
        // 外向き: 断面の真ん中から離れる向き
        const m = rows[i], cz = (m[0][2] + m[m.length - 1][2]) / 2;
        const o = [0, (a[1] + c[1]) / 2, (a[2] + c[2]) / 2 - cz];
        this.quad(a, b, c, d, uv, o);
      }
    }
    for (const [r, sx] of [[rows[0], -1], [rows[rows.length - 1], 1]]) for (let j = 0; j + 1 < r.length; j++) {
      const N = p => [p[0], -p[1], p[2]];
      this.quad(r[j], r[j + 1], N(r[j + 1]), N(r[j]), uv, [sx, 0, 0]);
    }
  }
  box(x0, x1, y0, y1, z0, z1, uv) {
    const P = (i, j, k) => [i ? x1 : x0, j ? y1 : y0, k ? z1 : z0];
    for (const [q, o] of [[[P(1, 0, 0), P(1, 1, 0), P(1, 1, 1), P(1, 0, 1)], [1, 0, 0]], [[P(0, 0, 0), P(0, 1, 0), P(0, 1, 1), P(0, 0, 1)], [-1, 0, 0]],
      [[P(0, 1, 0), P(1, 1, 0), P(1, 1, 1), P(0, 1, 1)], [0, 1, 0]], [[P(0, 0, 0), P(1, 0, 0), P(1, 0, 1), P(0, 0, 1)], [0, -1, 0]],
      [[P(0, 0, 1), P(1, 0, 1), P(1, 1, 1), P(0, 1, 1)], [0, 0, 1]], [[P(0, 0, 0), P(1, 0, 0), P(1, 1, 0), P(0, 1, 0)], [0, 0, -1]]]) this.quad(...q, uv, o);
  }
  // 太さ d の棒（2 点の間）
  rod(a, b, d, uv) {
    const u = b.map((x, i) => x - a[i]), l = Math.hypot(...u), k = Math.abs(u[1]) > l * 0.9 ? [1, 0, 0] : [0, 1, 0];
    let p = [u[1] * k[2] - u[2] * k[1], u[2] * k[0] - u[0] * k[2], u[0] * k[1] - u[1] * k[0]];
    const pl = Math.hypot(...p); p = p.map(x => x / pl * d / 2);
    const q = [u[1] * p[2] - u[2] * p[1], u[2] * p[0] - u[0] * p[2], u[0] * p[1] - u[1] * p[0]].map(x => x / l);
    const C = [[1, 1], [1, -1], [-1, -1], [-1, 1]].map(([i, j]) => p.map((x, n) => x * i + q[n] * j));
    for (let i = 0; i < 4; i++) { const c = C[i], e = C[(i + 1) % 4], A = o => a.map((x, n) => x + o[n]), B = o => b.map((x, n) => x + o[n]);
      this.quad(A(c), B(c), B(e), A(e), uv, c.map((x, n) => x + e[n])); }
  }
  // 車輪。外の面 y（左右の両方）に、車輪の図 art を貼る
  wheel(x, r, y, width, art, k = 18) {
    const dark = swatch(BLACK);
    for (const s of [1, -1]) for (let i = 0; i < k; i++) {
      const a = i / k * 2 * Math.PI, b = (i + 1) / k * 2 * Math.PI, p = (t, yy) => [x + r * Math.cos(t), s * yy, r + r * Math.sin(t)];
      this.quad(p(a, y - width), p(b, y - width), p(b, y), p(a, y), dark, [Math.cos((a + b) / 2), 0, Math.sin((a + b) / 2)]);
      this.tri([x, s * y, r], p(a, y), p(b, y), P => art.uv((P[0] - x) / r, (P[2] - r) / r), [0, s, 0]);
    }
  }
  // 前（sx = 1）か後ろ（-1）から見た (y, z) の所の、車体の面の x
  surf(y, z, sx) {
    let best = null;
    for (const { P } of this.t) {
      const a = P[0], b = P[1], c = P[2];
      if ((a[1] < y - 1e-3 && b[1] < y - 1e-3 && c[1] < y - 1e-3) || (a[1] > y + 1e-3 && b[1] > y + 1e-3 && c[1] > y + 1e-3) ||
        (a[2] < z - 1e-3 && b[2] < z - 1e-3 && c[2] < z - 1e-3) || (a[2] > z + 1e-3 && b[2] > z + 1e-3 && c[2] > z + 1e-3)) continue;     // 離れた面
      const d = (b[1] - a[1]) * (c[2] - a[2]) - (c[1] - a[1]) * (b[2] - a[2]);
      if (Math.abs(d) < 1e-9) continue;
      const u = ((y - a[1]) * (c[2] - a[2]) - (c[1] - a[1]) * (z - a[2])) / d, v = ((b[1] - a[1]) * (z - a[2]) - (y - a[1]) * (b[2] - a[2])) / d;
      if (u < -1e-6 || v < -1e-6 || u + v > 1 + 1e-6) continue;
      const x = a[0] + (b[0] - a[0]) * u + (c[0] - a[0]) * v;
      if (best === null || sx * x > sx * best) best = x;
    }
    return best;
  }
  // 夜だけ光る灯火（左右の両方）。前か後ろの面に沿わせる
  lamp(sx, y0, y1, z0, z1, mat) {
    for (const s of [1, -1]) {
      const p = [[y0, z0], [y1, z0], [y1, z1], [y0, z1]].map(([y, z]) => { const x = this.surf(s * y, z, sx); return x === null ? null : [x + sx * 0.02, s * y, z]; });
      if (p.includes(null)) continue;
      for (const i of [0, 1, 2, 0, 2, 3]) this.lamps.push(...p[i], sx, 0, 0, mat + LAMP_ONLY);
    }
  }
  done(len, wid, hgt) {
    // 同じ所（2 mm 刻み）にある角どうしで、折れ目が 40 度より浅い面の法線を平均する
    const R = x => Math.round(x * 500) + 32768, near = new Map(), T = this.t, at = new Array(T.length * 3);      // at: 角ごとの、同じ所の面の並び
    T.forEach((t, ti) => {
      t.u = [t.n[0] / t.l, t.n[1] / t.l, t.n[2] / t.l];
      for (let i = 0; i < 3; i++) {
        const p = t.P[i], k = (R(p[0]) * 65536 + R(p[1])) * 65536 + R(p[2]);      // 文字列の鍵より速い（形は 1 辺 65 m まで）
        let l = near.get(k);
        if (!l) near.set(k, l = []);
        l.push(t); at[ti * 3 + i] = l;
      }
    });
    const out = new Float32Array(T.length * 24);
    let w = 0;
    T.forEach((t, ti) => {
      const [ux, uy, uz] = t.u;
      for (let i3 = 0; i3 < 3; i3++) {
        let nx = 0, ny = 0, nz = 0;
        for (const o of at[ti * 3 + i3]) if (o.u[0] * ux + o.u[1] * uy + o.u[2] * uz > 0.766) { nx += o.n[0]; ny += o.n[1]; nz += o.n[2]; }
        const p = t.P[i3], l = Math.hypot(nx, ny, nz) || 1, uv = typeof t.uv === 'function' ? t.uv(p, t.u, t) : typeof t.uv[0] === 'number' ? t.uv : t.uv[i3];
        out[w++] = p[0]; out[w++] = p[1]; out[w++] = p[2]; out[w++] = nx / l; out[w++] = ny / l; out[w++] = nz / l; out[w++] = uv[0]; out[w++] = uv[1];
      }
    });
    return { body: out, verts: new Float32Array(this.lamps), count: this.lamps.length / 7, len, wid, hgt };
  }
}
// 面の向きで図を選ぶ: L・R 横、F 前、B 後ろ、T 上。前と後ろの図に切り替わる傾きは fx
const DK = BLACK;
function views(A, fx = 0.72) {
  return (p, n) => {
    if (n[2] < -0.7) return swatch(DK);
    if (Math.abs(n[1]) > 0.5) return (n[1] > 0 ? A.L : A.R || A.L).uv(p[0], p[2]);
    if (n[0] > fx) return A.F.uv(p[1], p[2]);
    if (n[0] < -fx) return A.B.uv(p[1], p[2]);
    return A.T.uv(p[0], p[1]);
  };
}
const span = (a, b, n) => Array.from({ length: n + 1 }, (_, i) => a + (b - a) * i / n);

// ---------------------------------------------------------------- 乗用車
// 車輪の図（半径 1 の円）
function wheelArt(kind) {
  const a = new Art(-1, 1, -1, 1, 26, S('#1b1c1e'));
  const rim = kind === 'steel' ? '#b9bdc0' : '#aeb3b8';
  a.circ(0, 0, 0.68, S('#2a2c2f'));
  if (kind === 'steel') { a.circ(0, 0, 0.64, S(rim)); for (let i = 0; i < 8; i++) a.circ(0.45 * Math.cos(i * 0.785), 0.45 * Math.sin(i * 0.785), 0.08, S('#3a3c3f')); a.circ(0, 0, 0.2, S('#8b8f93')); }
  else for (let i = 0; i < 10; i++) { const t = i * Math.PI / 5; a.line([[0, 0], [0.6 * Math.cos(t), 0.6 * Math.sin(t)]], 0.13, S(rim)); }
  a.paint(S(rim), c => { c.lineWidth = 0.07; c.arc(0, 0, 0.64, 0, 7); c.stroke(); });
  a.circ(0, 0, 0.14, S('#5b5f63'));
  return a;
}
const ALLOY = wheelArt('alloy'), STEEL = wheelArt('steel');
// d: L・W・H、top 上の線 [x, z]（ボンネット・前の窓・屋根・後ろ）、belt 窓の下の線、glass 横の窓 [[x0 下, x1 下, x0 上, x1 上], …]、
// ws・rw 前と後ろの窓の [下の x, 上の x]、wb 車輪の x、r 車輪の半径、ht 屋根の幅の絞り、front・rear 前と後ろの図を描く関数
function car(d) {
  const { L, W, H, top, belt, wb, r } = d, x1 = L / 2, x0 = -x1, hw = W / 2, b = new Body(), PPM = 58;
  const zb = 0.2, ht = d.ht || 0.16, rf = d.rf || 0.55, rb = d.rb || 0.35;
  const half = x => {              // 上から見た半分の幅（角を丸く）
    const f = Math.max(0, (x - (x1 - rf)) / rf), k = Math.max(0, (x0 + rb - x) / rb);
    return hw * (1 - (d.tp || 0.24) * f ** 2.4 - 0.13 * k ** 2.4);
  };
  const xs = [...new Set([...span(x0, x0 + rb, 4), ...span(x1 - rf, x1, 6), ...span(x0 + rb, x1 - rf, 20), ...top.map(p => p[0])].map(x => +Math.min(x1, Math.max(x0, x)).toFixed(3)))].sort((p, q) => p - q);
  const row = x => {
    const w = half(x), zt = soft(top, x, 0.07), end = Math.max(0, 1 - (x1 - x) / 0.12, 1 - (x - x0) / 0.1);
    const sh = Math.min(at(belt, x), zt - 0.05), t = Math.max(0, zt - sh - 0.05), g = Math.min(1, t / (H - at(belt, x))), in_ = ht * g;
    const lo = zb + 0.1 * Math.max(0, (Math.abs(x) - x1 + 0.7) / 0.7);
    const e = end * 0.05;          // 端の角を丸く
    return [[x, 0, lo], [x, w - 0.1 - e, lo], [x, w - 0.015 - e, lo + 0.1], [x, w, lerp(lo, sh, 0.5)], [x, w - 0.012, sh - 0.12], [x, w - 0.045, sh],
      [x, w - 0.06 - in_ * 0.55, sh + t * 0.55], [x, w - 0.07 - in_, sh + t * 0.94], [x, w - 0.19 - in_ * 1.1, zt - 0.012], [x, (w - 0.2) * 0.5, zt + 0.012], [x, 0, zt + 0.018]];
  };
  // 図
  const A = { L: new Art(x0, x1, 0, H + 0.05, PPM, TINT), T: new Art(x0, x1, -hw, hw, PPM, TINT), F: new Art(-hw, hw, 0, H + 0.05, PPM, TINT), B: new Art(-hw, hw, 0, H + 0.05, PPM, TINT) };
  const a = A.L;
  const line = p => a.line(p, 0.012, GAP);
  a.rect(x0, x1, 0, zb + 0.09, DARK);
  for (const x of wb) { a.circ(x, r, r * 1.16, BLACK); }
  // 横の窓: 1 枚の黒い帯に、窓を並べる（柱は黒）
  const g = d.glass;
  a.poly([[g[0][0] - 0.05, g[0][4]], [g[g.length - 1][1] + 0.07, g[g.length - 1][4]], [g[g.length - 1][3] + 0.03, g[g.length - 1][5] + 0.035], [g[0][2] - 0.03, g[0][5] + 0.035]].map(([x, z], i) => [x, i < 2 ? z - 0.025 : z]), BLACK);
  for (const [p, q, s, t, lo, hi] of g) a.poly([[p, lo], [q, lo], [t, hi], [s, hi]], S('#0e1318', { g: 1 }));
  // 扉の線・取っ手
  for (const x of d.doors) line([[x[0], zb + 0.12], [x[0], x[1]], [x[2] ?? x[0], x[3] ?? x[1]]]);
  line([[wb[1] + r * 1.4, zb + 0.13], [wb[0] - r * 1.4, zb + 0.13]]);
  for (const x of d.knobs) a.rect(x, x + 0.17, d.kz, d.kz + 0.035, S(d.chrome ? '#d5d8da' : '#d8d8d8', d.chrome ? {} : { t: 1 }), 0.015);
  if (d.side) d.side(a);
  // 上: 前と後ろの窓
  const T = A.T, ys = hw - 0.16;
  const [wx0, wx1] = d.ws, [rx0, rx1] = d.rw;
  T.poly([[wx0, -ys + 0.02], [wx0 + 0.06, 0], [wx0, ys - 0.02], [wx1, ys - ht * 0.75], [wx1 + 0.03, 0], [wx1, -ys + ht * 0.75]], GLASS);
  T.poly([[rx0, -ys + 0.06], [rx0, ys - 0.06], [rx1, ys - ht], [rx1, -ys + ht]], GLASS);
  T.rect(wx0 + 0.02, wx0 + 0.09, -ys + 0.05, ys - 0.05, BLACK);
  if (d.hood) for (const s of [1, -1]) T.line([[wx0 + 0.1, s * (hw - 0.17)], [x1 - 0.25, s * (hw - 0.27)]], 0.012, GAP);
  d.front(A.F, hw, T, x1, a); d.rear(A.B, hw, T, x0, a);
  b.loft(xs.map(row), views(A, d.fx || 0.7));
  for (const x of wb) b.wheel(x, r, half(x) + 0.004, 0.2, d.steel ? STEEL : ALLOY);
  // ドアミラー
  const mz = at(belt, d.mx) + 0.03, my = half(d.mx) - 0.05, pu = swatch(TINT), bu = swatch(BLACK);
  for (const s of [1, -1]) { b.box(d.mx - 0.06, d.mx + 0.07, Math.min(s * (my + 0.05), s * (my + 0.24)), Math.max(s * (my + 0.05), s * (my + 0.24)), mz, mz + 0.15, d.blackMirror ? bu : pu);
    b.box(d.mx - 0.02, d.mx + 0.03, Math.min(s * my, s * (my + 0.08)), Math.max(s * my, s * (my + 0.08)), mz, mz + 0.05, bu); }
  for (const l of d.lampF) b.lamp(1, ...l, MAT.HEAD);
  for (const l of d.lampR) b.lamp(-1, ...l, MAT.TAIL);
  return b.done(L, W, H);
}
const both = (hw, f) => { f(1); f(-1); };
const plate = (F, z, st = S('#f0f0ec')) => F.rect(-0.165, 0.165, z, z + 0.165, st, 0.01);
const YELLOW = S('#e8c21d');

// トヨタ ヴォクシー（R80）のようなミニバン: 4.70 x 1.73 x 1.83
const van = () => car({
  fx: 0.86, L: 4.7, W: 1.73, H: 1.83, r: 0.325, wb: [1.45, -1.4], tp: 0.18, rf: 0.45, rb: 0.22, ht: 0.12, hood: true,
  top: [[-2.35, 1.0], [-2.33, 1.1], [-2.2, 1.72], [-2.02, 1.8], [-0.6, 1.83], [0.35, 1.76], [0.72, 1.66], [1.62, 1.1], [2.1, 0.96], [2.28, 0.84], [2.35, 0.62]],
  belt: [[-2.35, 1.12], [0.9, 1.0], [1.6, 0.98], [2.35, 0.8]],
  glass: [[-2.18, -1.28, -2.05, -1.28, 1.17, 1.63], [-1.22, 0.02, -1.22, 0.02, 1.13, 1.65], [0.08, 0.92, 0.08, 0.62, 1.09, 1.61], [0.98, 1.4, 0.7, 0.8, 1.08, 1.5]],
  doors: [[-1.25, 1.1], [0.05, 1.05], [1.02, 1.0]], knobs: [-0.2, 0.12], kz: 0.98, chrome: true, mx: 1.05, ws: [1.6, 0.78], rw: [-2.33, -2.12],
  side: a => { a.line([[-2.2, 1.0], [-1.25, 1.03]], 0.02, BLACK); a.line([[-1.0, 0.42], [1.05, 0.4]], 0.02, S('#c9c9c9', { t: 1 })); },
  front: (F, hw, T, x1, a) => {
    F.rect(-hw, hw, 0.95, 1.8, GLASS); F.rect(-hw, hw, 0.2, 0.28, DARK);
    F.poly([[-0.6, 0.34], [0.6, 0.34], [0.5, 0.62], [-0.5, 0.62]], BLACK); for (const z of [0.4, 0.47, 0.54]) F.line([[-0.53, z], [0.53, z]], 0.015, SILVER);
    F.rect(-0.55, 0.55, 0.7, 0.8, BLACK, 0.02); F.line([[-0.8, 0.8], [0, 0.74], [0.8, 0.8]], 0.03, SILVER); plate(F, 0.42);
    both(hw, s => { F.poly([[s * 0.48, 0.68], [s * hw, 0.72], [s * hw, 0.86], [s * 0.5, 0.79]], S('#1c2024', { g: 1 })); F.circ(s * 0.64, 0.75, 0.045, LENS); F.poly([[s * 0.62, 0.62], [s * 0.84, 0.66], [s * 0.78, 0.33], [s * 0.7, 0.33]], BLACK); F.line([[s * 0.6, 0.62], [s * 0.7, 0.32]], 0.02, SILVER); });
    a.poly([[x1 - 0.42, 0.86], [x1, 0.74], [x1, 0.66], [x1 - 0.2, 0.7]], S('#1c2024', { g: 1 }));
  },
  rear: (B, hw, T, x0, a) => {
    B.rect(-0.68, 0.68, 1.14, 1.7, GLASS, 0.05); B.rect(-hw, hw, 1.02, 1.1, SILVER); B.rect(-hw, hw, 0.2, 0.3, DARK); plate(B, 0.82);
    B.line([[-hw, 0.55], [hw, 0.55]], 0.012, GAP);
    both(hw, s => { B.rect(s * 0.68, s * hw, 0.98, 1.68, S('#b9a5a5')); B.rect(s * 0.7, s * hw, 1.0, 1.2, TAILC); B.rect(s * 0.72, s * 0.8, 0.36, 0.5, TAILC); });
    a.poly([[x0, 0.98], [x0 + 0.2, 1.02], [x0 + 0.18, 1.62], [x0, 1.68]], S('#b9a5a5')); a.rect(x0, x0 + 0.2, 1.0, 1.18, TAILC);
  },
  lampF: [[0.56, 0.74, 0.7, 0.8]], lampR: [[0.66, 0.78, 1.0, 1.2]],
});
// ホンダ N-BOX のような背の高い軽自動車: 3.395 x 1.475 x 1.79
const nbox = () => car({
  fx: 0.86, L: 3.395, W: 1.475, H: 1.79, r: 0.28, wb: [1.28, -1.24], tp: 0.15, rf: 0.28, rb: 0.16, ht: 0.09, hood: true, blackMirror: false,
  top: [[-1.7, 0.95], [-1.68, 1.2], [-1.62, 1.68], [-1.5, 1.76], [-0.3, 1.79], [0.6, 1.75], [0.76, 1.67], [1.18, 1.1], [1.54, 1.03], [1.66, 0.93], [1.7, 0.66]],
  belt: [[-1.7, 1.06], [0.9, 1.0], [1.7, 0.9]],
  glass: [[-1.55, -1.16, -1.5, -1.16, 1.12, 1.62], [-1.08, -0.1, -1.08, -0.1, 1.08, 1.63], [-0.03, 0.72, -0.03, 0.5, 1.05, 1.6], [0.78, 1.0, 0.6, 0.66, 1.05, 1.5]],
  doors: [[-1.13, 1.06], [-0.065, 1.03], [0.86, 0.98]], knobs: [-0.3, 0.02], kz: 0.93, mx: 0.8, ws: [1.16, 0.8], rw: [-1.69, -1.6], steel: true,
  side: a => { a.line([[-1.6, 0.93], [-1.13, 0.93]], 0.018, BLACK); a.line([[-1.0, 0.78], [0.9, 0.76]], 0.014, S('#c4c4c4', { t: 1 })); },
  front: (F, hw, T, x1, a) => {
    F.rect(-hw + 0.03, hw - 0.03, 1.02, 1.72, GLASS); F.rect(-hw, hw, 0.2, 0.27, DARK); F.poly([[-0.5, 0.32], [0.5, 0.32], [0.55, 0.46], [-0.55, 0.46]], BLACK);
    F.rect(-0.42, 0.42, 0.68, 0.84, BLACK, 0.02); F.rect(-0.42, 0.42, 0.75, 0.785, SILVER); F.circ(0, 0.77, 0.055, SILVER); plate(F, 0.46, YELLOW);
    both(hw, s => { F.rect(s * 0.42, s * 0.72, 0.66, 0.88, S('#cfd6da', { g: 0.5 }), 0.03); F.circ(s * 0.55, 0.77, 0.075, S('#2a2f34', { g: 1 })); F.circ(s * 0.55, 0.77, 0.05, LENS); F.circ(s * 0.58, 0.39, 0.04, LENS); });
    a.rect(x1 - 0.22, x1, 0.67, 0.86, S('#cfd6da', { g: 0.5 }), 0.03);
  },
  rear: (B, hw, T, x0, a) => {
    B.rect(-0.6, 0.6, 1.12, 1.66, GLASS, 0.05); B.rect(-hw, hw, 0.2, 0.28, DARK); plate(B, 0.82, YELLOW); B.rect(-0.35, 0.35, 1.02, 1.05, SILVER);
    B.line([[-hw, 0.5], [hw, 0.5]], 0.012, GAP); both(hw, s => B.rect(s * 0.61, s * hw, 0.78, 1.36, TAILC, 0.02));
    a.rect(x0, x0 + 0.1, 0.78, 1.36, TAILC, 0.02);
  },
  lampF: [[0.48, 0.62, 0.71, 0.83]], lampR: [[0.62, 0.67, 0.85, 1.05]],
});
// トヨタ アクアのような小さいハッチバック: 4.0 x 1.695 x 1.455
const hatch = () => car({
  L: 4.0, W: 1.695, H: 1.455, r: 0.3, wb: [1.24, -1.31], rf: 0.65, rb: 0.32, ht: 0.2, hood: true,
  top: [[-2.0, 0.86], [-1.97, 0.98], [-1.72, 1.29], [-1.55, 1.34], [-0.6, 1.44], [-0.1, 1.455], [0.25, 1.42], [1.12, 0.98], [1.6, 0.82], [1.88, 0.68], [2.0, 0.5]],
  belt: [[-2.0, 1.02], [-1.0, 0.96], [0.9, 0.86], [2.0, 0.62]],
  glass: [[-1.42, -0.42, -1.22, -0.42, 1.0, 1.29], [-0.34, 0.68, -0.34, 0.22, 0.95, 1.32], [0.74, 0.96, 0.4, 0.46, 0.93, 1.2]],
  doors: [[-1.02, 0.6, -1.25, 0.94], [-0.38, 0.92], [0.76, 0.86]], knobs: [-0.82, -0.2], kz: 0.84, mx: 0.72, ws: [1.1, 0.3], rw: [-1.95, -1.66],
  side: a => { a.line([[-1.5, 0.76], [0.9, 0.7]], 0.016, S('#c4c4c4', { t: 1 })); },
  front: (F, hw, T, x1, a) => {
    F.rect(-hw + 0.1, hw - 0.1, 0.96, 1.42, GLASS); F.poly([[-0.62, 0.26], [0.62, 0.26], [0.42, 0.5], [-0.42, 0.5]], BLACK); F.rect(-hw, hw, 0.18, 0.24, DARK); F.line([[-0.4, 0.55], [0.4, 0.55]], 0.03, BLACK); plate(F, 0.36);
    both(hw, s => { F.poly([[s * 0.42, 0.56], [s * 0.8, 0.62], [s * 0.82, 0.78], [s * 0.62, 0.7]], S('#68737a', { g: 0.8 })); F.circ(s * 0.62, 0.64, 0.045, LENS); });
    a.poly([[x1 - 0.48, 0.76], [x1 - 0.12, 0.62], [x1 - 0.12, 0.55], [x1 - 0.32, 0.6]], S('#68737a', { g: 0.8 }));
    both(hw, s => T.poly([[x1 - 0.42, s * 0.7], [x1 - 0.36, s * 0.76], [x1 - 0.1, s * 0.6], [x1 - 0.12, s * 0.48]], S('#68737a', { g: 0.8 })));
  },
  rear: (B, hw, T, x0, a) => {
    B.rect(-0.55, 0.55, 0.98, 1.3, GLASS, 0.05); B.rect(-hw, hw, 0.18, 0.3, DARK); plate(B, 0.62); B.line([[-0.3, 0.84], [0.3, 0.84]], 0.03, SILVER);
    both(hw, s => B.poly([[s * 0.5, 0.78], [s * hw, 0.76], [s * hw, 1.14], [s * 0.6, 1.12]], TAILC));
    a.poly([[x0, 0.76], [x0 + 0.22, 0.82], [x0 + 0.34, 1.16], [x0 + 0.1, 1.1]], TAILC); both(hw, s => T.poly([[x0, s * 0.55], [x0, s * 0.8], [x0 + 0.26, s * 0.76], [x0 + 0.2, s * 0.6]], TAILC));
  },
  lampF: [[0.52, 0.7, 0.59, 0.69]], lampR: [[0.56, 0.7, 0.8, 0.98]],
});
// トヨタ プリウス（ZVW50）のような 5 ドア: 4.54 x 1.76 x 1.47
const prius = () => car({
  L: 4.54, W: 1.76, H: 1.47, r: 0.32, wb: [1.32, -1.38], rf: 0.75, rb: 0.4, ht: 0.22, hood: true,
  top: [[-2.27, 0.82], [-2.22, 1.02], [-1.95, 1.13], [-0.9, 1.4], [-0.1, 1.47], [0.3, 1.43], [1.3, 0.97], [1.8, 0.82], [2.12, 0.68], [2.27, 0.48]],
  belt: [[-2.27, 1.0], [-1.2, 0.98], [1.0, 0.86], [2.27, 0.6]],
  glass: [[-1.5, -0.42, -1.0, -0.42, 1.02, 1.29], [-0.34, 0.76, -0.34, 0.24, 0.96, 1.34], [0.84, 1.1, 0.46, 0.54, 0.94, 1.2]],
  doors: [[-1.0, 0.62, -1.24, 0.95], [-0.38, 0.92], [0.88, 0.84]], knobs: [-0.85, -0.2], kz: 0.83, mx: 0.84, ws: [1.28, 0.36], rw: [-1.95, -1.05],
  side: a => { a.line([[-1.8, 0.8], [1.0, 0.7]], 0.016, S('#c4c4c4', { t: 1 })); },
  front: (F, hw, T, x1, a) => {
    F.poly([[-0.6, 0.24], [0.6, 0.24], [0.46, 0.4], [-0.46, 0.4]], BLACK); F.rect(-hw, hw, 0.17, 0.22, DARK); plate(F, 0.36); F.circ(0, 0.6, 0.06, SILVER);
    both(hw, s => { F.poly([[s * 0.44, 0.52], [s * 0.82, 0.6], [s * 0.84, 0.76], [s * 0.6, 0.64]], S('#68737a', { g: 0.8 })); F.rect(s * 0.7, s * 0.76, 0.28, 0.46, BLACK); F.circ(s * 0.62, 0.59, 0.04, LENS); });
    a.poly([[x1 - 0.72, 0.8], [x1 - 0.14, 0.58], [x1 - 0.14, 0.52], [x1 - 0.5, 0.6]], S('#68737a', { g: 0.8 }));
    both(hw, s => T.poly([[x1 - 0.55, s * 0.72], [x1 - 0.48, s * 0.78], [x1 - 0.1, s * 0.6], [x1 - 0.14, s * 0.48]], S('#68737a', { g: 0.8 })));
  },
  rear: (B, hw, T, x0, a) => {
    B.rect(-0.6, 0.6, 0.86, 1.02, GLASS, 0.03); B.rect(-hw, hw, 0.17, 0.32, DARK); plate(B, 0.6);
    both(hw, s => B.poly([[s * 0.66, 0.5], [s * 0.86, 0.62], [s * 0.86, 1.02], [s * 0.6, 1.02], [s * 0.74, 0.86]], TAILC));
    a.poly([[x0, 0.6], [x0 + 0.12, 0.7], [x0 + 0.42, 1.05], [x0 + 0.05, 1.02]], TAILC);
  },
  lampF: [[0.54, 0.7, 0.55, 0.64]], lampR: [[0.66, 0.76, 0.84, 1.0]],
});
// 背の高い SUV（トヨタ ハリアーほど）: 4.72 x 1.84 x 1.68
const suv = () => car({
  L: 4.72, W: 1.84, H: 1.68, r: 0.37, wb: [1.4, -1.28], rf: 0.6, rb: 0.36, ht: 0.18, hood: true,
  top: [[-2.36, 0.9], [-2.32, 1.12], [-2.0, 1.46], [-1.75, 1.56], [-0.5, 1.67], [0.1, 1.66], [0.45, 1.58], [1.15, 1.13], [1.8, 1.02], [2.2, 0.88], [2.36, 0.62]],
  belt: [[-2.36, 1.14], [-1.0, 1.08], [1.0, 1.02], [2.36, 0.82]],
  glass: [[-1.85, -1.42, -1.6, -1.35, 1.16, 1.42], [-1.35, -0.4, -1.28, -0.4, 1.13, 1.5], [-0.32, 0.72, -0.32, 0.34, 1.09, 1.52], [0.78, 0.98, 0.5, 0.56, 1.08, 1.4]],
  doors: [[-1.15, 0.72, -1.38, 1.08], [-0.36, 1.07], [0.82, 1.02]], knobs: [-0.9, -0.2], kz: 0.98, mx: 0.8, ws: [1.13, 0.5], rw: [-2.3, -1.9],
  side: a => { a.rect(-2.36, 2.36, 0.2, 0.36, DARK); for (const x of [1.4, -1.28]) { a.circ(x, 0.37, 0.5, DARK); a.circ(x, 0.37, 0.43, BLACK); } },
  front: (F, hw, T, x1, a) => {
    F.rect(-hw, hw, 0.2, 0.32, DARK); F.poly([[-0.66, 0.34], [0.66, 0.34], [0.5, 0.62], [-0.5, 0.62]], BLACK); F.line([[-0.85, 0.8], [0, 0.72], [0.85, 0.8]], 0.035, BLACK); plate(F, 0.42);
    both(hw, s => { F.poly([[s * 0.44, 0.7], [s * 0.88, 0.76], [s * 0.9, 0.88], [s * 0.5, 0.8]], S('#8e989e', { g: 0.7 })); F.circ(s * 0.62, 0.76, 0.045, LENS); });
    a.poly([[x1 - 0.55, 0.92], [x1 - 0.1, 0.78], [x1 - 0.1, 0.7], [x1 - 0.35, 0.78]], S('#8e989e', { g: 0.7 }));
    both(hw, s => T.poly([[x1 - 0.5, s * 0.8], [x1 - 0.44, s * 0.88], [x1 - 0.1, s * 0.68], [x1 - 0.12, s * 0.5]], S('#8e989e', { g: 0.7 })));
  },
  rear: (B, hw, T, x0, a) => {
    B.rect(-0.62, 0.62, 1.12, 1.48, GLASS, 0.05); B.rect(-hw, hw, 0.2, 0.46, DARK); plate(B, 0.68); B.rect(-hw, hw, 0.96, 1.03, TAILC);
    both(hw, s => B.rect(s * 0.55, s * hw, 0.92, 1.08, TAILC)); a.poly([[x0, 0.9], [x0 + 0.42, 1.0], [x0 + 0.4, 1.07], [x0, 1.1]], TAILC);
  },
  lampF: [[0.54, 0.74, 0.72, 0.81]], lampR: [[0.6, 0.78, 0.94, 1.06]],
});

// ---------------------------------------------------------------- 箱型の車体（バス・トラック・電車）
// 角の丸い断面の左半分 [y, z]: 半分の幅 w、下 z0、上 z1、上の角の丸み ry x rz、間に点を置く高さ zs
function section(w, z0, z1, ry, rz, zs = [], crown = 0.03) {
  const o = [[0, z0], [w - 0.06, z0], [w, z0 + 0.06]];
  for (const z of zs) if (z > z0 + 0.07 && z < z1 - rz - 0.02) o.push([w, z]);
  for (let k = 0; k <= 5; k++) { const a = k / 5 * Math.PI / 2; o.push([w - ry + ry * Math.cos(a), z1 - rz + rz * Math.sin(a)]); }
  o.push([(w - ry) / 2, z1 + crown * 0.7], [0, z1 + crown]);
  return o;
}
const doorPair = (a, x, w, z0, z1, st, leaf = GLASS) => {     // 両開きの扉
  a.rect(x - w / 2 - 0.04, x + w / 2 + 0.04, z0, z1 + 0.04, st, 0.03);
  for (const s of [1, -1]) a.rect(x + s * 0.03, x + s * (w / 2 - 0.03), z0 + (leaf.lo || 0.1), z1 - 0.06, leaf, 0.03);
  a.line([[x, z0], [x, z1]], 0.02, BLACK);
};
// 加越能バスの路線バス（黄緑の中型ノンステップバス）: 8.99 x 2.3 x 3.05
function bus() {
  const L = 8.99, W = 2.3, H = 3.0, hw = W / 2, x1 = L / 2, x0 = -x1, b = new Body(), P = 40, G = S('#62b832'), DG = S('#1f8a4c'), WH = S('#e6efe0');
  const wb = [x1 - 2.05, x1 - 6.4], r = 0.42;
  const A = { L: new Art(x0, x1, 0, H, P, G), R: new Art(x0, x1, 0, H, P, G), T: new Art(x0, x1, -hw, hw, 20, S('#9fd6a0')), F: new Art(-hw, hw, 0, H, P, G), B: new Art(-hw, hw, 0, H, P, G) };
  for (const [k, a] of [['L', A.L], ['R', A.R]]) {
    a.rect(x0, x1, 2.78, H + 0.1, S('#8fd08c'));
    // 裾の帯: 濃い緑と白の、前へ下がる波
    a.wave([[x0, 1.22], [x0 + 2.5, 1.18], [x0 + 5, 0.86], [x1, 0.62]], [[x0, 0.98], [x0 + 2.5, 0.98], [x0 + 5, 0.72], [x1, 0.56]], WH);
    a.wave([[x0, 0.98], [x0 + 2.5, 0.98], [x0 + 5, 0.72], [x1, 0.56]], [[x0, 0.62], [x0 + 2.5, 0.66], [x0 + 5, 0.5], [x1, 0.46]], DG);
    a.rect(x0, x1, 0, 0.32, DARK);
    a.rect(x0 + 0.25, x1 - 0.05, 1.36, 2.72, BLACK, 0.06);
    const dr = k === 'L' ? [x1 - 0.85, x1 - 4.1] : [];
    for (let x = x0 + 0.35; x < x1 - 0.5; x += 1.06) { const e = Math.min(x + 1.0, x1 - 0.15); if (!dr.some(d => e > d - 0.62 && x < d + 0.62)) { a.rect(x, e, 1.44, 2.64, WIN, 0.04); a.line([[x + 0.03, 2.25], [e - 0.03, 2.25]], 0.025, BLACK); } }
    if (dr[0]) { doorPair(a, dr[0], 1.0, 0.34, 2.55, S('#1c2320'), { ...WIN, lo: 0.12 }); doorPair(a, dr[1], 1.15, 0.34, 2.55, S('#1c2320'), { ...WIN, lo: 0.12 }); a.rect(dr[1] + 0.68, dr[1] + 1.4, 2.28, 2.58, S('#e08a1a', { w: 1 })); }
    for (const x of wb) a.circ(x, r, r * 1.2, BLACK);
    a.text('ノンステップバス', x0 + 2.6, 1.1, 0.14, DG, k === 'L');
  }
  const F = A.F, B = A.B;
  F.rect(-1.08, 1.08, 1.12, 2.86, GLASS, 0.12); F.rect(-0.85, 0.85, 2.5, 2.8, S('#101010')); F.text('高岡駅前', 0, 2.65, 0.22, S('#f59a1c', { w: 1 }));
  F.rect(-hw, hw, 0.32, 0.5, S('#4d9a2a')); F.rect(-hw, hw, 0, 0.32, DARK); F.line([[-1.1, 1.0], [1.1, 1.0]], 0.04, WH); plate(F, 0.36, S('#1f6b3c'));
  both(hw, s => { F.rect(s * 0.62, s * 1.08, 0.6, 0.8, SILVER, 0.04); F.circ(s * 0.74, 0.7, 0.075, LENS); F.circ(s * 0.94, 0.7, 0.075, LENS); });
  B.rect(-0.9, 0.9, 1.7, 2.6, GLASS, 0.08); B.rect(-0.5, 0.5, 2.64, 2.86, S('#101010')); B.text('回 送', 0, 2.75, 0.17, S('#f59a1c', { w: 1 })); B.rect(-0.85, 0.85, 0.6, 1.4, S('#549f2c')); for (let z = 0.7; z < 1.35; z += 0.1) B.line([[-0.8, z], [0.8, z]], 0.02, DARK);
  B.rect(-hw, hw, 0, 0.36, DARK); both(hw, s => { B.rect(s * 0.94, s * 1.08, 0.7, 1.25, TAILC, 0.03); }); plate(B, 0.4, S('#1f6b3c'));
  const rows = [[x0, 0.06], [x0 + 0.06, 0.02], [x0 + 0.2, 0], ...span(x0 + 0.8, x1 - 0.8, 8).map(x => [x, 0]), [x1 - 0.25, 0], [x1 - 0.1, 0.035], [x1, 0.13]]
    .map(([x, n]) => section(hw - n, 0.3, 2.98 - n * 0.7, 0.2, 0.14, [1.1, 1.8, 2.4]).map(([y, z]) => [x - (x > x1 - 0.3 ? Math.max(0, z - 1.1) * 0.06 : 0), y, z]));
  b.loft(rows, views(A));
  for (const x of wb) b.wheel(x, r, hw + 0.005, 0.28, STEEL);
  b.box(x0 + 1.2, x0 + 3.2, -0.8, 0.8, 3.0, 3.2, swatch(S('#8fd08c')));                 // 屋根の冷房
  for (const s of [1, -1]) { b.rod([x1 - 0.1, s * 1.05, 2.7], [x1 + 0.22, s * 1.15, 2.55], 0.04, swatch(BLACK)); b.box(x1 + 0.12, x1 + 0.28, s * 1.15 - 0.12, s * 1.15 + 0.12, 2.1, 2.55, swatch(WH)); }
  b.lamp(1, 0.66, 1.02, 0.62, 0.78, MAT.HEAD); b.lamp(-1, 0.95, 1.07, 0.75, 1.2, MAT.TAIL);
  return b.done(L, W, 3.2);
}
// 加越能バスの観光・高速バス（白に、後ろのオレンジと黄色の波）: 11.99 x 2.49 x 3.45
function coach() {
  const L = 11.99, W = 2.49, H = 3.45, hw = W / 2, x1 = L / 2, x0 = -x1, b = new Body(), P = 34, WH = S('#eeeeea'), r = 0.5, wb = [x1 - 2.4, x1 - 8.6];
  const A = { L: new Art(x0, x1, 0, H, P, WH), R: new Art(x0, x1, 0, H, P, WH), T: new Art(x0, x1, -hw, hw, 16, WH), F: new Art(-hw, hw, 0, H, P, WH), B: new Art(-hw, hw, 0, H, P, WH) };
  for (const [k, a] of [['L', A.L], ['R', A.R]]) {
    a.wave([[x0, 1.95], [x0 + 1.2, 1.7], [x0 + 3.5, 0.85], [x0 + 6.5, 0.5]], [[x0, 1.2], [x0 + 1, 1.0], [x0 + 3, 0.55], [x0 + 6.5, 0.42]], S('#e8701e'));
    a.wave([[x0, 1.45], [x0 + 1.4, 1.2], [x0 + 3.5, 0.72], [x0 + 7.5, 0.46]], [[x0, 1.05], [x0 + 1.2, 0.85], [x0 + 3.2, 0.5], [x0 + 7.5, 0.4]], S('#f3b32a'));
    a.rect(x0, x1, 0, 0.36, DARK); a.rect(x0 + 0.3, x1 - 0.1, 1.95, 3.0, BLACK, 0.08);
    for (let x = x0 + 0.4; x < x1 - 1.8; x += 1.62) a.rect(x, Math.min(x + 1.56, x1 - 1.5), 2.0, 2.95, WIN, 0.04);
    if (k === 'L') { a.rect(x1 - 1.35, x1 - 0.45, 0.42, 2.95, BLACK, 0.05); a.rect(x1 - 1.28, x1 - 0.52, 1.5, 2.88, WIN, 0.04); } else a.rect(x1 - 1.4, x1 - 0.3, 1.75, 2.95, GLASS, 0.06);
    for (const x of [x0 + 4.3, x0 + 5.7, x0 + 7.1]) a.line([[x, 0.5], [x, 1.6]], 0.015, S('#a8a8a4'));
    a.line([[x0 + 4.3, 1.6], [x0 + 7.1, 1.6]], 0.015, S('#a8a8a4')); for (const x of wb) a.circ(x, r, r * 1.18, BLACK);
    a.text('Kaetsuno', x1 - 4.2, 1.35, 0.36, S('#d8452a'), k === 'L', 'italic bold');
  }
  const F = A.F, B = A.B;
  F.rect(-1.17, 1.17, 1.3, 3.05, GLASS, 0.16); F.rect(-hw, hw, 0, 0.36, DARK); F.rect(-1.05, 1.05, 0.72, 1.0, S('#2b2e31'), 0.05); plate(F, 0.45, S('#1f6b3c')); F.rect(-0.45, 0.45, 0.78, 0.94, S('#141414')); F.text('加越能バス', 0, 0.86, 0.12, S('#f59a1c', { w: 1 }));
  both(hw, s => { F.circ(s * 0.66, 0.86, 0.09, LENS); F.circ(s * 0.9, 0.86, 0.09, LENS); B.rect(s * 0.95, s * 1.15, 0.85, 1.4, TAILC, 0.03); });
  B.rect(-1.0, 1.0, 1.95, 2.9, GLASS, 0.1); B.rect(-hw, hw, 0, 0.4, DARK); for (let z = 0.65; z < 1.4; z += 0.1) B.line([[-0.8, z], [0.8, z]], 0.025, S('#77787a')); plate(B, 1.5, S('#1f6b3c'));
  const rows = [[x0, 0.07], [x0 + 0.08, 0.02], [x0 + 0.25, 0], ...span(x0 + 1, x1 - 1, 9).map(x => [x, 0]), [x1 - 0.35, 0], [x1 - 0.14, 0.04], [x1, 0.15]]
    .map(([x, n]) => section(hw - n, 0.34, 3.3 - n, 0.24, 0.18, [1.2, 1.9, 2.6]).map(([y, z]) => [x - (x > x1 - 0.4 ? Math.max(0, z - 1.2) * 0.13 : 0), y, z]));
  b.loft(rows, views(A));
  for (const x of wb) b.wheel(x, r, hw + 0.005, 0.3, STEEL);
  b.box(x0 + 3.5, x0 + 6.2, -0.85, 0.85, 3.31, 3.48, swatch(S('#e2e2de')));
  for (const s of [1, -1]) { b.rod([x1 - 0.2, s * 1.1, 3.0], [x1 + 0.3, s * 1.22, 2.85], 0.05, swatch(BLACK)); b.box(x1 + 0.2, x1 + 0.38, s * 1.22 - 0.13, s * 1.22 + 0.13, 2.25, 2.85, swatch(BLACK)); }
  b.lamp(1, 0.58, 0.98, 0.78, 0.94, MAT.HEAD); b.lamp(-1, 0.97, 1.13, 0.9, 1.35, MAT.TAIL);
  return b.done(L, W, H);
}
// 日野レンジャーのような中型トラック（クリーム色の運転台と、波板の銀の荷台）: 8.4 x 2.36 x 3.4
function truck() {
  const L = 8.4, W = 2.36, hw = 1.12, bw = W / 2, x1 = L / 2, x0 = -x1, xc = x1 - 1.85, b = new Body(), P = 36, r = 0.45, wb = [x1 - 1.25, x1 - 5.9];
  const C = { L: new Art(xc, x1, 0, 2.6, P, TINT), T: new Art(xc, x1, -hw, hw, 16, TINT), F: new Art(-hw, hw, 0, 2.6, P, TINT), B: new Art(-hw, hw, 0, 2.6, 16, DARK) };
  C.L.rect(xc, x1, 0, 0.42, DARK); C.L.poly([[xc + 0.35, 1.5], [x1 - 0.2, 1.4], [x1 - 0.32, 2.2], [xc + 0.35, 2.2]], BLACK); C.L.poly([[xc + 0.42, 1.56], [x1 - 0.3, 1.47], [x1 - 0.4, 2.14], [xc + 0.42, 2.14]], GLASS);
  C.L.line([[xc + 0.32, 0.95], [xc + 0.32, 2.25], [x1 - 0.3, 2.25]], 0.014, GAP); C.L.rect(xc + 0.42, xc + 0.62, 1.2, 1.25, BLACK); C.L.circ(wb[0], r, r * 1.22, BLACK);
  const F = C.F;
  F.rect(-1.0, 1.0, 1.35, 2.25, GLASS, 0.08); F.rect(-0.8, 0.8, 0.85, 1.2, S('#26282a'), 0.04); F.line([[-0.75, 1.02], [0.75, 1.02]], 0.04, SILVER); F.rect(-hw, hw, 0.36, 0.72, S('#d9d9d6', { t: 1 })); F.rect(-hw, hw, 0, 0.36, DARK); plate(F, 0.45, S('#1f6b3c'));
  both(hw, s => { F.rect(s * 0.68, s * 1.06, 0.48, 0.68, S('#cfd6da', { g: 0.5 }), 0.03); });
  const lean = (x, z) => x - (x > x1 - 0.3 ? Math.max(0, z - 1.2) * 0.14 : 0);
  b.loft([[xc, 0.02], [xc + 0.1, 0], [x1 - 0.9, 0], [x1 - 0.28, 0], [x1 - 0.1, 0.04], [x1, 0.13]].map(([x, n]) => section(hw - n, 0.36, 2.48 - n * 0.6, 0.14, 0.12, [1.2, 1.8]).map(([y, z]) => [lean(x, z), y, z])), views(C));
  // 荷台: 縦の波板
  const D = new Art(x0, xc - 0.12, 0.95, 3.4, 24, S('#c4c8cb')), R = new Art(-bw, bw, 0.95, 3.4, 24, S('#c9cdd0'));
  for (let x = x0 + 0.14; x < xc - 0.2; x += 0.14) D.line([[x, 1.06], [x, 3.3]], 0.03, S('#a9aeb2'));
  D.rect(x0, xc, 0.95, 1.05, S('#8c9195')); D.rect(x0, xc, 3.3, 3.4, S('#dfe2e4'));
  R.line([[0, 1.0], [0, 3.35]], 0.03, DARK); for (const s of [1, -1]) for (const y of [0.12, 0.5]) R.line([[s * y, 1.05], [s * y, 3.3]], 0.03, S('#8c9195')); R.rect(-bw, bw, 0.95, 1.1, S('#6d7276'));
  b.box(x0, xc - 0.12, -bw, bw, 0.95, 3.4, (p, n) => Math.abs(n[1]) > 0.5 ? D.uv(p[0], p[2]) : n[0] < -0.5 ? R.uv(p[1], p[2]) : swatch(S('#d2d5d7')));
  const dk = swatch(S('#2a2c2e')), gr = swatch(GREY);
  b.box(x0 + 0.1, xc, -0.45, 0.45, 0.6, 0.95, dk);
  for (const s of [1, -1]) { for (const z of [0.5, 0.72]) b.rod([wb[1] + 0.75, s * 1.05, z], [wb[0] - 0.95, s * 1.05, z], 0.05, gr); b.box(x1 - 0.12, x1 + 0.05, s * 1.25 - 0.1, s * 1.25 + 0.1, 1.55, 2.05, swatch(BLACK)); b.rod([x1 - 0.2, s * 1.05, 2.1], [x1, s * 1.25, 2.1], 0.04, swatch(BLACK)); }
  b.box(xc - 1.9, xc - 1.1, 0.5, 1.05, 0.45, 0.9, swatch(SILVER)); b.box(x0 + 0.02, x0 + 0.1, -1.05, 1.05, 0.5, 0.62, dk);
  const tl = swatch(TAILC);
  for (const s of [1, -1]) { b.box(x0, x0 + 0.08, s * 0.85 - 0.18, s * 0.85 + 0.18, 0.66, 0.8, tl); }
  for (const x of wb) b.wheel(x, r, hw, 0.28, STEEL);
  b.lamp(1, 0.72, 1.0, 0.5, 0.66, MAT.HEAD); b.lamp(-1, 0.68, 1.02, 0.67, 0.79, MAT.TAIL);
  return b.done(L, W, 3.4);
}
// スズキ キャリイ（DA16T）のような軽トラック: 3.395 x 1.475 x 1.765
function keiTruck() {
  const L = 3.395, W = 1.475, hw = W / 2, x1 = L / 2, x0 = -x1, xc = 0.25, b = new Body(), P = 58, r = 0.27, wb = [1.0, -0.905];
  const C = { L: new Art(xc - 0.05, x1, 0, 1.8, P, TINT), T: new Art(xc - 0.05, x1, -hw, hw, P, TINT), F: new Art(-hw, hw, 0, 1.8, P, TINT), B: new Art(-hw, hw, 0, 1.8, P, TINT) };
  C.L.rect(xc - 0.1, x1, 0, 0.3, DARK); C.L.poly([[xc + 0.12, 1.08], [x1 - 0.35, 1.03], [x1 - 0.62, 1.6], [xc + 0.12, 1.62]], BLACK); C.L.poly([[xc + 0.17, 1.12], [x1 - 0.44, 1.08], [x1 - 0.67, 1.56], [xc + 0.17, 1.58]], GLASS);
  C.L.line([[xc + 0.08, 0.42], [xc + 0.08, 1.66], [x1 - 0.66, 1.64]], 0.012, GAP); C.L.line([[x1 - 0.28, 0.98], [x1 - 0.28, 0.7]], 0.012, GAP); C.L.rect(xc + 0.16, xc + 0.32, 0.93, 0.965, BLACK); C.L.circ(wb[0], r, r * 1.2, BLACK);
  C.L.rect(x1 - 0.18, x1, 0.66, 0.9, S('#cfd6da', { g: 0.5 }), 0.03);
  const F = C.F, ws = [[x1 - 0.17, 0.62], [x1 - 0.62, 0.55]];
  C.T.poly([[ws[0][0], -ws[0][1]], [ws[0][0], ws[0][1]], [ws[1][0], ws[1][1]], [ws[1][0], -ws[1][1]]], GLASS);
  F.rect(-0.62, 0.62, 1.0, 1.64, GLASS, 0.05); F.rect(-0.45, 0.45, 0.72, 0.84, SILVER, 0.02); F.line([[-0.42, 0.78], [0.42, 0.78]], 0.03, BLACK); F.rect(-0.42, 0.42, 0.42, 0.56, BLACK, 0.02); for (const y of [-0.28, -0.14, 0, 0.14, 0.28]) F.line([[y, 0.42], [y, 0.56]], 0.02, TINT); F.rect(-hw, hw, 0, 0.28, DARK);
  F.rect(-0.6, -0.28, 0.3, 0.47, YELLOW); both(hw, s => { F.rect(s * 0.46, s * 0.72, 0.66, 0.9, S('#cfd6da', { g: 0.5 }), 0.03); F.circ(s * 0.57, 0.78, 0.075, LENS); });
  C.B.rect(-0.5, 0.5, 1.1, 1.52, GLASS, 0.04);
  const top = [[xc, 1.7], [0.6, 1.76], [x1 - 0.72, 1.7], [x1 - 0.58, 1.62], [x1 - 0.17, 1.02], [x1 - 0.05, 0.92], [x1, 0.7]];
  b.loft([xc, xc + 0.06, 0.6, 0.85, x1 - 0.7, x1 - 0.58, x1 - 0.45, x1 - 0.3, x1 - 0.17, x1 - 0.07, x1 - 0.02, x1].map(x => {
    const f = Math.max(0, (x - x1 + 0.3) / 0.3), w = hw * (1 - 0.13 * f ** 2.2), z = at(top, x), sh = Math.min(1.0, z - 0.06), t = z - sh - 0.06, in_ = 0.08 * t / 0.7;
    return [[x, 0, 0.26], [x, w - 0.06, 0.26], [x, w, 0.34], [x, w, 0.7 * sh + 0.1], [x, w - 0.02, sh], [x, w - 0.03 - in_ * 0.6, sh + t * 0.6], [x, w - 0.04 - in_, sh + t], [x, w - 0.14 - in_, z], [x, 0, z + 0.015]];
  }), views(C, 0.8));
  const p = swatch(TINT), e = swatch(GAP), dk = swatch(DARK), xb = xc - 0.06;
  b.box(x0, xb, -hw, hw, 0.62, 0.68, swatch(S('#bfc2c4', { t: 1 })));
  for (const s of [1, -1]) { b.box(x0, xb, Math.min(s * hw, s * (hw - 0.035)), Math.max(s * hw, s * (hw - 0.035)), 0.66, 0.95, p); b.box(x0, xb, Math.min(s * (hw + 0.004), s * (hw - 0.04)), Math.max(s * (hw + 0.004), s * (hw - 0.04)), 0.94, 0.965, e); for (const x of [x0 + 0.5, x0 + 1.2]) b.box(x, x + 0.03, Math.min(s * hw, s * (hw + 0.008)), Math.max(s * hw, s * (hw + 0.008)), 0.68, 0.94, e); }
  b.box(x0, x0 + 0.035, -hw, hw, 0.66, 0.95, p); b.box(xb - 0.03, xb, -hw + 0.03, hw - 0.03, 0.66, 1.05, p);
  for (const y of [-0.6, -0.2, 0.2, 0.6]) b.rod([xb - 0.02, y, 1.0], [xb - 0.02, y, 1.72], 0.03, p); b.rod([xb - 0.02, -0.62, 1.72], [xb - 0.02, 0.62, 1.72], 0.035, p);     // 鳥居
  b.box(x0 + 0.1, xc, -0.4, 0.4, 0.36, 0.62, dk); b.box(-0.35, 0.1, 0.35, 0.66, 0.32, 0.6, dk); b.box(x0, x0 + 0.05, -hw + 0.04, hw - 0.04, 0.46, 0.6, p);
  for (const s of [1, -1]) { b.box(x0 - 0.01, x0 + 0.02, s * 0.56 - 0.12, s * 0.56 + 0.12, 0.48, 0.58, swatch(TAILC)); b.box(x1 - 0.52, x1 - 0.42, s * 0.83 - 0.08, s * 0.83 + 0.08, 1.08, 1.26, p); b.rod([x1 - 0.46, s * 0.68, 1.1], [x1 - 0.46, s * 0.78, 1.14], 0.03, dk); }
  b.box(x0 - 0.012, x0, 0.12, 0.45, 0.3, 0.465, swatch(YELLOW));
  for (const x of wb) b.wheel(x, r, hw - 0.005, 0.15, STEEL);
  b.lamp(1, 0.49, 0.66, 0.7, 0.86, MAT.HEAD); b.lamp(-1, 0.45, 0.67, 0.485, 0.575, MAT.TAIL);
  return b.done(L, W, 1.765);
}

// ---------------------------------------------------------------- 電車
// 縦のぼかし（下 z0 から上 z1 へ、色を並べる）
const vg = (z0, z1, ...cs) => c => { const g = c.createLinearGradient(0, z0, 0, z1); cs.forEach((q, i) => g.addColorStop(i / (cs.length - 1), q)); return g; };
// 電車のガラス: 下は暗い車内、上は空が映って少し明るい青緑。blind: 下ろした日よけの下の端の z
const pane = (a, x0, x1, z0, z1, o = {}) => {
  a.rect(x0, x1, z0, z1, S(vg(z0, z1, '#141b1d', '#1d282a', '#33474a'), { g: 1, w: o.w ?? 1 }), o.r ?? 0.05);
  if (o.blind) a.rect(x0 + 0.03, x1 - 0.03, o.blind, z1 - 0.03, S(o.bc || '#8ea89f', { g: 0.35, w: (o.w ?? 1) * 0.55 }), 0.03);
};
// 前面を横に開いた図。角を回り込む窓も 1 枚の絵に描ける。横の座標は、前の真ん中から車体の面に沿った長さ（左が正）。
// hw 半分の幅、len 鼻の長さ、n 角の丸み（大きいほど四角い）。a(y): 真ん中から y の所の、面に沿った長さ、A0: 側面との境まで
function wrap(hw, len, n, K = 14) {
  const P = Array.from({ length: K + 1 }, (_, k) => { const t = k / K * Math.PI / 2; return [Math.sin(t) ** (2 / n), Math.max(0, Math.cos(t)) ** (2 / n)]; });
  const s = Array(K + 1).fill(0);
  for (let k = K - 1; k >= 0; k--) s[k] = s[k + 1] + Math.hypot((P[k][0] - P[k + 1][0]) * len, (P[k][1] - P[k + 1][1]) * hw);
  const pts = P.map((p, k) => [p[1] * hw, s[k]]).reverse();
  return { P, s, K, A0: s[0], a: y => Math.sign(y) * at(pts, Math.abs(y)) };
}
// 前面。sec: 側面の断面 [y, z]（下から上の真ん中へ）、xs: 側面との境の x、px(z): その高さの前の端の x。sx = -1 なら後ろ向きに付ける
function nose(b, sx, sec, xs, px, W, art, top) {
  const P = (i, k, s) => [sx * (xs + (px(sec[i][1]) - xs) * W.P[k][0]), sx * s * sec[i][0] * W.P[k][1], sec[i][1]];
  for (const s of [1, -1]) for (let i = 0; i + 1 < sec.length; i++) for (let k = 0; k < W.K; k++) {
    const q = [P(i, k, s), P(i, k + 1, s), P(i + 1, k + 1, s), P(i + 1, k, s)], m = q[0].map((_, j) => (q[0][j] + q[2][j]) / 2);
    const u = q[2].map((v, j) => v - q[0][j]), v = q[3].map((w, j) => w - q[1][j]), nz = Math.abs(u[0] * v[1] - u[1] * v[0]) / (Math.hypot(u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]) || 1);
    const low = i === 0, flat = top && nz > 0.8 && !low;
    const uv = low ? [0, 0, 0, 0].map(() => swatch(BLACK)) : flat ? q.map(p => top(p)) : [[k, i], [k + 1, i], [k + 1, i + 1], [k, i + 1]].map(([kk, ii]) => art.uv(s * W.s[kk], sec[ii][1]));
    const out = low ? [0, 0, -1] : [sx * 0.6, m[1] * 0.6, m[2] > 2.8 ? 1.2 : 0.01];
    b.quadUV(q, uv, out);
  }
}
// 円筒（前や後ろへ突き出す灯火など）。軸は x
function drum(b, x0, x1, y, z, r, side, face, k = 12) {
  const p = (i, x, q = r) => [x, y + q * Math.cos(i / k * 2 * Math.PI), z + q * Math.sin(i / k * 2 * Math.PI)], d = Math.sign(x1 - x0);
  for (let i = 0; i < k; i++) {
    b.quad(p(i, x0), p(i + 1, x0), p(i + 1, x1), p(i, x1), side, [0, Math.cos((i + 0.5) / k * 2 * Math.PI), Math.sin((i + 0.5) / k * 2 * Math.PI)]);
    b.quad(p(i, x1), p(i + 1, x1), p(i + 1, x1, r * 0.8), p(i, x1, r * 0.8), side, [d, 0, 0]); b.tri([x1 - d * 0.01, y, z], p(i, x1 - d * 0.01, r * 0.8), p(i + 1, x1 - d * 0.01, r * 0.8), face, [d, 0, 0]);
  }
}
// 面に沿った棒（点は [y, z]）。前（sx = 1）か後ろの面から off だけ浮かせる
function trace(b, sx, pts, d, uv, off = 0.03) {
  const q = pts.map(([y, z]) => [b.surf(y, z, sx) + sx * off, y, z]);
  for (let i = 0; i + 1 < q.length; i++) b.rod(q[i], q[i + 1], d, uv);
}
// 角の丸い箱（屋根の冷房など）
function dome(b, x0, x1, w, z0, h, uv, r = 0.3) {
  const e = Math.min(0.25, (x1 - x0) / 5);
  b.loft([[x0, 0.72, 0.1], [x0 + e * 0.4, 0.92, 0.04], [x0 + e, 1, 0], [x1 - e, 1, 0], [x1 - e * 0.4, 0.92, 0.04], [x1, 0.72, 0.1]].map(([x, k, n]) => section(w - n, z0, z0 + h * k, r, h * 0.55 * k, [], 0.02).map(([y, z]) => [x, y, z])), uv);
}
const RUST = S('#4a4037'), IRON = S('#38342f'), WHEELC = S('#5d5046');
const RAILW = (() => { const a = new Art(-1, 1, -1, 1, 24, S('#6e655b')); a.circ(0, 0, 0.88, S('#4c433b')); a.circ(0, 0, 0.72, WHEELC); a.circ(0, 0, 0.36, S('#39322d')); a.circ(0, 0, 0.2, S('#6b6057')); return a; })();
const SPRING = (() => { const a = new Art(0, 1, 0, 1, 24, S('#231f1c')); for (let z = 0.08; z < 1; z += 0.2) a.line([[0, z], [1, z + 0.1]], 0.09, S('#6a5e52')); return a; })();
// 台車（車輪の半径 r、軸の間 2a、わくの外の面 y）
function bogie(b, x, a, r, y = 1.02, col = RUST) {
  const g = swatch(col), d = swatch(IRON), sp = (p, n) => SPRING.uv(((p[0] + p[1]) * 4 % 1 + 1) % 1, (p[2] * 4 % 1 + 1) % 1);
  for (const s of [1, -1]) {
    const Y = (p, q) => [Math.min(s * p, s * q), Math.max(s * p, s * q)];
    b.box(x - a * 0.62, x + a * 0.62, ...Y(y - 0.14, y), r * 0.92, r * 1.36, g);
    for (const w of [-1, 1]) {
      const p = x + w * a * 0.6, q = x + w * (a + 0.34);
      b.box(Math.min(p, q), Math.max(p, q), ...Y(y - 0.14, y), r * 1.42, r * 1.72, g);
      b.box(x + w * a - 0.15, x + w * a + 0.15, ...Y(y - 0.06, y + 0.07), r * 0.68, r * 1.3, d);
      for (const e of [-0.25, 0.25]) b.box(x + w * a + e - 0.07, x + w * a + e + 0.07, ...Y(y - 0.1, y + 0.04), r * 0.8, r * 1.45, SPRINGUV);
    }
    b.box(x - 0.27, x + 0.27, ...Y(y - 0.2, y + 0.06), r * 1.36, r * 2.05, d); b.rod([x - a * 0.5, s * (y + 0.05), r * 1.25], [x + 0.1, s * (y + 0.05), r * 1.8], 0.07, g);
  }
  b.box(x - 0.45, x + 0.45, -y + 0.15, y - 0.15, r * 0.7, r * 2.0, d);
  for (const w of [-a, a]) { b.wheel(x + w, r, 0.8, 0.13, RAILW, 20); b.rod([x + w, -0.75, r], [x + w, 0.75, r], 0.16, d); }
}
const SPRINGUV = (p) => SPRING.uv(((p[0] * 5) % 1 + 1) % 1, ((p[2] * 3) % 1 + 1) % 1);
// 床下の機器の絵。items: [前後の始まり, 終わり, 種類]。箱の側面に貼る
function under(b, list, y, z0, z1, base, col) {
  const lo = Math.min(...list.map(q => q[0])), hi = Math.max(...list.map(q => q[1])), a = new Art(lo, hi, z0, z1, 48, S('#1d1b19')), dk = swatch(S('#1f1d1b'));
  list.forEach(([p, q, k, zl = z0], i) => {
    const c = S(col[i % col.length]), e = S('#24211f');
    a.rect(p, q, zl, z1, c);
    if (k === 'louver') { a.rect(p + 0.08, q - 0.08, zl + 0.08, z1 - 0.1, e); for (let z = zl + 0.12; z < z1 - 0.12; z += 0.06) a.line([[p + 0.1, z], [q - 0.1, z]], 0.02, c); }
    else if (k === 'tank') { a.rect(p, q, zl, z1, S('#26231f')); a.rect(p + 0.04, q - 0.04, zl + 0.04, z1 - 0.12, S(vg(zl, z1, '#2b2723', col[0], '#3a342e')), 0.18); for (const x of [p + 0.3, q - 0.3]) a.line([[x, zl], [x, z1]], 0.05, S('#2b2622')); }
    else if (k === 'grille') { a.rect(p + 0.06, q - 0.06, zl + 0.05, z1 - 0.06, e); a.paint(S('#77706a'), t => { t.lineWidth = 0.02; for (let r = 0.06; r < (z1 - zl) / 2; r += 0.07) { t.moveTo((p + q) / 2 + r, (zl + z1) / 2); t.arc((p + q) / 2, (zl + z1) / 2, r, 0, 7); } t.stroke(); }); }
    else for (let x = p + 0.03; x < q - 0.2; x += 0.62) { a.paint(e, t => { t.lineWidth = 0.02; t.roundRect(x, zl + 0.05, Math.min(0.58, q - x - 0.03), z1 - zl - 0.12, 0.02); t.stroke(); }); a.rect(x + 0.22, x + 0.32, zl + 0.2, zl + 0.24, e); }
    b.box(p + 0.02, q - 0.02, -y, y, zl, z1, (P, n) => Math.abs(n[1]) > 0.5 ? a.uv(P[0], P[2]) : dk);
  });
  b.box(lo, hi, -0.7, 0.7, z0 + 0.12, base, dk);
}
// 1 本腕のパンタグラフ。z: 台の下の高さ、up: 台から舟までの高さ
function pantograph(b, x, z, up = 1.2) {
  const g = swatch(S('#3d3f41')), l = swatch(S('#6b6e70')), i = swatch(S('#7d5a4a'));
  for (const s of [1, -1]) { b.box(x - 0.7, x + 0.7, Math.min(s * 0.5, s * 0.58), Math.max(s * 0.5, s * 0.58), z + 0.18, z + 0.25, g); for (const e of [-0.6, 0.6]) b.box(x + e - 0.06, x + e + 0.06, s * 0.54 - 0.06, s * 0.54 + 0.06, z, z + 0.18, i); }
  for (const e of [-0.6, 0.5]) b.box(x + e - 0.05, x + e + 0.05, -0.58, 0.58, z + 0.17, z + 0.26, g);
  const k = [x - 0.75, 0, z + 0.25 + up * 0.45], h = [x + 0.35, 0, z + 0.25 + up];
  b.rod([x + 0.45, 0, z + 0.3], k, 0.11, g); b.rod([x + 0.25, 0.12, z + 0.24], [k[0] + 0.12, 0.05, k[2] - 0.06], 0.035, l);
  for (const s of [1, -1]) b.rod([k[0], s * 0.04, k[2]], [h[0], s * 0.3, h[2] - 0.08], 0.05, g); b.rod([h[0], -0.42, h[2] - 0.08], [h[0], 0.42, h[2] - 0.08], 0.05, g);
  for (const e of [-0.14, 0.14]) { b.rod([h[0] + e, -0.55, h[2]], [h[0] + e, 0.55, h[2]], 0.055, l); for (const s of [1, -1]) b.rod([h[0] + e, s * 0.55, h[2]], [h[0] + e * 0.6, s * 0.86, h[2] - 0.16], 0.04, g); }
}
const curve = p => z => soft(p, z, 0.05);
const ends = (rows, sec) => rows.map(([x, n]) => sec.map(([y, z]) => [x, Math.max(0, y - n), z]));

// 万葉線 MLRV1000 形（アイトラム）の 1 車体（前 +x が運転台、後ろがつなぎ目）。長さ 9.2 m（車体 8.74 m と、つなぎ目の半分）、幅 2.4 m。
// 側面の上はすぼまった赤い覆いで、屋根はその内側のくぼみ（黒っぽい機器）。右側はつなぎ目のとなり、左側は運転台のとなりに両開きの扉
function aitram(pan) {
  const L = 9.2, x1 = L / 2, x0 = -x1, xj = x0 + 0.46, LEN = 1.5, xs = x1 - LEN, hw = 1.2, H = 3.5, b = new Body(), P = 60, W = wrap(hw, LEN - 0.1, 2.6, 16), a = W.a, A0 = W.A0;
  const RED = S('#d62f2c'), DR = S('#a02220'), WHT = S('#f4f2ee'), BAND = S('#2f3336'), BLK = S('#121517', { g: 0.8 });
  const A = { L: new Art(x0, x1, 0, H, P, RED), R: new Art(x0, x1, 0, H, P, RED), T: new Art(x0, x1, -hw, hw, 40, S('#2e2c29')), F: new Art(-A0, A0, 0, H, 72, RED), B: new Art(-hw, hw, 0, H, 16, S('#3a3c3e')) };
  for (const [k, s] of [['L', A.L], ['R', A.R]]) {
    const fl = k === 'L', e = xs - 0.1;
    for (const z of [2.86, 3.02, 3.2]) s.line([[xj, z], [xs, z]], 0.018, DR); for (let x = xj + 1.1; x < xs; x += 1.25) s.line([[x, 2.86], [x, 3.4]], 0.014, DR);
    s.rect(xj, e, 1.02, 2.6, BAND, 0.03);
    const dx = fl ? e - 0.72 : xj + 1.02, w0 = fl ? xj + 0.36 : dx + 0.7, w1 = fl ? dx - 0.7 : e - 0.06, w = (w1 - w0) / 3;
    for (let i = 0; i < 3; i++) { const p = w0 + i * w; pane(s, p + 0.05, p + w - 0.05, 1.08, 2.52, { blind: [1.3, 1.95, 0][(i + (fl ? 1 : 0)) % 3] }); s.line([[p, 1.05], [p, 2.56]], 0.05, S('#171a1c')); }
    // 扉: 黒いわくに、下までガラスの 2 枚
    s.rect(dx - 0.66, dx + 0.66, 0.26, 2.64, S('#1b1e20'), 0.03);
    for (const g of [-1, 1]) { const p = dx + (g < 0 ? -0.59 : 0.05); pane(s, p, p + 0.54, 1.02, 2.5, { r: 0.03 }); pane(s, p, p + 0.54, 0.36, 0.96, { r: 0.03 }); }
    s.line([[dx, 0.26], [dx, 2.62]], 0.03, S('#0d0f10'));
    s.text('Manyosen Light Rail Vehicle   Low Floor Tram', (xj + xs) / 2, 2.735, 0.17, WHT, fl); s.text('高 岡 市 ・ 射 水 市', fl ? xj + 1.6 : dx + 1.5, 0.84, 0.1, WHT, fl); s.text('Takaoka City - Imizu City', fl ? xj + 1.6 : dx + 1.5, 0.7, 0.085, WHT, fl);
    s.rect(x0, x1, 0, 0.26, S('#4c4e50')); s.line([[e + 0.04, 0.26], [e + 0.04, 3.3]], 0.016, DR); s.line([[dx + 0.95, 0.4], [e, 0.4]], 0.012, DR);
  }
  const F = A.F, k = y => a(y), pol = (p, st) => { F.poly(p.map(([y, z]) => [k(y), z]), st); };
  // 前の窓から横の窓まで続く黒。真ん中は上へ、横は後ろへ下がる
  F.poly([[-A0 + 0.1, 1.16], [A0 - 0.1, 1.16], [A0 - 0.16, 2.3], [A0 - 0.36, 2.62], [k(1.02), 2.92], [k(0.8), 3.03], [0, 3.07], [-k(0.8), 3.03], [-k(1.02), 2.92], [-A0 + 0.36, 2.62], [-A0 + 0.16, 2.3]], BLK);
  F.paint(S(vg(1.22, 2.6, '#1f2b2d', '#34484a', '#4b6466', '#3a5052'), { g: 1 }), c => { c.roundRect(-k(0.9), 1.24, 2 * k(0.9), 1.32, 0.07); c.fill(); });
  F.rect(-k(0.84), k(0.84), 2.12, 2.52, S('#93b3a6', { g: 0.4 }), 0.03);                                                     // 日よけ
  F.wave([[-k(0.88), 1.42], [0, 1.6], [k(0.88), 1.42]], [[-k(0.88), 1.26], [0, 1.26], [k(0.88), 1.26]], S('#20292b', { g: 0.8 }));   // 運転台
  F.rect(-0.16, 0.16, 1.5, 1.98, S('#253033', { g: 0.8 }), 0.1); F.rect(-0.5, -0.36, 1.5, 2.1, S('#5d7475', { g: 0.8 }));
  F.rect(-0.62, 0.62, 2.64, 2.88, S('#1d1512')); F.text('高岡駅', 0, 2.76, 0.17, S('#ff8c26', { w: 1 })); F.text('Manyosen Light Rail Vehicle   Low Floor Tram', 0, 2.965, 0.085, WHT);
  both(hw, s => {
    F.poly([[s * (k(1.02) + 0.14), 1.24], [s * (A0 - 0.2), 1.24], [s * (A0 - 0.25), 2.25], [s * (A0 - 0.44), 2.52], [s * (k(1.02) + 0.05), 2.62]], S(vg(1.24, 2.6, '#1b2527', '#2f4244', '#45595b'), { g: 1 }));   // 横の窓
    // 灯火: 内側へ下がる大きな四角
    pol([[s * 1.09, 1.15], [s * 0.6, 1.15], [s * 0.35, 0.71], [s * 1.07, 0.84]], S('#121416')); pol([[s * 1.07, 1.12], [s * 0.63, 1.12], [s * 0.42, 0.76], [s * 1.05, 0.88]], S('#a39c8d'));
    pol([[s * 1.02, 1.09], [s * 0.7, 1.09], [s * 0.68, 1.01], [s * 1.02, 1.01]], S('#d8492f')); F.circ(k(s * 0.63), 0.89, 0.085, S('#6d675c')); F.circ(k(s * 0.86), 0.925, 0.085, S('#6d675c')); F.circ(k(s * 0.63), 0.89, 0.065, S('#fff3cf')); F.circ(k(s * 0.86), 0.925, 0.065, S('#fff3cf'));
  });
  pol([[-0.62, 1.18], [0.62, 1.18], [0.4, 0.74], [0.2, 0.68], [-0.2, 0.68], [-0.4, 0.74]], S('#1b1e21')); for (const y of [-0.075, 0, 0.075]) F.line([[y, 0.84], [y, 0.97]], 0.035, WHT); F.line([[-0.075, 0.97], [0, 0.88], [0.075, 0.97]], 0.025, WHT);
  F.paint(DR, c => { c.lineWidth = 0.014; c.roundRect(-0.36, 0.38, 0.72, 0.26, 0.04); c.stroke(); }); F.line([[-A0, 0.36], [-k(1.0), 0.33], [0, 0.27], [k(1.0), 0.33], [A0, 0.36]], 0.02, DR); both(hw, s => { F.line([[s * k(1.09), 0.2], [s * k(1.09), 1.14]], 0.014, DR); }); F.rect(-A0, A0, 0, 0.14, S('#6d1816'));
  // 屋根のくぼみの機器
  const T = A.T, bx = (p, q, w, c) => { T.rect(p, q, -w, w, S('#1b1a18'), 0.03); T.rect(p + 0.03, q - 0.03, -w + 0.03, w - 0.03, c, 0.03); for (let x = p + 0.5; x < q - 0.2; x += 0.5) T.line([[x, -w + 0.05], [x, w - 0.05]], 0.02, S('#3b3834')); T.line([[p + 0.05, 0], [q - 0.05, 0]], 0.02, S('#3b3834')); };
  bx(xj + 0.3, xj + 2.5, 0.72, pan ? S('#857d6f') : S('#a3a9ac')); bx(xj + 2.75, xj + 3.6, 0.6, S('#57534c')); bx(xs - 2.1, xs - 0.35, 0.74, pan ? S('#3a3733') : S('#8c8779'));
  const low = [[0, 0.16], [1.1, 0.16], [1.18, 0.3], [1.2, 0.7], [1.2, 1.16], [1.2, 1.7], [1.2, 2.2], [1.2, 2.6], [1.17, 2.8], [1.11, 3.0], [1.03, 3.2], [0.97, 3.34]];
  b.loft([[xj, 0], ...span(xj + 0.4, xs, 6).map(x => [x, 0])].map(([x]) => [...low, [0.92, 3.4], [0.86, 3.38], [0.84, 3.2], [0, 3.2]].map(([y, z]) => [x, y, z])), views(A));
  const px = curve([[0.14, x1 - 0.16], [0.36, x1 - 0.03], [0.7, x1], [1.15, x1 - 0.05], [2.0, x1 - 0.17], [2.6, x1 - 0.31], [3.0, x1 - 0.45], [3.2, x1 - 0.62], [3.35, x1 - 0.86], [3.45, x1 - 1.2]]);
  nose(b, 1, [...low, [0.88, 3.41], [0.7, 3.44], [0.4, 3.46], [0, 3.47]], xs, px, W, F, () => swatch(RED));
  b.box(xs - 0.04, xs, -0.88, 0.88, 3.15, 3.44, swatch(RED));
  const tp = c => (p, n) => n[2] > 0.5 ? T.uv(p[0], p[1]) : swatch(c);
  b.box(xj + 0.3, xj + 2.5, -0.72, 0.72, 3.2, 3.47, tp(S('#5f594f'))); b.box(xj + 2.75, xj + 3.6, -0.6, 0.6, 3.2, 3.42, tp(S('#45413b'))); b.box(xs - 2.1, xs - 0.35, -0.74, 0.74, 3.2, pan ? 3.36 : 3.47, tp(S('#4c4841')));
  if (pan) pantograph(b, xs - 1.2, 3.34, 1.35);
  // つなぎ目のほろ（明るい灰色のひだ）
  const fold = [swatch(S('#b0a99c')), swatch(S('#6f695f'))];
  for (let i = 0; i < 6; i++) { const p = x0 + i * 0.0767, q = p + 0.0767, w = [1.16, 1.06]; const r = (x, h) => low.slice(0, -1).concat([[1.0, 3.32], [0.7, 3.4], [0, 3.42]]).map(([y, z]) => [x, Math.min(y, h), z]); b.loft([r(p, w[i % 2]), r(q, w[(i + 1) % 2])], (P, n) => fold[Math.abs(P[1]) > 1.1 || Math.abs(n[0]) < 0.4 ? 0 : 1]); }
  const bk = swatch(BLACK);
  for (const s of [1, -1]) { b.rod([xs + 0.32, s * 1.14, 2.62], [xs + 0.44, s * 1.36, 2.6], 0.1, bk); }
  trace(b, 1, [[-0.12, 1.2], [0.42, 1.95]], 0.03, bk); trace(b, 1, [[-0.02, 1.2], [0.42, 1.98]], 0.02, bk);
  b.box(x1 - 3.7, x1 - 1.7, -1.02, 1.02, 0.08, 0.2, bk); for (const w of [x1 - 3.5, x1 - 1.9]) b.wheel(w, 0.3, 0.95, 0.12, RAILW, 14);
  b.lamp(1, 0.55, 0.98, 0.84, 0.97, MAT.HEAD); b.lamp(1, 0.7, 0.98, 1.02, 1.08, MAT.TAIL);
  return b.done(L, 2.4, 3.55);
}
// キハ 40 形 2000 番台（氷見線・城端線）: 21.3 x 2.9 m。朱色 1 色で、両端に運転台。角を回り込む高い位置の前の窓、黒いゴムのわくの
// 貫通扉、おでこの行き先の箱、丸く突き出た前灯。t は車体の端からの長さ
function kiha() {
  const L = 21.3, x1 = L / 2 - 0.35, x0 = -x1, LEN = 0.42, xs = x1 - LEN, hw = 1.45, H = 3.75, b = new Body(), P = 56, W = wrap(hw, LEN, 3.4, 14), A0 = W.A0, k = y => W.a(y);
  const R = S('#d9492f'), D = S('#9c301f'), RF = S('#7d7b77'), FR = S('#8d8f88'), BK = S('#141516');
  const A = { L: new Art(x0, x1, 0.86, H, P, R), R: new Art(x0, x1, 0.86, H, P, R), T: new Art(x0, x1, -hw, hw, 30, RF), F: new Art(-A0, A0, 0.95, H, 80, R) };
  for (const s of [A.L, A.R]) {
    s.rect(x0, x1, 3.36, H + 0.1, RF); s.line([[x0, 3.35], [x1, 3.35]], 0.05, S('#5b4a42')); s.line([[x0, 1.0], [x1, 1.0]], 0.02, S('#b23d28'));
    for (const e of [1, -1]) {
      const X = t => e * (x1 - t), box = (p, q, z0, z1, st, r) => s.rect(X(p), X(q), z0, z1, st, r);
      const glass = (p, q, z0, z1, rr) => { box(p - 0.035, q + 0.035, z0 - 0.035, z1 + 0.035, BK, rr); pane(s, ...[X(p), X(q)].sort((m, n) => m - n), z0, z1, { r: rr - 0.02 }); }, SI = S('#a3a099');
      glass(0.49, 0.63, 2.56, 3.12, 0.08);                                                                                                            // 運転台のすぐ後ろの細い窓
      // 乗務員の扉: 細く、下の端は車体の下より高い。上半分はほとんど窓、その下に取っ手のくぼみ
      box(0.73, 1.25, 1.18, 3.08, D, 0.03); box(0.765, 1.215, 1.24, 3.05, R, 0.02); glass(0.86, 1.13, 2.2, 2.95, 0.05); box(0.8, 0.92, 1.76, 1.98, S('#5a1f15'), 0.02); s.line([[X(0.81), 1.88], [X(0.93), 1.88]], 0.03, S('#d8d6cf')); box(0.76, 1.22, 1.17, 1.235, SI);
      // 乗客の扉: 1 枚の引き戸。縦に長い角の丸い窓と、そのすぐ下の銀色の細い帯。下の端は車体より低い
      box(1.5, 2.47, 0.86, 3.1, D, 0.03); box(1.55, 2.42, 0.86, 3.06, R, 0.02); glass(1.68, 2.25, 2.1, 2.94, 0.075); s.line([[X(1.57), 1.92], [X(2.4), 1.92]], 0.045, S('#6b2a1d')); s.line([[X(1.57), 1.925], [X(2.4), 1.925]], 0.025, SI);
      s.line([[X(1.565), 0.9], [X(1.565), 3.04]], 0.02, S('#4a1a12')); box(2.28, 2.36, 1.62, 1.72, S('#7d2c1e'), 0.02); box(2.58, 2.68, 1.98, 2.14, S('#e6ddd0')); box(2.58, 2.68, 1.62, 1.8, S('#c23f29')); box(2.3, 2.7, 3.12, 3.15, D);
    }
    const win = (t, w) => { const x = x1 - t; s.rect(x - w / 2, x + w / 2, 1.955, 2.895, S('#6d6f69'), 0.05); s.rect(x - w / 2 + 0.02, x + w / 2 - 0.02, 1.975, 2.875, FR, 0.05); pane(s, x - w / 2 + 0.06, x + w / 2 - 0.06, 2.015, 2.415, { r: 0.02 }); pane(s, x - w / 2 + 0.06, x + w / 2 - 0.06, 2.465, 2.835, { r: 0.02, blind: w > 0.6 && (t * 7 % 3 | 0) === 1 ? 2.6 : 0 }); };
    s.rect(x1 - 3.98, x1 - 3.42, 2.64, 2.96, BK, 0.1); s.rect(x1 - 3.945, x1 - 3.455, 2.675, 2.925, S('#c9cec6', { w: 0.6 }), 0.08);   // トイレの小窓
    for (const t of [5.07, 7.34, 8.85, 10.33, 11.85, 13.35, 14.85]) win(t, 0.98); win(6.22, 0.5); win(16.0, 0.5); win(17.2, 0.5);
    s.text('キハ40 2136', x1 - 8.1, 1.36, 0.1, S('#f2ece2'), s === A.L, ''); for (const t of [4.4, 12.6]) s.paint(D, c => { c.lineWidth = 0.012; c.strokeRect(x1 - t - 0.35, 1.12, 0.7, 0.42); });
  }
  const F = A.F;
  both(hw, s => {
    const y0 = k(0.56), yq = k(1.27), y2 = A0 - 0.12, rc = (p, q, z0, z1, st, r) => F.rect(s * p, s * q, z0, z1, st, r);
    rc(y0 - 0.03, y2 + 0.02, 2.53, 3.18, BK, 0.07); rc(y0, yq - 0.02, 2.56, 3.15, S(vg(2.56, 3.15, '#1a2224', '#2b3a3c', '#465a5b'), { g: 1 }), 0.05); rc(yq + 0.02, y2 - 0.01, 2.56, 3.15, S(vg(2.56, 3.15, '#1a2224', '#2b3a3c', '#465a5b'), { g: 1 }), 0.05);
    F.line([[s * yq, 2.55], [s * yq, 3.16]], 0.03, S('#b9bbb4')); 
    F.line([[s * k(0.62), 2.2], [s * k(1.2), 2.2]], 0.01, D);
  });
  F.rect(k(-0.95), k(-0.62), 2.6, 2.72, S('#4d6b5c')); F.text('ワンマン', k(-0.785), 2.66, 0.085, S('#d9efe2'));
  for (const [i, t] of ['形式 キハ40', '自重 37.41', '換算 積 4.5', '　　空 3.5'].entries()) F.text(t, k(-0.86), 2.14 - i * 0.07, 0.055, S('#f0e6da'));
  F.rect(k(-1.02), k(-0.7), 1.12, 1.68, S('#4a1b13')); F.rect(k(-0.97), k(-0.76), 1.4, 1.6, S('#b23b27'), 0.05); F.rect(k(0.66), k(1.05), 1.12, 1.4, S('#2c1512')); for (const y of [0.76, 0.94]) F.circ(k(y), 1.26, 0.075, S('#6b2418'));
  F.rect(-0.53, 0.53, 0.98, 3.21, S('#1b1b1a'), 0.12); F.rect(-0.45, 0.45, 1.04, 3.12, S('#4c1f17'), 0.08); F.rect(-0.38, 0.38, 1.04, 3.05, S('#c9432c'), 0.03); F.rect(-0.27, 0.27, 2.38, 3.0, BK, 0.09); F.rect(-0.235, 0.235, 2.415, 2.965, S(vg(2.4, 3, '#1f2a2c', '#40575a'), { g: 1 }), 0.07);
  F.poly([[-0.32, 1.12], [0.32, 1.12], [0.26, 1.38], [0.12, 1.46], [-0.12, 1.46], [-0.26, 1.38]], S('#b03823')); F.text('キハ40 2136', 0, 1.29, 0.085, S('#efe6da')); F.rect(-0.35, -0.25, 2.03, 2.08, S('#d6d2c6'));
  F.rect(-0.37, 0.37, 3.3, 3.6, D, 0.04); F.rect(-0.34, 0.34, 3.33, 3.57, S('#1c2224', { g: 0.3 }), 0.03); F.text('氷 見', 0, 3.455, 0.17, S('#dfe9ea', { w: 1 }));
  A.B = A.F;
  const T = A.T; for (let x = x0 + 0.5; x < x1; x += 1.6) T.line([[x, -hw], [x, hw]], 0.02, S('#6b6965')); T.paint(S(c => { const g = c.createLinearGradient(0, -hw, 0, hw); ['#6d6a65', '#86847f', '#908e88', '#86847f', '#6d6a65'].forEach((q, i) => g.addColorStop(i / 4, q)); return g; }), c => { c.globalAlpha = 0.7; c.rect(x0, -hw, x1 - x0, 2 * hw); c.fill(); });
  T.circ(x1 - 6.3, 0.3, 0.75, S('#4d4a46'), 0.5); T.circ(x1 - 6.0, 0.35, 0.4, S('#2b2927'), 0.28);                                                       // 排気のすす
  // 断面: 幅を広げた車体。窓の下から内へ曲がり、床の高さでは片側 12 cm 細い
  const sec = [[0, 0.98], [1.29, 0.98], [1.324, 1.0], [1.345, 1.12], [1.352, 1.17], [1.353, 1.18], [1.387, 1.43], [1.42, 1.72], [1.441, 1.98], [1.45, 2.2], [1.45, 2.6], [1.448, 2.95], [1.445, 3.06], [1.4445, 3.07], [1.43, 3.16], [1.39, 3.26], [1.27, 3.38], [1.06, 3.49], [0.78, 3.57], [0.4, 3.63], [0, 3.65]];
  // 扉の所は車体の面より奥: [前からの長さ, その奥行き, 下の高さ]
  const wall = (x, d, z0) => sec.map(([y, z]) => [x, z > z0 && z < 3.065 ? y - d : y, z]), half = [];
  for (const [t, d, z0] of [[0.745, 0, 0], [0.755, 0.025, 1.175], [1.225, 0.025, 1.175], [1.235, 0, 0], [1.53, 0, 0], [1.54, 0.045, 0.99], [2.43, 0.045, 0.99], [2.44, 0, 0]]) half.push([x1 - t, d, z0]);
  const rows = [[xs, 0, 0], ...half, [0, 0, 0], ...half.map(([x, d, z0]) => [-x, d, z0]).reverse(), [-xs, 0, 0]].reverse().map(q => wall(...q));
  b.loft(rows, (p, n) => n[2] < -0.7 && p[2] < 1.01 ? swatch(BLACK) : n[2] > 0.62 && p[2] > 3.2 ? T.uv(p[0], p[1]) : (p[1] > 0 ? A.L : A.R).uv(p[0], p[2]));
  const px = curve([[0.95, x1], [3.2, x1], [3.36, x1 - 0.02], [3.5, x1 - 0.08], [3.6, x1 - 0.2], [3.65, xs]]), dk = swatch(S('#1c1b1a')), rub = swatch(S('#191919')), red = swatch(R), sil = swatch(S('#b5b3ab')), rust = swatch(S('#5a4b3f')), gry = swatch(S('#a7a197'));
  for (const s of [1, -1]) {
    const q = (p, r) => [Math.min(s * p, s * r), Math.max(s * p, s * r)];
    nose(b, s, sec, xs, px, W, F, () => swatch(R));
    b.box(...q(x1 - 0.62, x1 + 0.015), -0.46, 0.46, 3.18, 3.67, (p, n) => n[0] * s > 0.5 ? F.uv(s * p[1], p[2]) : red);                                             // おでこの箱
    // 貫通扉のゴムのわく、手すり、灯火
    for (const [p, r] of [[[-0.49, 1.1], [-0.49, 3.08]], [[0.49, 1.1], [0.49, 3.08]], [[-0.4, 3.17], [0.4, 3.17]], [[-0.4, 1.02], [0.4, 1.02]], [[-0.49, 3.08], [-0.4, 3.17]], [[0.49, 3.08], [0.4, 3.17]], [[-0.49, 1.1], [-0.4, 1.02]], [[0.49, 1.1], [0.4, 1.02]]]) trace(b, s, [p, r], 0.1, rub, 0.05);
    for (const e of [1, -1]) {
      trace(b, s, [[e * 0.62, 2.44], [e * 1.22, 2.44]], 0.03, swatch(D), 0.05); trace(b, s, [[e * 0.8, 2.52], [e * 1.02, 2.95]], 0.025, rub, 0.03);
      drum(b, s * (x1 - 0.3), s * (x1 + 0.05), e * 0.98, 3.4, 0.145, sil, swatch(LENS), 16); const f1 = b.surf(e * 1.16, 1.95, s), f2 = b.surf(e * 1.16, 1.55, s);
      drum(b, f1 - s * 0.1, f1 + s * 0.055, e * 1.16, 1.95, 0.095, red, swatch(S('#5d1420')), 14); drum(b, f2 - s * 0.1, f2 + s * 0.025, e * 1.16, 1.55, 0.115, red, swatch(S('#b43c27')), 14);
      // 前の下のわくと排雪板
      b.box(...q(x1 - 0.32, x1 - 0.12), Math.min(e * 1.09, e * 1.3), Math.max(e * 1.09, e * 1.3), 0.32, 0.98, gry);
      b.rod([s * (x1 + 0.05), e * 0.32, 0.9], [s * (x1 + 0.1), e * 0.5, 0.5], 0.045, rub); b.rod([s * (x1 + 0.1), e * 0.5, 0.5], [s * (x1 - 0.05), e * 0.85, 0.45], 0.045, rub);
    }
    b.box(...q(x1 - 0.45, x1 - 0.08), -1.3, 1.3, 0.3, 0.4, gry); b.quad([s * (x1 - 0.1), -1.22, 0.3], [s * (x1 - 0.1), 1.22, 0.3], [s * (x1 - 0.28), 1.16, 0.06], [s * (x1 - 0.28), -1.16, 0.06], gry, [s, 0, 0]);
    b.box(...q(x1 - 0.5, x1 - 0.45), -1.24, 1.24, 0.35, 0.98, dk); b.box(...q(x1 - 0.4, x1 + 0.22), -0.13, 0.13, 0.72, 0.96, rust); b.box(...q(x1 + 0.12, x1 + 0.34), -0.17, 0.17, 0.7, 1.0, rust); b.box(...q(x1 - 0.1, x1 + 0.06), 0.62, 0.9, 0.62, 0.9, rust);
    for (const e of [1, -1]) {                                                                                                                   // 乗客の扉の足元: 車体の下の端より 9 cm 下がる
      const v = (t, y, zz) => [s * (x1 - t), e * y, zz], sill = swatch(S('#a3a099'));
      b.quad(v(1.42, 1.32, 1.0), v(2.62, 1.32, 1.0), v(2.52, 1.312, 0.89), v(1.5, 1.312, 0.89), red, [0, e, 0]); b.quad(v(1.5, 1.312, 0.89), v(2.52, 1.312, 0.89), v(2.52, 1.1, 0.89), v(1.5, 1.1, 0.89), dk, [0, 0, -1]);
      b.quad(v(1.42, 1.32, 1.0), v(1.5, 1.312, 0.89), v(1.5, 1.1, 0.89), v(1.42, 1.1, 1.0), red, [s, 0, 0]); b.quad(v(2.62, 1.32, 1.0), v(2.52, 1.312, 0.89), v(2.52, 1.1, 0.89), v(2.62, 1.1, 1.0), red, [-s, 0, 0]);
      b.box(...q(x1 - 2.42, x1 - 1.55), Math.min(e * 1.26, e * 1.33), Math.max(e * 1.26, e * 1.33), 0.955, 0.985, sill); b.box(...q(x1 - 1.22, x1 - 0.76), Math.min(e * 1.3, e * 1.355), Math.max(e * 1.3, e * 1.355), 1.165, 1.19, sill);
      for (const t of [0.71, 1.27]) b.rod(v(t, 1.40, 1.35), v(t, 1.475, 2.15), 0.028, swatch(S('#a5341f')));                              // 乗務員の扉の両わきの手すり
    }
    bogie(b, s * 7.3, 1.05, 0.43);
  }
  // 屋根: 前寄りの大きい冷房、真ん中の白い機器、通風器、排気の筒
  const ac = swatch(S('#a2a3a0')), wh = swatch(S('#d3d0c6'));
  dome(b, x1 - 4.9, x1 - 2.5, 0.68, 3.5, 0.52, ac, 0.3); dome(b, -2.6, -0.4, 0.85, 3.52, 0.3, wh, 0.12); for (const x of [-2.2, -1.5, -0.8]) b.box(x - 0.18, x + 0.18, -0.5, 0.5, 3.83, 3.86, swatch(S('#7a3b2e')));
  dome(b, x0 + 2.4, x0 + 3.7, 0.6, 3.5, 0.45, swatch(S('#55504b')), 0.2); b.rod([x1 - 2.0, 0.5, 3.5], [x1 - 2.0, 0.5, 3.98], 0.12, ac); b.box(x1 - 6.5, x1 - 6.1, 0.2, 0.42, 3.55, 3.78, dk);
  under(b, [[-5.3, -4.2, 'panel', 0.4], [-4.1, -2.7, 'tank', 0.45], [-2.5, -0.9, 'louver', 0.35], [-0.8, 0.9, 'grille', 0.32], [1.0, 2.3, 'panel', 0.42], [2.4, 3.7, 'tank', 0.5], [3.8, 5.3, 'louver', 0.38]], 1.3, 0.3, 1.0, 0.98, ['#6a5f53', '#5b5147', '#736a5d', '#4f463d']);
  for (const s of [1, -1]) { b.lamp(s, 0.88, 1.08, 3.31, 3.49, MAT.HEAD); b.lamp(s, 1.09, 1.23, 1.88, 2.02, MAT.TAIL); }
  return b.done(L, 2.9, 3.95);
}
// 521 系（あいの風とやま鉄道、0 番台）の 1 両（前 +x に運転台）: 20.1 x 2.95 x 3.69 m。前は暗い灰色で、角を回り込む大きなガラスと貫通扉。
// 側面は銀色に、海側は青、山側は緑の、下へうすれる大きな葉の形の波。left: 左側の波の色（右側はもう一方）
function e521(pan, left) {
  const L = 20.1, x1 = L / 2 - 0.12, x0 = -L / 2 + 0.15, LEN = 0.88, xs = x1 - LEN, hw = 1.475, H = 3.72, b = new Body(), P = 56, W = wrap(hw, LEN, 2.35, 18), A0 = W.A0, k = y => W.a(y);
  const ST = S(vg(0.95, 3.3, '#8b8a89', '#a3a2a1', '#b0afae', '#a6a5a5')), SEAM = S('#7b7a79'), CAB = S(vg(0.95, 3.4, '#808287', '#97999e', '#a6a8ad', '#9a9ca1'));
  // 波の色: [山の濃い所の後ろ・中・前, すその淡い所, いちばん淡い所, 前の角の波]
  const COL = { sea: ['#2f9be6', '#1b7fdc', '#1666cc', '#7fc0ea', '#b9def2', '#2a86e4'], hill: ['#93c71f', '#38ad2c', '#0c9c45', '#5fcfa0', '#abe6d2', '#0fae58'] }, right = left === 'sea' ? 'hill' : 'sea';
  const A = { L: new Art(x0, x1, 0.9, H, P, SEAM), R: new Art(x0, x1, 0.9, H, P, SEAM), T: new Art(x0, x1, -hw, hw, 30, S('#7e8081')), F: new Art(-A0, A0, 0.9, H, 80, S('#6b6b6d')), B: new Art(-hw, hw, 0.9, H, 24, S('#8d8c8a')) };
  const X = t => x1 - t, door = [3.08, 10.1, 17.35];
  for (const [w, a, col] of [['L', A.L, COL[left]], ['R', A.R, COL[right]]]) {
    a.rect(x0, x1, 0.9, H, ST); for (const z of [1.72, 3.16]) a.line([[x0, z], [x1, z]], 0.012, S('#868584')); a.rect(X(1.8), x1, 0.9, H, CAB); a.line([[X(1.8), 0.95], [X(1.8), 3.5]], 0.02, S('#5e5f62'));
    // 扉: 茶色っぽい金属の枠の奥に、車体と同じ銀色の扉が 2 枚。波はこの上を続けて通る
    for (const t of door) { const x = X(t); a.rect(x - 0.72, x + 0.72, 0.98, 3.12, S('#8f8d8a'), 0.03); a.rect(x - 0.67, x + 0.67, 1.0, 3.07, S('#665b4c'), 0.02); a.rect(x - 0.625, x + 0.625, 1.02, 3.04, S(vg(1, 3, '#8e8c8a', '#a2a09e', '#969492'))); }
    // 波: 後ろの扉のあたりの山から、前へ細くなって上がる。上のふちは濃く、下へ向けて淡い横じまにうすれる
    const top = [[X(20.2), 1.5], [X(18.8), 1.68], [X(16.3), 1.82], [X(13.6), 1.7], [X(11), 1.53], [X(8.2), 1.46], [X(5.8), 1.56], [X(3.8), 1.76]], low = [[X(20.2), 1.18], [X(18), 1.12], [X(15.4), 0.98], [X(12), 0.93], [X(9), 0.93], [X(7), 1.0], [X(5.4), 1.27], [X(3.8), 1.7]];
    a.wave(top, low, S(c => { const g = c.createLinearGradient(0, 0.95, 0, 1.6); [col[4], col[4], col[3], col[3]].forEach((q, i) => g.addColorStop(i / 3, q)); return g; }));
    const hue = c => { const g = c.createLinearGradient(X(20), 0, X(6), 0); [col[0], col[1], col[2], col[2]].forEach((q, i) => g.addColorStop(i / 3, q)); return g; }, dep = [0.24, 0.32, 0.42, 0.34, 0.24, 0.12, 0.1, 0.05];
    a.wave(top, top.map(([x, z], i) => [x, z - dep[i]]), S(hue));
    for (let i = 0; i < 60; i++) { const t = 7 + i * 7 % 48 * 0.23, z = 1.0 + (i * 37 % 17) * 0.026, q = i % 3; a.line([[X(t), z], [X(t + 0.35 + q * 0.3), z]], 0.018, S(q ? col[3] : col[4])); }
    for (const d of [0, 0.07]) a.line(Array.from({ length: 45 }, (_, i) => { const t = 3.85 + i * 0.366; return [X(t), at([[3.85, 1.69], [5.3, 1.4], [7, 1.13], [9.5, 1.02], [12, 1.06], [14.5, 1.24], [17, 1.37], [18.6, 1.38], [20.2, 1.32]], t) - d]; }), 0.02, S('#a9aaa8'));
    // 前の角の波（後ろの先から、乗務員の扉を通って、前面へ続く）
    const e = w === 'L' ? [1.78, 1.62] : [1.7, 1.5];
    a.wave([[X(2.38), 1.42], [X(1.95), 1.66], [X(1.5), 1.75], [X(1.1), 1.74], [X(0.86), e[0]], [X(0), e[0]]], [[X(2.38), 1.41], [X(1.95), 1.54], [X(1.5), 1.57], [X(1.1), 1.53], [X(0.86), e[1]], [X(0), e[1]]], S(col[5]));
    for (const t of door) {
      const x = X(t); for (const g of [-1, 1]) { a.rect(x + g * 0.33 - 0.205, x + g * 0.33 + 0.205, 1.86, 2.95, S('#26282a'), 0.09); pane(a, x + g * 0.33 - 0.18, x + g * 0.33 + 0.18, 1.885, 2.925, { r: 0.08 }); a.line([[x + g * 0.645, 1.02], [x + g * 0.645, 3.05]], 0.035, S(g > 0 ? '#584f43' : '#7a6c58')); }
      a.line([[x, 1.02], [x, 3.04]], 0.022, S('#3a3937')); a.line([[x - 0.67, 3.055], [x + 0.67, 3.055]], 0.03, S('#4d4943')); a.rect(x - 0.68, x + 0.68, 0.9, 1.0, S('#c4c3c0')); a.rect(x - 0.66, x + 0.66, 0.99, 1.025, S('#dcae4c')); a.rect(x + 0.84, x + 1.02, 2.5, 2.76, S('#6f6e6c'), 0.02); a.rect(x + 0.88, x + 0.98, 2.56, 2.7, S('#3a3b3c'), 0.01);
    }
    // 客室の窓: 1 か所に 5 枚
    for (const [p, q] of [[4.35, 8.75], [11.7, 15.9]]) { a.rect(X(q) - 0.03, X(p) + 0.03, 1.8, 2.92, S('#c0bfbd'), 0.06); a.rect(X(q), X(p), 1.83, 2.89, S('#17191a'), 0.05); const w2 = (q - p - 0.06) / 5; for (let i = 0; i < 5; i++) { pane(a, X(q) + 0.03 + i * w2 + 0.025, X(q) + 0.03 + (i + 1) * w2 - 0.025, 1.87, 2.86, { r: 0.03 }); if (i < 4) a.line([[X(q) + 0.03 + (i + 1) * w2, 1.86], [X(q) + 0.03 + (i + 1) * w2, 2.87]], 0.018, S('#55504a')); } }
    if (!pan) { a.rect(X(19.58), X(18.52), 1.8, 2.92, S('#c0bfbd'), 0.06); a.rect(X(19.55), X(18.55), 1.83, 2.89, S('#17191a'), 0.05); pane(a, X(19.5), X(18.6), 1.87, 2.86); }
    // 乗務員の扉と、両わきの手すり
    a.paint(S('#4c4d50'), c => { c.lineWidth = 0.028; c.strokeRect(X(1.6), 1.02, 0.6, 2.06); }); a.rect(X(1.5), X(1.1), 1.86, 2.94, S('#c9cacc'), 0.07); pane(a, X(1.47), X(1.13), 1.89, 2.91, { r: 0.05 }); for (const t of [1.66, 0.94]) { a.line([[X(t), 1.25], [X(t), 2.55]], 0.045, S('#3b3c3f')); a.line([[X(t) + 0.01, 1.3], [X(t) + 0.01, 2.5]], 0.016, S('#dcdde0')); } a.rect(X(1.54), X(1.44), 1.6, 1.66, S('#dcdde0'));
    a.rect(X(7.75), X(7.3), 3.0, 3.24, S('#15130f'), 0.02); a.text('普通', X(7.525), 3.12, 0.13, S('#f2efe4', { w: 1 }), w === 'L'); a.rect(X(7.0), X(6.25), 3.0, 3.24, S('#15130f'), 0.02); a.text('高 岡', X(6.625), 3.12, 0.14, S('#ff9a2e', { w: 1 }), w === 'L');
    a.wave([[X(5.6), 3.13], [X(5.2), 3.24], [X(4.8), 3.2], [X(4.5), 3.23]], [[X(5.6), 3.12], [X(5.2), 3.15], [X(4.8), 3.11], [X(4.5), 3.22]], S('#3b8fe2')); a.wave([[X(5.85), 3.02], [X(5.6), 3.08], [X(5.35), 3.04]], [[X(5.85), 3.01], [X(5.6), 3.0], [X(5.35), 3.03]], S('#27b06c')); a.rect(X(2.24), X(1.96), 2.45, 2.7, S('#a9b4bd'), 0.02); a.wave([[X(2.21), 2.6], [X(2.1), 2.64], [X(1.99), 2.62]], [[X(2.21), 2.56], [X(2.1), 2.57], [X(1.99), 2.59]], S('#3b8fe2'));
    for (const t of [9, 12.4, 16.2]) for (let z = 3.04; z < 3.2; z += 0.04) a.line([[X(t), z], [X(t + 0.3), z]], 0.014, S('#5f5e5c'));
    a.rect(x0, x1, 3.3, H + 0.1, S('#9b9da1'));
    a.text(pan ? 'クモハ521-24' : 'クハ520-24', X(4.6), 1.2, 0.07, S('#4a4947'), w === 'L', '');
  }
  // 前面: 窓のまわりは青みのある濃い灰色、窓の下の線から下と角の外は銀色
  const F = A.F, gl = S(vg(1.88, 3.4, '#1a2224', '#293737', '#384a48', '#253437', '#172023'), { g: 1 }), SL = S(vg(1.8, 3.45, '#484b53', '#4e5159', '#43464e')), SV = S(vg(0.95, 1.85, '#6f7074', '#8b8c90', '#97989c')), LIP = S('#66676b');
  F.rect(-A0, A0, 0.9, H + 0.1, CAB); F.rect(-A0 + 0.25, A0 - 0.25, 0.9, 1.86, SV);
  both(hw, s => {
    const y0 = k(0.51), y2 = A0 - 0.07, rc = (p, q, z0, z1, st, r) => F.rect(s * p, s * q, z0, z1, st, r), cr = (q, o) => s > 0 ? [q, o, q, q] : [o, q, q, q];     // cr: 外の下の角だけ大きく丸い
    rc(0, y2 + 0.045, 1.8, 3.45, SL, cr(0, 0.42)); rc(y0 - 0.02, y2 + 0.015, 1.86, 3.39, S('#1b1c1e'), cr(0.05, 0.36)); rc(y0, y2, 1.88, 3.37, gl, cr(0.04, 0.34));
    // ガラスの奥: 客室との仕切りの窓、運転台
    rc(y0 + 0.16, y0 + 0.44, 2.2, 3.02, S('#465957', { g: 0.95 }), 0.03); rc(y0 + 0.52, y0 + 0.8, 2.3, 3.02, S('#3e504e', { g: 0.95 }), 0.03); rc(y0 + 0.03, y0 + 0.95, 1.9, 2.12, S('#161c1e', { g: 0.95 }), 0.08); rc(y0 + 0.02, y2 - 0.02, 3.12, 3.35, S('#1a2427', { g: 0.95 }), 0.03);
    // 波: 前から見て左は、真ん中へ向けて上がる。右は、真ん中へ向けて下がる
    F.wave(...(s > 0 ? [[[A0, 1.78], [A0 - 0.45, 1.77], [k(0.95), 1.7], [k(0.55), 1.555]], [[A0, 1.62], [A0 - 0.45, 1.64], [k(0.95), 1.61], [k(0.55), 1.545]]] : [[[-A0, 1.7], [-A0 + 0.45, 1.64], [k(-0.95), 1.655], [k(-0.52), 1.745]], [[-A0, 1.5], [-A0 + 0.45, 1.5], [k(-0.95), 1.57], [k(-0.52), 1.735]]]), S(COL[s > 0 ? left : right][5]));
    // 灯火: 横長の丸い枠に、前の灯火 2 つ。その下に赤い後ろの灯火
    rc(k(0.565), k(1.11), 1.195, 1.555, S('#a6a7aa'), 0.1); rc(k(0.58), k(1.095), 1.21, 1.54, S('#211a17', { g: 0.5 }), 0.085);
    for (const y of [0.71, 0.945]) { rc(k(y - 0.112), k(y + 0.112), 1.375, 1.52, S(vg(1.37, 1.52, '#7d6a48', '#c9b88e', '#8d8368'), { g: 0.4 }), 0.05); rc(k(y - 0.07), k(y + 0.07), 1.4, 1.5, S('#f4e6c0'), 0.045); }
    rc(k(0.6), k(1.075), 1.235, 1.345, S(vg(1.23, 1.35, '#6b1016', '#a3202a'), { g: 0.4 }), 0.05);
    F.line([[s * k(0.6), 1.61], [s * k(0.98), 1.615]], 0.02, S('#d6d7d9'));
    rc(k(0.5), A0 - 0.3, 0.9, 1.1, LIP); F.line([[s * k(0.5), 1.105], [s * (A0 - 0.3), 1.105]], 0.016, S('#c3c4c7'));
  });
  F.rect(k(0.58), k(1.3), 3.13, 3.35, S('#15110e', { g: 0.4 }), 0.02); F.text('高 岡', k(0.94), 3.24, 0.17, S('#ff8a2a', { w: 1 })); F.rect(k(-0.98), k(-0.66), 2.95, 3.05, S('#35564b')); F.text('ワンマン', k(-0.82), 3.0, 0.07, S('#cfeadb'));
  F.rect(-0.4, 0.4, 3.165, 3.445, S('#33353b')); F.rect(-0.37, 0.37, 3.185, 3.43, S('#26383a', { g: 0.3 }), 0.02); F.text('普 通', 0, 3.325, 0.15, S('#f1f7f4', { w: 1 }), false, 'italic bold'); F.text('Local', 0, 3.215, 0.045, S('#cfd8d6'));
  // 真ん中の通り抜けの扉: 枠と扉。窓の下の線で、上は濃く、下は銀色
  for (const [w, z0, z1, d, l] of [[0.48, 0.98, 3.13, '#44474e', '#8c8d91'], [0.36, 1.04, 3.05, '#4d5058', '#94959a']]) { F.rect(-w - 0.014, w + 0.014, z0 - 0.01, z1 + 0.014, S('#2b2c30'), 0.07); F.rect(-w, w, z0, z1, S(l), 0.06); F.rect(-w, w, 1.82, z1, S(d), 0.05); }
  for (const s of [1, -1]) for (const z of [1.25, 2.0, 2.85]) F.rect(s * 0.42 - 0.014, s * 0.42 + 0.014, z - 0.05, z + 0.05, S('#1c1d20'));
  F.rect(-0.275, 0.275, 1.84, 2.99, S('#1b1c1e'), 0.09); F.rect(-0.25, 0.25, 1.865, 2.965, gl, 0.08); F.rect(-0.12, 0.2, 2.05, 2.8, S('#465a57', { g: 0.95 }), 0.04); F.circ(-0.13, 2.78, 0.09, S('#7d8d8b', { g: 0.8 }));
  F.rect(-0.18, 0.18, 1.42, 1.72, S('#b0b2b6'), 0.03); F.text('あいの風', 0, 1.65, 0.08, S('#1c6fd0')); F.text('とやま鉄道', 0, 1.54, 0.062, S('#149a4c')); F.rect(-0.3, 0.3, 1.08, 1.29, S('#a89a80'), 0.07); F.rect(-0.14, 0.14, 1.27, 1.31, S('#4d4a44')); F.rect(-0.35, -0.28, 1.74, 1.78, S('#e4e1da'));
  A.B.rect(-0.55, 0.55, 0.95, 3.1, S('#2a2b2c'));
  const T = A.T; for (let x = x0 + 0.4; x < x1; x += 0.8) T.line([[x, -hw], [x, hw]], 0.02, S('#6c6e6f')); for (const y of [-1.05, 1.05]) T.line([[x0, y], [x1, y]], 0.05, S('#929495'));
  // 断面: 幅を広げた車体。いちばん広いのは窓のすぐ下で、床へ向けて片側 11 cm 絞られ、上へはわずかに内へ傾く
  const sec = [[0, 0.95], [1.32, 0.95], [1.358, 0.975], [1.368, 1.02], [1.386, 1.1], [1.39, 1.12], [1.418, 1.28], [1.45, 1.5], [1.468, 1.65], [1.475, 1.8], [1.474, 1.95], [1.465, 2.5], [1.452, 3.05], [1.451, 3.06], [1.445, 3.18], [1.425, 3.29], [1.37, 3.39], [1.25, 3.475], [1.02, 3.545], [0.65, 3.6], [0, 3.64]];
  // 扉の所は、車体の面より 5 cm 奥
  const wall = (x, d) => sec.map(([y, z]) => [x, z > 1 && z < 3.055 ? y - d : y, z]), rows = [wall(x0, 0)];
  for (const t of [...door].reverse()) for (const [e, d] of [[-0.66, 0], [-0.65, 0.05], [0.65, 0.05], [0.66, 0]]) rows.push(wall(X(t) + e, d));
  rows.push(wall(xs, 0));
  b.loft(rows, (p, n) => n[2] < -0.7 && p[2] < 0.96 ? swatch(BLACK) : n[0] < -0.8 && p[0] < x0 + 0.01 ? A.B.uv(p[1], p[2]) : n[2] > 0.62 && p[2] > 3.1 ? T.uv(p[0], p[1]) : (p[1] > 0 ? A.L : A.R).uv(p[0], p[2]));
  const px = curve([[0.95, x1 - 0.03], [0.975, x1 + 0.02], [1.1, x1 + 0.03], [1.12, x1 - 0.01], [1.5, x1], [1.8, x1], [2.6, x1 - 0.035], [3.2, x1 - 0.07], [3.39, x1 - 0.09], [3.475, x1 - 0.13], [3.545, x1 - 0.27], [3.6, x1 - 0.52], [3.64, xs]]);
  nose(b, 1, sec, xs, px, W, F, () => swatch(S('#9c9ea0')));
  const lt = swatch(S('#9b9d9f')), md = swatch(S('#606163')), dk = swatch(S('#202122')), sil = swatch(S('#c4c5c5')), blk = swatch(S('#17181a')), rust = swatch(S('#54493f'));
  // 前の下の覆い（左右 2 枚。車体より少し内側で、角は丸く、下はすぼまる）と連結器
  const fr = swatch(S('#46474d')), edge = swatch(S('#6d6f74')), shell = swatch(S('#5b5d62')), arm = swatch(S('#808286'));
  const sk = swatch(S('#9a9ca1')), sd = swatch(S('#7c7d82'));
  for (const s of [1, -1]) {
    const out = [[x1 - 0.1, 0.43], [x1 - 0.12, 0.63], [x1 - 0.17, 0.86], [x1 - 0.29, 1.1], [x1 - 0.5, 1.26], [x1 - 0.8, 1.32], [x1 - 1.2, 1.33]];
    for (const [z0, z1, uv, f, g1, i0] of [[0.52, 0.95, sk, 0.02, 0, 1], [0.2, 0.54, sd, 0.12, 0, 0]]) for (let i = i0; i < 6; i++) { const [p, q] = [out[i], out[i + 1]], v = ([x, y], z, g) => [x - g, s * (y > 0.7 ? y - g * 0.8 : y), z]; b.quad(v(p, z1, g1), v(q, z1, g1), v(q, z0, f), v(p, z0, f), uv, [1, s * i * 0.4, 0]); }
    for (const [z0, z1, y, g0, g1] of [[0.52, 0.95, 0.63, 0.14, 0.12], [0.2, 0.54, 0.43, 0.22, 0.1]]) b.quad([x1 - g0, s * y, z0], [x1 - g1, s * y, z1], [x1 - 0.7, s * y, z1], [x1 - 0.7, s * y, z0], md, [0, -s, 0]);
    // 板は上下の角が丸く、前へ行くほど外へ開く（隣の車両の板と向き合う）
    const bl = [[1.3, 0.13, 0.26], [1.34, 0.06, 0.32], [1.42, 0.02, 0.35], [1.55, 0, 0.36], [2.22, 0, 0.36], [2.34, 0.02, 0.34], [2.41, 0.06, 0.29], [2.45, 0.13, 0.22]];
    const at3 = (u, z, o) => [x1 - 0.42 + u * 0.96 + o * 0.02, s * (1.36 + u * 0.24 + o * 0.05), z];
    for (let i = 0; i + 1 < bl.length; i++) {
      const [z0, a0, b0] = bl[i], [z1, a1, b1] = bl[i + 1];
      for (const o of [0, 1]) b.quad(at3(a0, z0, o), at3(b0, z0, o), at3(b1, z1, o), at3(a1, z1, o), o ? shell : blk, [o ? -0.24 : 0.24, s * (o ? 1 : -1), 0]);
      b.quad(at3(b0, z0, 0), at3(b0, z0, 1), at3(b1, z1, 1), at3(b1, z1, 0), edge, [1, 0, 0]); b.quad(at3(a0, z0, 0), at3(a0, z0, 1), at3(a1, z1, 1), at3(a1, z1, 0), blk, [-1, 0, 0]);
    }
    for (const [m, d] of [[0, -1], [bl.length - 1, 1]]) b.quad(at3(bl[m][1], bl[m][0], 0), at3(bl[m][2], bl[m][0], 0), at3(bl[m][2], bl[m][0], 1), at3(bl[m][1], bl[m][0], 1), edge, [0, 0, d]);
    b.rod([x1 - 0.2, s * 1.4, 1.5], [x1 - 0.1, s * 1.17, 1.03], 0.13, arm); b.rod([x1 - 0.42, s * 1.24, 1.84], [x1 - 0.28, s * 1.4, 1.84], 0.1, md);
    const up = (y0, z0, y1, z1, n = 8) => span(0, 1, n).map(t => [s * lerp(y0, y1, t), lerp(z0, z1, t)]);
    trace(b, 1, up(0.47, 1.06, 0.47, 3.08, 12), 0.035, fr, 0.01);
    trace(b, 1, up(0.92, 1.62, 0.7, 2.1, 4), 0.03, blk, 0.03); trace(b, 1, up(0.8, 1.84, 0.6, 2.36, 4), 0.022, blk, 0.045);
  }
  trace(b, 1, [[-0.47, 3.12], [0, 3.12], [0.47, 3.12]], 0.035, fr, 0.01);
  b.box(x1 - 0.85, x1 - 0.65, -1.1, 1.1, 0.2, 0.95, dk); b.box(x1 - 0.7, x1 + 0.12, -0.12, 0.12, 0.72, 0.95, rust); b.box(x1 - 0.1, x1 + 0.22, -0.17, 0.17, 0.66, 1.06, lt); b.box(x1 - 0.12, x1 + 0.14, -0.26, 0.26, 0.24, 0.64, lt); for (const z of [0.36, 0.52]) b.rod([x1 + 0.15, -0.17, z], [x1 + 0.15, 0.17, z], 0.09, md);
  // 屋根: 丸みのある大きな冷房 2 台、パンタグラフのある車両は機器とがいし
  const acSide = (p, n) => n[2] > 0.5 ? swatch(S('#a7abac')) : Math.abs(n[1]) > 0.5 && (p[0] * 1.0 % 1.3 + 1.3) % 1.3 < 0.8 && p[2] < 3.85 ? swatch(S('#7b7f80')) : swatch(S('#969a9b'));
  for (const t of pan ? [2.6, 5.4] : [6.0, 12.2]) { dome(b, X(t + 2.5), X(t), 0.98, 3.5, 0.52, acSide, 0.45); for (const s of [1, -1]) for (const e of [0.35, 1.75]) b.box(X(t + e + 0.45), X(t + e), Math.min(s * 0.94, s * 0.995), Math.max(s * 0.94, s * 0.995), 3.62, 3.78, dk); for (const e of [0.6, 1.25, 1.9]) b.box(X(t + e) - 0.02, X(t + e) + 0.02, -0.6, 0.6, 4.0, 4.05, md); }
  drum(b, X(1.7), X(1.35), 0, 3.72, 0.15, lt, md, 12); b.rod([X(2.2), 0.45, 3.6], [X(2.2), 0.45, 3.95], 0.05, dk);
  if (pan) { b.box(X(9.6), X(8.3), -0.75, 0.75, 3.58, 4.0, lt); const ins = swatch(S('#5f3b2e')); for (const x of [10.1, 10.6, 11.1, 11.6]) for (const y of [-0.5, 0, 0.5]) { b.box(X(x) - 0.05, X(x) + 0.05, y - 0.05, y + 0.05, 3.6, 3.95, ins); for (const z of [3.68, 3.78, 3.88]) b.box(X(x) - 0.09, X(x) + 0.09, y - 0.09, y + 0.09, z, z + 0.035, ins); } for (const y of [-0.5, 0, 0.5]) b.rod([X(10), y, 3.97], [X(11.7), y, 3.97], 0.04, sil); pantograph(b, X(13.4), 3.6, 1.05); b.box(X(17), X(15.2), -0.7, 0.7, 3.58, 3.9, lt); }
  else { b.box(X(10.6), X(9.6), -0.6, 0.6, 3.58, 3.82, lt); b.box(X(17.4), X(16.2), -0.6, 0.6, 3.58, 3.85, md); }
  under(b, [[-5.2, -4.0, 'panel', 0.36], [-3.9, -2.3, 'louver', 0.36], [-2.2, -0.6, 'panel', 0.32], [-0.5, 0.9, 'grille', 0.32], [1.0, 2.4, 'panel', 0.32], [2.5, 3.7, 'louver', 0.38], [3.8, 5.2, 'panel', 0.36]], 1.32, 0.3, 0.98, 0.95, ['#85827d', '#77736d', '#908d87', '#6f6a62']);
  for (const s of [1, -1]) bogie(b, s * 6.9, 1.05, 0.43);
  b.box(x0 - 0.15, x0, -0.52, 0.52, 0.98, 3.08, dk);                                                                     // つなぎ目のほろ
  b.lamp(1, 0.6, 0.81, 1.39, 1.51, MAT.HEAD); b.lamp(1, 0.84, 1.05, 1.39, 1.51, MAT.HEAD); b.lamp(1, 0.61, 1.06, 1.24, 1.34, MAT.TAIL);
  return b.done(L, 2.95, 3.97);
}
// E7 系・W7 系の 1 両。lead: 先頭車（26 m）、でなければ中間車（25 m）。幅 3.38 m、屋根まで 3.65 m。d は鼻の先からの長さ。
// 車体は白、屋根の肩は青、その下に銅色の帯。窓の下に銅色と青の線。鼻は、丸い先から広がる青い面の左右のふちが銅色の折れ目で、
// その間いっぱいに運転台のガラス、横に切れ長の灯火。銅色の細い線は、窓の下から前へ下がって、鼻の先で折れ目と合う
function e7(lead, pan) {
  const L = lead ? 26 : 25, x1 = L / 2 - (lead ? 0 : 0.18), x0 = -L / 2 + 0.18, N = 9.1, H = 3.7, b = new Body(), P = 52, X = d => x1 - d;
  const IV = S('#ebe8e0'), BL = S('#1c50c8'), CU = S('#a5694a'), LN = S('#b9b7b0');
  const cu = (p, r) => x => soft(p, x, r);
  // 横から撮った写真（望遠）から読んだ線。zt 輪郭のいちばん上（運転台のガラスも含む）、zu・zl 折れ目の銅色の帯の上下、yu・yl その左右の位置、
  // wl いちばん広い所の半分の幅（鼻先は丸く、d = 0.46 で青の端が銅色に変わる）、zw その高さ、zb 下の端（あごは後ろへ引ける）
  const zt = cu([[0, 0.95], [0.02, 1.02], [0.07, 1.11], [0.18, 1.22], [0.32, 1.36], [0.5, 1.5], [0.91, 1.74], [1.32, 1.92], [1.72, 2.08], [2.13, 2.23], [2.54, 2.36], [2.94, 2.49], [3.27, 2.65], [3.76, 2.88], [4.24, 3.1], [4.57, 3.24], [4.98, 3.38], [5.38, 3.48], [5.79, 3.54], [6.2, 3.56], [6.6, 3.545], [7, 3.525], [7.4, 3.53], [7.82, 3.57], [8.3, 3.62], [9.1, 3.65]], 0.02);
  const zu = cu([[0, 0.94], [0.4, 0.98], [0.46, 1.05], [0.58, 1.25], [0.91, 1.5], [1.32, 1.74], [1.72, 1.93], [2.13, 2.1], [3.27, 2.46], [4.2, 2.73], [5, 2.95], [6, 3.2], [7, 3.38], [8.2, 3.47], [9.1, 3.5]], 0.03);
  const zl = cu([[0, 0.935], [0.46, 0.96], [0.62, 1.08], [0.79, 1.23], [1.32, 1.6], [1.72, 1.78], [2.13, 1.94], [3.27, 2.31], [4.2, 2.57], [5, 2.78], [6, 3.03], [7, 3.2], [8.2, 3.28], [9.1, 3.3]], 0.03);
  const wl = cu([[0, 0.03], [0.01, 0.13], [0.03, 0.21], [0.07, 0.3], [0.13, 0.4], [0.25, 0.53], [0.46, 0.7], [0.7, 0.88], [1, 1.05], [1.5, 1.24], [2, 1.38], [2.7, 1.52], [3.5, 1.61], [5, 1.68], [5.5, 1.69]], 0.008), zw = cu([[0, 0.93], [0.46, 0.95], [1, 1.04], [2, 1.08], [6, 1.1]], 0.03);
  const yl0 = cu([[0, 0.66], [0.46, 0.68], [0.62, 0.76], [0.79, 0.84], [1.32, 0.98], [1.72, 1.05], [2.13, 1.11], [3.27, 1.22], [5, 1.36], [7, 1.5], [9.1, 1.575]], 0.03), yl = d => Math.min(yl0(d), wl(d) * 0.995);
  const yu0 = cu([[0, 0.65], [0.62, 0.66], [0.91, 0.69], [1.5, 0.75], [2.3, 0.84], [3, 0.92], [4, 1.0], [5, 1.08], [7, 1.25], [9.1, 1.34]], 0.03), yu = d => Math.min(yu0(d), yl(d) * 0.99);
  const zb = cu([[0, 0.91], [0.03, 0.82], [0.1, 0.69], [0.2, 0.55], [0.35, 0.4], [0.52, 0.29], [0.8, 0.23], [2.6, 0.23]], 0.01);
  const NH = 10, ring = d => {
    const w = wl(d), f = Math.min(1, Math.max(0, (1.3 - d) / 0.8)), g = t => lerp(zb(d), zw(d), t);                       // f: あごの丸み
    const o = [[0, zb(d)], [w * 0.5, g(0.07 * f)], [Math.max(w * 0.8, w - 0.12), g(0.24 * f)], [w * 0.975, g(lerp(0.5, 0.62, f))], [w, zw(d)]], e = [yl(d), zl(d)];
    // 横の白い面: 鼻のあたりはわずかにへこんで裾へ広がり、後ろへ行くほど車体の四角い肩になる
    const k = Math.min(1, Math.max(0, (d - 2.2) / 5.5)), q = k * k * (3 - 2 * k), c = [lerp((w + e[0]) / 2 - 0.05 * Math.min(1, d), w, q), lerp((zw(d) + e[1]) / 2 - 0.03, lerp(zw(d), e[1], 0.93), q)];
    for (let i = 1; i <= 7; i++) { const t = i / 7, u = 1 - t; o.push([u * u * w + 2 * u * t * c[0] + t * t * e[0], u * u * zw(d) + 2 * u * t * c[1] + t * t * e[1]]); }
    for (let i = 0; i <= NH; i++) { const y = Math.cos(i / NH * Math.PI / 2); o.push([yu(d) * y, zu(d) + (zt(d) - zu(d)) * (1 - y ** 2.2) ** 0.75]); }
    return o;
  };
  const a = new Art(x0, x1, 0, H, P, IV), T = new Art(x0, x1, -1.36, 1.36, 44, BL);
  a.rect(x0, lead ? X(3.1) : x1, 0, 0.66, S('#d3cfc5')); a.line([[x0, 0.66], [lead ? X(2.6) : x1, 0.66]], 0.016, S('#8f8c84')); a.line([[x0, 1.02], [lead ? X(6) : x1, 1.02]], 0.01, LN);
  const line = (p, w, st) => a.paint(st, c => { c.lineWidth = w; p.forEach(([x, z], i) => i ? c.lineTo(x, z) : c.moveTo(x, z)); c.stroke(); });
  let curl;
  if (lead) {
    const lo = cu([[0.4, 1.0], [0.75, 1.08], [2.13, 1.15], [3.76, 1.21], [6.2, 1.26], [7, 1.33], [7.82, 1.45], [9, 1.75], [9.77, 1.92], [10.3, 1.99], [27, 1.99]], 0.25), wd = cu([[0, 0.17], [2, 0.14], [27, 0.13]], 0.2), ds = span(0.44, 26, 130);
    curl = () => a.paint(CU, c => { ds.forEach((d, i) => i ? c.lineTo(X(d), lo(d) + wd(d) / 2) : c.moveTo(X(d), lo(d) + wd(d) / 2)); [...ds].reverse().forEach(d => c.lineTo(X(d), lo(d) - wd(d) / 2)); c.closePath(); c.fill(); });
    curl(); a.poly([[x0, 1.88], [X(10.6), 1.88], [X(9.9), 1.82], [x0, 1.8]], BL);
    // 灯火
    const hl = [[1.37, 1.5], [1.64, 1.53], [2.5, 1.74], [3.02, 2.0], [2.5, 1.95], [1.89, 1.82]]; a.poly(hl.map(([d, z]) => [X(d), z]), S('#8d8b84')); a.poly(hl.map(([d, z]) => [X(2.15 + (d - 2.15) * 0.95), 1.735 + (z - 1.735) * 0.9]), S('#11171a', { g: 0.8 })); for (const [d, z] of [[1.78, 1.65], [2.12, 1.74]]) { a.circ(X(d), z, 0.14, S('#56646a'), 0.062); a.circ(X(d), z, 0.1, S('#e6f3f0'), 0.044); } a.line([[X(2.4), 1.85], [X(2.7), 1.92]], 0.025, S('#7c2029'));
    a.line([[X(0.95), 0.4], [X(0.95), 1.0]], 0.01, LN); a.line([[X(3.1), 0.66], [X(3.1), 0.34]], 0.012, LN);
  } else { a.rect(x0, x1, 1.925, 2.055, CU); a.rect(x0, x1, 1.8, 1.88, BL); }
  a.rect(x0, x0 + 0.05, 0, H, S('#8f8c84')); if (!lead) a.rect(x1 - 0.05, x1, 0, H, S('#8f8c84'));
  const dr = (x, w, z0, z1, gw, g0, g1) => { a.rect(x - w / 2 - 0.03, x + w / 2 + 0.03, z0 - 0.03, z1 + 0.03, S('#98958d'), 0.1); a.rect(x - w / 2, x + w / 2, z0, z1, S('#efece5'), 0.08); a.rect(x - gw / 2 - 0.025, x + gw / 2 + 0.025, g0 - 0.025, g1 + 0.025, S('#77756f'), 0.07); pane(a, x - gw / 2, x + gw / 2, g0, g1, { r: 0.06 }); };
  // 扉の所も銅色と青の線は続く
  const door = x => { dr(x, 0.76, 1.3, 3.18, 0.32, 2.4, 3.0); a.rect(x - 0.38, x + 0.38, 1.925, 2.055, CU); a.rect(x - 0.38, x + 0.38, 1.8, 1.88, BL); };
  if (lead) { dr(X(7.9), 0.58, 1.42, 3.12, 0.3, 2.42, 2.95); dr(X(9.4), 0.72, 1.3, 3.16, 0.32, 2.42, 3.0); curl(); door(X(21.95)); } else { door(x0 + 1.05); door(x1 - 1.05); }
  const w0 = lead ? X(20.95) : x0 + 2.45, w1 = lead ? X(11.2) : x1 - 2.45, n = Math.round((w1 - w0) / 1.02);
  for (let i = 0; i < n; i++) { const x = w0 + (i + 0.5) * (w1 - w0) / n; a.rect(x - 0.31, x + 0.31, 2.09, 2.65, S('#a19e96'), 0.12); a.rect(x - 0.285, x + 0.285, 2.115, 2.625, S('#1c2020'), 0.1); pane(a, x - 0.265, x + 0.265, 2.135, 2.605, { r: 0.09, blind: i % 4 === 1 ? 2.35 : 0, bc: '#a9b3a6' }); }
  for (const x of lead ? [X(20.6), X(11.7)] : [x0 + 2.6]) { a.rect(x - 0.32, x + 0.32, 2.92, 3.1, S('#17120e'), 0.02); a.rect(x - 0.24, x + 0.24, 2.97, 3.05, S('#e8902c', { w: 1 })); }
  if (lead) { a.paint(S('#b8935f'), c => { c.lineWidth = 0.022; c.arc(X(23.7), 2.66, 0.36, 0.5, 5.6); c.stroke(); }); a.poly([[X(24.1), 2.5], [X(23.2), 2.95], [X(23.75), 2.64]], S('#3f78c4')); }
  // 裾の点検のふたと、台車の所の切り欠き
  const c0 = lead ? -0.55 : 0, bog = [c0 - 8.75, c0 + 8.75];
  for (const x of bog) { a.poly([[x - 1.85, 0], [x - 1.62, 0.6], [x - 1.45, 0.68], [x + 1.45, 0.68], [x + 1.62, 0.6], [x + 1.85, 0]], S('#1d1c1b')); for (const w of [-1.25, 1.25]) { a.circ(x + w, 0.4, 0.27, S('#453d37')); a.circ(x + w, 0.4, 0.12, S('#2f2b28')); } a.rect(x - 0.6, x + 0.6, 0.36, 0.5, S('#4e4a45')); }
  for (let x = bog[0] + 2.2; x < bog[1] - 2; x += 1.75) { a.paint(S('#a5a198'), c => { c.lineWidth = 0.012; c.strokeRect(x, 0.36, 1.6, 0.26); }); } for (const x of [c0 - 4, c0 + 1.5]) for (let z = 0.4; z < 0.6; z += 0.045) a.line([[x, z], [x + 0.8, z]], 0.018, S('#6d6a63'));
  // 上から見た図: 肩は青、屋根の平らな所はくすんだ青灰色
  T.rect(x0, lead ? X(8.2) : x1, -1.0, 1.0, S('#506890'), 0.1); for (let x = x0 + 1; x < (lead ? X(8.6) : x1); x += 2.4) T.line([[x, -1.0], [x, 1.0]], 0.02, S('#4d5c74')); T.rect(x0, x0 + 0.06, -1.36, 1.36, S('#33405a'));
  if (lead) {
    // 運転台のガラス: 前は幅が広く、後ろは丸くすぼまる 1 枚の黒い覆い。その中に、前の窓と左右の小さい窓
    const g = [[2.87, 0], [2.89, 0.3], [2.95, 0.55], [3.08, 0.73], [3.35, 0.87], [3.8, 0.955], [4.4, 1.0], [4.9, 1.01], [5.4, 0.97], [5.9, 0.86], [6.3, 0.71], [6.65, 0.52], [6.9, 0.3], [7.0, 0]];
    T.wave([...g.map(([d, y]) => [X(d), y])], [...g.map(([d, y]) => [X(d), -y])], S('#0d1114', { g: 1 }));
    T.wave([[X(3.12), 0], [X(3.16), 0.45], [X(3.35), 0.7], [X(3.75), 0.84], [X(4.35), 0.88], [X(4.55), 0.5], [X(4.7), 0]], [[X(3.12), 0], [X(3.16), -0.45], [X(3.35), -0.7], [X(3.75), -0.84], [X(4.35), -0.88], [X(4.55), -0.5], [X(4.7), 0]], S(c => { const q = c.createLinearGradient(X(3.1), 0, X(4.7), 0); q.addColorStop(0, '#24383b'); q.addColorStop(0.35, '#3f6263'); q.addColorStop(1, '#1f3135'); return q; }, { g: 1 }));
    for (const s of [1, -1]) { T.poly([[X(4.5), s * 0.9], [X(4.66), s * 0.6], [X(4.8), s * 0.42], [X(5.15), s * 0.45], [X(5.4), s * 0.6], [X(5.45), s * 0.84], [X(5.1), s * 0.9]], S('#223438', { g: 1 })); T.line([[X(3.25), s * 0.52], [X(4.1), s * 0.3]], 0.025, BLACK); }
    T.line([[X(4.8), 0], [X(6.9), 0]], 0.015, S('#262d31')); T.line([[X(1.0), -0.7], [X(1.0), 0.7]], 0.01, S('#1a46ae'));
  }
  const ds = lead ? [0, 0.01, 0.03, 0.07, 0.13, 0.2, 0.3, 0.4, 0.46, 0.54, 0.62, 0.7, 0.79, 0.91, 1.1, 1.32, 1.52, 1.72, 1.92, 2.13, 2.35, 2.6, 2.85, 3.1, 3.35, 3.6, 3.9, 4.2, 4.5, 4.8, 5.1, 5.4, 5.8, 6.2, 6.6, 7, 7.4, 7.8, 8.2, 8.7, 9.2, 12, 16, 20, 25.82] : [0, 3, 6, 9, 12, 15, 18, 21, 24.64];
  // 鼻先の下の白い所（あご）は前から見た図を貼る
  const J = lead ? new Art(-1.1, 1.1, 0.2, 1.0, 60, IV) : null;
  if (lead) { J.poly([[-0.42, 0.44], [-0.2, 0.5], [-0.13, 0.62], [0.13, 0.62], [0.2, 0.5], [0.42, 0.44], [0.55, 0.2], [-0.55, 0.2]], S('#a99a74')); for (const s of [1, -1]) { J.circ(s * 0.3, 0.7, 0.028, S('#3a3a38')); J.line([[s * 0.45, 0.42], [s * 1.1, 0.5]], 0.02, S('#a7a399')); for (let i = 0; i < 4; i++) J.circ(s * (0.62 + i * 0.09), 0.4, 0.02, S('#33322f'), 0.035); } }
  const R = ds.map(d => [d, ring(lead ? d : 30)]), cus = swatch(CU), blu = swatch(BL), dkb = swatch(S('#2a2928')), nl = R[0][1].length;
  for (const s of [1, -1]) for (let i = 0; i + 1 < R.length; i++) for (let j = 0; j + 1 < nl; j++) {
    const v = (m, q) => [X(R[m][0]), s * R[m][1][q][0], R[m][1][q][1]], q = [v(i, j), v(i, j + 1), v(i + 1, j + 1), v(i + 1, j)];
    const chin = lead && ds[i + 1] < 0.8, uv = j < 4 && chin ? q.map(p => J.uv(p[1], p[2])) : j < 2 ? q.map(() => dkb) : j < 11 ? q.map(p => a.uv(p[0], p[2])) : j === 11 ? q.map(() => cus) : q.map(p => T.uv(p[0], p[1]));
    b.quadUV(q, uv, j < 2 ? [chin ? 1 : 0, 0, -1] : j >= 11 ? [0.05, s * 0.05, 1] : [0.05, s, 0.02]);
  }
  // 端のふた（鼻の先は、上が青、下が白）
  for (const [m, sx] of [[0, 1], [R.length - 1, -1]]) { const r = R[m][1], x = X(R[m][0]), c = [x, 0, lead && m === 0 ? 0.93 : 2]; for (const s of [1, -1]) for (let j = 1; j + 1 < nl; j++) b.tri(c, [x, s * r[j][0], r[j][1]], [x, s * r[j + 1][0], r[j + 1][1]], lead && m === 0 ? (j < 11 ? swatch(IV) : j === 11 ? cus : blu) : dkb, [sx, 0, 0]); if (lead && m === 0) b.quad([x, -r[1][0], r[1][1]], [x, r[1][0], r[1][1]], [x, r[1][0], 0.93], [x, -r[1][0], 0.93], swatch(IV), [1, 0, 0]); }
  const dk = swatch(S('#232425')), md = swatch(S('#54585c'));
  for (const x of bog) for (const w of [-1.25, 1.25]) b.wheel(x + w, 0.43, 0.8, 0.13, RAILW, 16);
  b.box(x0 + 0.5, lead ? X(3) : x1 - 0.5, -1.3, 1.3, 0.24, 0.32, dk);
  b.box(x0 - 0.18, x0, -1.35, 1.35, 0.5, 3.45, dk); if (!lead) b.box(x1, x1 + 0.18, -1.35, 1.35, 0.5, 3.45, dk);
  if (pan) { for (const x of [-10.2, -5.4]) dome(b, x - 0.6, x + 0.6, 0.9, 3.58, 0.32, blu, 0.2); for (const s of [1, -1]) b.box(-9.4, -6.2, Math.min(s * 1.12, s * 1.18), Math.max(s * 1.12, s * 1.18), 3.55, 3.98, blu); pantograph(b, -7.8, 3.62, 0.95); }
  else if (!lead) b.box(-9.8, -8.6, -0.55, 0.55, 3.6, 3.7, md);
  if (lead) for (const m of ['HEAD', 'TAIL']) b.lamp(1, m === 'HEAD' ? 1.08 : 1.13, m === 'HEAD' ? 1.2 : 1.24, m === 'HEAD' ? 1.62 : 1.83, m === 'HEAD' ? 1.74 : 1.88, MAT[m]);
  return b.done(L, 3.38, 3.8);
}

const meshes = {
  mVan: van(), mBox: nbox(), mHatch: hatch(), mPrius: prius(), mSuv: suv(), mKeiTruck: keiTruck(), mBus: bus(), mCoach: coach(), mTruck: truck(),
  mAitramA: shared('t', () => aitram(true)), mAitramB: shared('t', () => aitram(false)), mKiha: kiha(),
  // 521 系は、パンタグラフのある車両 a・ない車両 b と、左側が海（青）・山（緑）の 2 通り
  m521a: shared('s', () => e521(true, 'sea')), m521aH: shared('h', () => e521(true, 'hill')),
  m521b: shared('s', () => e521(false, 'sea')), m521bH: shared('h', () => e521(false, 'hill')),
  mE7a: e7(true), mE7m: shared('m', () => e7(false)), mE7p: shared('m', () => e7(false, true)),
};
return { meshes, color: colorCv, mask: maskCv, size: [ATLAS, ATLAS_H], used };
}
