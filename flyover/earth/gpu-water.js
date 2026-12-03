// WebGPU 版のビューア（gpu.html）の水面: 波の画像を起動時に作る計算（makeWaveData）と、水面を描くシェーダーの部品
// （waterWaves、waterLin。WGSL の文字列）。gpuWaterWGSL の o: light（?light= の光。なければ昼）、hdr（浮動小数点の画面か）、
// wind（風速 [m/s]）、num（URL の値を読む関数。?waves=・?waterRough=・?waterBody=）
'use strict';
// 水面（WATER のとき）。Apple の日の当たり方の画像は水面ではタイルの区画ごとにばらばらな灰色で、日かげを取り除くと
// 6〜10 倍に明るい青緑になり、区画の継ぎはぎも見えた。水面は日かげを取り除かず（写真の水の色を水の中の色とみなし、
// 今の空の光を当てる）、フレネルの式（水の屈折率 1.33、真上から見て 2%）の割合で、反射した向きの空（今の大気の
// skyRadiance。空の描き方と同じ明るさ）と、太陽の照り返し（Beckmann の微小面）を足す。光の量で足してから明るさの曲線（tone）を
// 通して、ほかの所と同じ線形の値で返す。雲は映さない（雲の影は照り返しにだけ掛ける）。
// 水面とみなすのは、水面の画像の赤が 0.3〜0.7 以上で、ほぼ水平（上向きとの内積 0.9〜0.97 以上）の所。道路の画像の高架（緑）の
// 範囲は、海抜（タイルの中心のジオイド高 u.rc.w から）が 6〜10 m より高ければ橋の上として外し、低ければ橋の下の水面として、
// 空と太陽を橋がさえぎる分だけ暗くする（高架の範囲をまるごと外すと、橋の下の水面が前の明るい青緑のままになった。
// 地面からの高さでは見分けられない: 海のタイルは水面の下に垂れた縁があって地面の高さ（lowGround）が低く出る）。
// 海抜で見るので、海抜 6 m より高い川や湖では、橋の下も橋の上と同じく外れる。
//
// 水面の波の画像（WATER のとき）。Tessendorf（2001）の FFT の海面を、1 枚の周期のタイル（WAVE_N² 画素、時間も WAVE_T コマで
// ループ）に起動時に計算する。画素は波の高さの傾き（x・y の 2 つ。rg8snorm に ±WAVE_ENC で詰める）。シェーダーはこのタイルを
// 大きさを変えて何段も重ねる（waterWaves）。
// - スペクトル: Phillips の k^-4 の尾（傾きの分散が波数の対数あたり一定）に、対数の波数で cos² の窓（中心 WAVE_BAND、
//   半幅は段の倍率 WAVE_RATIO）を掛けた帯。隣の段（波数が WAVE_RATIO 倍）の窓と足すとちょうど 1 になるので、段を重ねると
//   切れ目のないスペクトルになる。風速で決まる大きい波の頭打ちは、段ごとの重みでシェーダーが付ける
// - 向きの広がり: Longuet-Higgins の cos^2s(θ/2)（s = WAVE_SPREAD。風下の +x に偏り、風上へはほとんど進まない）
// - 時間: 深い水の分散関係 ω = √(gk)。ループさせるため、タイルの中の波数 n の波の回転数を、n = 3 で 4 回になる
//   √n の比例で整数に丸める（n = 3 で WAVE_CYC 回。段の大きさ L ではループが WAVE_CYC x 2π / √(2π g 3 / L) 秒。帯の上の端の
//   波数 25 でも 1 回りに 11 コマほどあり、コマの間を補間してもなめらか）
// - 傾きの分散（2 軸の和）が 1 になるよう正規化する
// Ray（kuwacom）の水面の調べで知った作り方を、論文の式から書いたもの（コードは使っていない）
const WAVE_N = 128, WAVE_T = 64, WAVE_RATIO = 2.9, WAVE_BAND = 8.5, WAVE_SPREAD = 12, WAVE_ENC = 3, WAVE_CYC = 2;
function fft1(re, im, inv) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const a = (inv ? 2 : -2) * Math.PI / len, wr = Math.cos(a), wi = Math.sin(a);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const ur = re[i + k], ui = im[i + k];
        const vr = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci, vi = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr;
        re[i + k] = ur + vr; im[i + k] = ui + vi;
        re[i + k + len / 2] = ur - vr; im[i + k + len / 2] = ui - vi;
        [cr, ci] = [cr * wr - ci * wi, cr * wi + ci * wr];
      }
    }
  }
}
function makeWaveData() {
  const N = WAVE_N, T = WAVE_T;
  let seed = 20261125;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());
  const fq = i => (i < N / 2 ? i : i - N);
  // 初めの振幅 h0(k)（複素数）
  const h0r = new Float64Array(N * N), h0i = new Float64Array(N * N), cyc = new Float64Array(N * N);
  for (let z = 0; z < N; z++) for (let x = 0; x < N; x++) {
    const nx = fq(x), nz = fq(z), nk = Math.hypot(nx, nz);
    if (nk < 0.5) continue;
    const t = Math.log(nk / WAVE_BAND) / Math.log(WAVE_RATIO);
    const win = Math.abs(t) < 1 ? Math.cos(0.5 * Math.PI * t) ** 2 : 0;
    const spread = Math.abs(Math.cos(0.5 * Math.atan2(nz, nx))) ** (2 * WAVE_SPREAD);
    const amp = Math.sqrt(nk ** -4 * win * spread / 2);
    h0r[z * N + x] = gauss() * amp; h0i[z * N + x] = gauss() * amp;
    cyc[z * N + x] = Math.max(1, Math.round(WAVE_CYC / Math.sqrt(3) * Math.sqrt(nk)));   // ループの間に回る回数
  }
  const sx = new Float32Array(N * N * T), sy = new Float32Array(N * N * T);
  const re = new Float64Array(N * N), im = new Float64Array(N * N), rr = new Float64Array(N), ri = new Float64Array(N);
  for (let f = 0; f < T; f++) {
    // h(k, t) = h0(k) e^{iωt} + conj(h0(-k)) e^{-iωt}。傾き i kx h と i kz h を、実部と虚部に入れて 1 回で逆変換する
    for (let z = 0; z < N; z++) for (let x = 0; x < N; x++) {
      const i = z * N + x, j = ((N - z) % N) * N + (N - x) % N;
      const ph = 2 * Math.PI * cyc[i] * f / T, c = Math.cos(ph), s = Math.sin(ph);
      const hr = h0r[i] * c - h0i[i] * s + h0r[j] * c - h0i[j] * s;
      const hi = h0r[i] * s + h0i[i] * c - (h0r[j] * s + h0i[j] * c);
      const kx = 2 * Math.PI * fq(x), kz = 2 * Math.PI * fq(z);
      // i kx h + i (i kz h) = (-kx hi - kz hr) + i (kx hr - kz hi)
      re[i] = -kx * hi - kz * hr; im[i] = kx * hr - kz * hi;
    }
    for (let z = 0; z < N; z++) {
      rr.set(re.subarray(z * N, z * N + N)); ri.set(im.subarray(z * N, z * N + N));
      fft1(rr, ri, true);
      re.set(rr, z * N); im.set(ri, z * N);
    }
    for (let x = 0; x < N; x++) {
      for (let z = 0; z < N; z++) { rr[z] = re[z * N + x]; ri[z] = im[z * N + x]; }
      fft1(rr, ri, true);
      for (let z = 0; z < N; z++) { re[z * N + x] = rr[z]; im[z * N + x] = ri[z]; }
    }
    sx.set(re, f * N * N); sy.set(im, f * N * N);
  }
  let v = 0;
  for (let i = 0; i < sx.length; i++) v += sx[i] * sx[i] + sy[i] * sy[i];
  const k = 1 / Math.sqrt(v / sx.length);
  const out = new Int8Array(N * N * T * 2);
  for (let i = 0; i < sx.length; i++) {
    out[2 * i] = Math.max(-127, Math.min(127, Math.round(sx[i] * k / WAVE_ENC * 127)));
    out[2 * i + 1] = Math.max(-127, Math.min(127, Math.round(sy[i] * k / WAVE_ENC * 127)));
  }
  return out;
}
function gpuWaterWGSL(o) {
  const { light, hdr: HDR, wind: WAVE_WIND, num } = o;
  const { RAD } = GM;
  const f4 = x => x.toFixed(5);
  // 波: 上の波の画像を 5 段（タイルの大きさ 192 m から 2.9 倍ずつ小さく。帯の中心の波長 22.6・7.8・2.7・0.93・0.32 m）重ねて、
  // 面を傾ける。どの段も同じ画像なので、段ごとに向き（風の向き 40° のまわり）と位置をずらし、2 つ隔てた段が同じ形で入れ子に
  // ならないよう間の 2 段を鏡に映す。段ごとの強さは、風速（?wind=、既定 3 m/s）の Pierson-Moskowitz の風浪のスペクトルで、
  // 波長がピーク（2π / (0.77 g / 風速²)、3 m/s で 7.5 m）より長い段を exp(-1.25 (波長 / ピーク)²) で弱め、全体の傾きの分散を
  // Cox と Munk の値（0.003 + 0.00512 x 風速。3 m/s で 0.018）からさざ波の粗さ（WATER_ROUGH²）を引いた分にする（?waves= で倍率、
  // 0 で平ら）。画面で帯の中心の波長が 3.8〜1.5 画素になる段は消し、消した分の傾きの分散を Beckmann の粗さに足す（遠くで
  // ちらつかず、遠くほど照り返しが広がって光の道になる）。波は地球の 20 km ごとの区切りの点（fr.ngrid）からの位置で決める。
  // 前の値のノイズを重ねたものは、波の形がなく、もやもやした凹凸に見えた
  const WAVE_LAYERS = (() => {
    const amp = num('waves', 1), rough = num('waterRough', 0.06);
    if (amp <= 0) return [];                // ?waves=0: 波なし
    const lp = 2 * Math.PI / (0.77 * 9.81 / (WAVE_WIND * WAVE_WIND));
    const turn = [0, 0.37, -0.29, 0.52, -0.44], off = [[0, 0], [0.31, 0.66], [0.18, 0.24], [0.77, 0.45], [0.57, 0.12]], mirror = [1, 1, -1, -1, 1];
    const ls = turn.map((t, o) => {
      const L = 192 / WAVE_RATIO ** o, lc = L / WAVE_BAND, a = 40 * RAD + t;
      return { L, lc, dx: Math.cos(a), dy: Math.sin(a), m: mirror[o], ox: off[o][0], oy: off[o][1], v: Math.exp(-1.25 * (lc / lp) ** 2),
               period: WAVE_CYC * 2 * Math.PI / Math.sqrt(2 * Math.PI * 9.81 * 3 / L) };
    });
    const total = Math.max(0.003 + 0.00512 * WAVE_WIND - rough * rough, 0.001) * amp * amp;
    const sum = ls.reduce((a, l) => a + l.v, 0);
    for (const l of ls) l.v *= total / sum;
    return ls;
  })();
  const WATER_WGSL = /* wgsl */`
  const WATER_ROUGH = ${num('waterRough', 0.06).toFixed(4)};
  const WATER_BODY = ${Math.min(Math.max(num('waterBody', 0.35), 0), 2).toFixed(3)};
  const WAVE_VAR = ${WAVE_LAYERS.reduce((a, l) => a + l.v, 0).toExponential(5)};   // 波の傾きの分散の合計
  // 波の傾き（東・北）と、画面で細かすぎて消した段の傾きの分散。q: 東・北の位置 [m]、fp: 1 画素の大きさ [m]、t: 時刻 [秒]
  fn waterWaves(q: vec2f, fp: f32, t: f32) -> vec3f {
    var g = vec2f(0.0);
    var lost = 0.0;
    var f = 0.0;
    var s = vec2f(0.0);
  ${WAVE_LAYERS.map(l => {
      const d = `vec2f(${f4(l.dx)}, ${f4(l.dy)})`, e = `vec2f(${f4(-l.dy)}, ${f4(l.dx)})`;
      return `  f = smoothstep(1.5, 3.8, ${f4(l.lc)} / fp);
    s = textureSampleLevel(waveTex, waveSamp, vec3f(vec2f(dot(q, ${d}), ${l.m.toFixed(1)} * dot(q, ${e})) / ${f4(l.L)} + vec2f(${f4(l.ox)}, ${f4(l.oy)}), fract(t / ${f4(l.period)})), 0.0).rg * ${WAVE_ENC.toFixed(1)};
    g += (${d} * s.x + ${e} * (${l.m.toFixed(1)} * s.y)) * (${Math.sqrt(l.v).toExponential(5)} * f);
    lost += ${l.v.toExponential(5)} * (1.0 - f * f);`;
    }).join('\n')}
    return vec3f(g, lost);
  }
  // Beckmann の Smith の G1（Walter ら 2007 の有理式の近似）
  fn beckmannG1(c: f32, m2: f32) -> f32 {
    let a = c / (sqrt(m2) * sqrt(max(1.0 - c * c, 1e-6)));
    if (a >= 1.6) { return 1.0; }
    return (3.535 * a + 2.181 * a * a) / (1.0 + 2.276 * a + 2.577 * a * a);
  }
  fn waterLin(land: vec3f, photo: vec3f, area: vec4f, road: vec4f, n: vec3f, rel: vec3f, local: vec3f, fp: f32, shadow: f32) -> vec3f {
    let east = u.east.xyz;
    let north = u.north.xyz;
    let up = normalize(cross(east, north));
    let sea = dot(local - u.off.xyz, up) - u.rc.w;
    let bridge = smoothstep(0.2, 0.5, road.y);
    let high = smoothstep(6.0, 10.0, sea);
    // 水面の段差: 詳しさの違うタイルは水面の高さが少し違い、タイルの縁から水面の下へ垂れた縁（垂直の面）があるので、低い
    // 所から見ると、その面が暗い帯や青緑の帯の段差に見えた。水面の画像の内側（0.6〜0.9 以上。岸壁の境はぼけて半分ほど）で、
    // 海抜 -1〜-2 m より低い所は、垂直の面も水面として（上向きの面の向きで）描く（Apple の水面は東京湾で海抜 -3〜-5 m ほど）
    let flatW = smoothstep(0.9, 0.97, dot(n, up));
    let stepW = smoothstep(0.6, 0.9, area.x) * (1.0 - smoothstep(-2.0, -1.0, sea));
    let w = smoothstep(0.3, 0.7, area.x) * max(flatW, stepW) * (1.0 - bridge * high);
    if (w <= 0.0 || fr.cam0.w < ${light ? '0.5' : '1.5'}) { return land; }   // 昼は google（大気あり）のときだけ水面を描く
    waterMask = w;
    let under = bridge * (1.0 - high);                   // 橋の下
    // 波で傾けた面の向き
    let pl = fr.ngrid.xyz + rel;
    let wv = waterWaves(vec2f(dot(pl, east), dot(pl, north)), fp, fr.ngrid.w);
    // 段差の垂直の面には波を付けない（波は水平の位置で決めるので、垂直の面では縦の縞になった）。その分は粗さに
    let nw = normalize(up - (east * wv.x + north * wv.y) * flatW);
    let m2 = WATER_ROUGH * WATER_ROUGH + wv.z + (1.0 - flatW) * WAVE_VAR;   // Beckmann の m² は傾きの分散（2 軸の和）
    let v = normalize(rel);
    let cosV = max(dot(-v, nw), 1e-3);
    let F = 0.02 + 0.98 * pow(1.0 - cosV, 5.0);
    var p = fr.cam0.xyz + rel / 1000.0;
    p = normalize(p) * max(length(p), BOTTOM + 0.001);
    let bal = fr.balance.rgb * fr.balance.w;
    // 映る向き（波で地平線より下を向いたら、地平線のすぐ上にする）
    var r = reflect(v, nw);
    r = normalize(r + up * max(0.01 - dot(r, up), 0.0));
    let sky = skyRadiance(p, r, fr.sun.xyz).l * bal * (1.0 - 0.85 * under);
    // 太陽の照り返し（Beckmann の微小面。D・G（Smith、Walter らの近似）・F / (4 cos 視線)。光は太陽の放射照度 x 大気の
    // 透けぐあい）。傾きの分布をガウスにする（GGX は裾が長く、遠くの水面一面に薄い光が残る。Ray の調べで知った選び方）
    let s = fr.sun.xyz;
    let ns = dot(up, s);
    let h = normalize(s - v);
    let nh = max(dot(nw, h), 1e-4);
    let t2 = (1.0 - nh * nh) / (nh * nh);
    let D = exp(-t2 / m2) / (PI * m2 * nh * nh * nh * nh);
    let g1 = beckmannG1(cosV, m2);
    let g2 = beckmannG1(max(dot(nw, s), 1e-3), m2);
    let Fh = 0.02 + 0.98 * pow(1.0 - clamp(dot(h, -v), 0.0, 1.0), 5.0);
    let sunT = transToTop(length(p), dot(normalize(p), s));
    // 太陽のない光（曇り）と橋の下では照り返しなし
    let glint = SOLAR * sunT * D * g1 * g2 * Fh / (4.0 * cosV) * smoothstep(0.0, 0.03, ns) * shadow * bal * (1.0 - under)
              * ${!light || light.sun ? '1.0' : '0.0'};
    // 水の中の色: 写真の水の色に、日かげを取り除かずに今の光を当てたもの（橋の下は空の光がさえぎられる分だけ暗く）。
    // 写真の水の色には、撮った昼の空が映った分が多く入っているので、WATER_BODY 倍に暗くして（?waterBody=、既定 0.35）、
    // 今の空の映り込み（F）を目立たせる。遠くの水面（斜めに見るほど F が大きい）ほど今の空の色になり、手前は写真の青緑が残る
    let body = untone(${light ? 'lightLin(photo, 1.0, up)' : 'pow(max(photo, vec3f(0.0)), vec3f(2.2))'}) * (WATER_BODY * (1.0 - 0.5 * under));
    return mix(land, ${HDR ? 'body * (1.0 - F) + sky * F + glint' : 'tone(body * (1.0 - F) + sky * F + glint)'}, w);
  }`;
  return WATER_WGSL;
}
