// WebGPU 版のビューア（gpu.html）の描くシェーダー（WGSL の文字列）: 大気とかすみ（ATMO_BASE_WGSL、かすみの表を作る AERIAL_CS）、
// 地面（GLOBE_WGSL）、Flyover の建物とスプラット（FLY_WGSL）、スプラットを重ねたあとの合成（OIT_WGSL）、ミップマップ（MIP_WGSL、
// HEVC のコマから写す EXT_WGSL）。夜景・水面・?light=・季節の色の部品（gpu-night.js などの WGSL）をここで組み合わせる。
// gpu-render.js から切り出したもの（中身は前と同じ）。gpuRenderWGSL の o は、gpu-render.js の「見た目の設定」で決めた値:
// light、NIGHT、NIGHTLIKE、DUSK_K、WATER、SHADOWS・SHADOW_N（建物の影）、WINDOWS_ON・NIGHT_T（窓の明かり）、HDR・HDR_NIGHT
// （浮動小数点の画面）、ATMO・HAZE_LOBES（大気）、season（季節の色）、CLIPD（三角形を切る面を使うか）、DAY_LOOK
// （gpu-day-look.js を読み込んでいるか）、CLOUDS（雲の量）、WAVE_WIND（風速）、num（URL の数を読む関数）
'use strict';
function gpuRenderWGSL(o) {
const { RAD, norm, ecef } = GM;
const { light, NIGHT, NIGHTLIKE, DUSK_K, WATER, SHADOWS, SHADOW_N, WINDOWS_ON, NIGHT_T, HDR, HDR_NIGHT, ATMO, HAZE_LOBES, season,
  CLIPD, DAY_LOOK, CLOUDS, WAVE_WIND, num, CLOUD_STYLE = '' } = o;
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
// 雲なしのときは、雲の影もかすみも雲のないもの
const NO_CLOUD_WGSL = 'fn cloudShadow(rel: vec3f) -> f32 { return 1.0; }\nfn cloudAerial(rel: vec3f) -> Aer { return aerialAt(rel); }\n';
const CLOUD = CLOUDS > 0 ? gpuCloudWGSL(CLOUDS, HDR, !light, CLOUD_STYLE) : { fns: NO_CLOUD_WGSL, sky: '' };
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
        // 線形の色（?light= の車など）も、光を当て直した建物と同じく litHdr で（gpu-day-look.js）
        `  let h = ${HDR_NIGHT ? 'toHdr(' : light ? 'litHdr(' : 'untone('}max(l, vec3f(0.0)));\n  if (fr.cam0.w < 1.5) { return h; }\n  return max(h * t + s, vec3f(0.0));`)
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
@group(0) @binding(10) var lampTex: texture_2d<f32>;  // 夜景: 左半分はいちばん近い街灯までのずれ、右半分は建物（osm.py の OSM.lamps。補間しない）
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
      ? 'let landHdr = litHdr(max(lightLin(base, meshLit(base, sh.r), n) * cloudShadeLin(sh.r, cloudShadow(i.rel)), vec3f(0.0)));\n  return vec4f(atmoApplyHdr(waterLin(landHdr, base, area, road, n, i.rel, i.local, fp, cloudShadow(i.rel) * sunVis), i.at, i.as_), 1.0 - waterMask);'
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
      ? 'let landHdr = litHdr(max(lightLin(rgb, meshLit(rgb, sh.r), n) * cloudShadeLin(sh.r, cloudShadow(i.rel)), vec3f(0.0)));\n  return vec4f(atmoApplyHdr(waterLin(landHdr, rgb, area, road, n, i.rel, i.local, fp, cloudShadow(i.rel) * sunVis), i.at, i.as_), 1.0 - waterMask);'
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
// sdepth: 木（スプラット）の奥行き。濃さ a で重みをつけた -log2(奥行き) と a の和（被写界深度が、木のある所の距離に使う。
// 木は奥行きを書かないので、なければ木の後ろの遠い山の距離でぼけた）
struct OitOut { @location(0) accum: vec4f, @location(1) reveal: f32, @location(2) sdepth: vec2f };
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
  // 街灯の光は、木と、壁に重なったスプラットにも当てる
  let fpS = length(fwidth(i.rel));
  let hgS = groundHeight(i.local);
  let base = pow(cloudShade(lightRgb(linearToSrgb(lin), lit, n), lit, cloudShadow(i.rel)), vec3f(2.2));
  let vegS = vegOf(linearToSrgb(lin));
  let albS = clamp(base / max(fr.lsky.xyz, vec3f(1e-4)), vec3f(0.0), vec3f(0.6));
  let lampS = (lampLight(i.local, n, max(hgS, 0.0), albS, vegS, 0.0) * (1.0 - smoothstep(2.0, 6.0, fpS)) + spillLight(i.local, n, hgS, linearToSrgb(lin), albS))
            * select(0.0, 1.0, u.p.w > 0.5) * ${NIGHT_GAIN} * ${f4(DUSK_K)};
  let rgb = atmoApplyLin(base + lampS
                         + win * ${NIGHT_GAIN} * clamp(0.15 + 6.0 * dot(lin, vec3f(0.2126, 0.7152, 0.0722)), 0.15, 1.5),   // 鉄骨の色の明るさで濃淡（平らな橙の板にならないよう）
                         i.at, i.as_ + nightHaze() * (1.0 - i.at));`
          : `let rgb = ${HDR ? 'atmoApplySrgb(' : 'atmoApply('}cloudShade(lightRgb(linearToSrgb(lin), lit, n), lit, cloudShadow(i.rel)), i.at, i.as_);`}
  let a = i.color.a * t.a;
  let w = oitWeight(a, i.pos.z);
  var o: OitOut;
  o.accum = vec4f(rgb * a * w, a);
  o.reveal = a * w;
  o.sdepth = vec2f(a * -log2(max(i.pos.z, 1e-30)), a);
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

return { LUT, CLOUD, ATMO_BASE_WGSL, ATMO_WGSL, AERIAL_CS, GLOBE_WGSL, WATER_WGSL, FLY_WGSL, OIT_WGSL, MIP_WGSL, EXT_WGSL };
}
