// WebGPU 版のビューア（gpu.html）の、昼の色合い google と ?light=（朝・夕方・曇り）のために足した描き方。
// ?light= のない昼の apple（Apple マップの色合いそのもの）では使わない（gpu-render.js の PLAIN_APPLE）。
// ここにあるのは、gpu-render.js と gpu-reflect.js がシェーダーに入れる部品（WGSL の文字列）と、かすみの強さを決める計算:
// - DAY_ATMO_HDR_WGSL・DAY_ATMO_SRGB_WGSL: 浮動小数点の画面に描くときの、かすみのかけ方（atmoApplyHdr、atmoApplySrgb）
// - DAY_CLOUD_SHADE_WGSL: 青みのある空の光が残る雲の影（cloudShadeDay、cloudShadeLin）
// - dayOitUntoneWGSL: 木（スプラット）を重ねたあとの色を、浮動小数点の画面の値に戻す
// - dayAerial: カメラの高さで変えるかすみの強さ
// - DAY_REFLECT: 昼の水面の映り込みの部品
'use strict';

// 浮動小数点の画面に描くときの、かすみのかけ方。
// atmoApplyHdr: 浮動小数点の値 h に、かすみ（透けぐあい t と足す空気の光 s）をかける。大気がない（fr.cam0.w が 1 以下）ならそのまま。
// atmoApplySrgb: 木の色（sRGB）用（夜景では使わない）。木は重ね合わせを前と同じ 0〜1 の値で平均したいので、かすみをかけたあと
// 明るさの曲線をかけて 0〜1 に戻しておく（重ねたあとに dayOitUntoneWGSL で浮動小数点の値に戻す）
// litHdr: ?light=（朝・夕方など）で光を当て直した線形の色を、浮動小数点の画面の明るさにする。光を当て直した色は画面の明るさ
// （0〜1）で、明るさの曲線の逆（untone）で戻すと、0.8 までは画面に出す明るさがそのまま（?hdr=0 と同じ）だが、1 に近いほど
// 急に大きくなる（0.9 で 1.8、0.95 で 2.9、0.999 で 7）。夕日の当たる白っぽい壁が 3〜7 倍に光り、にじみ（2.6 を超えた所）で
// 街じゅうが白く光った。0.8 から上は、そこでの傾き（4.6）のまま真っすぐ延ばす（1 で 1.9、1.2 で 2.8。にじむのは 1.15 から上。
// 夜景の toHdr と同じ組み立て）
const DAY_ATMO_HDR_WGSL = `fn litHdr(l: vec3f) -> vec3f {
  return untone(min(l, vec3f(0.8))) + max(l - 0.8, vec3f(0.0)) * 4.6;
}
fn atmoApplyHdr(h: vec3f, t: vec3f, s: vec3f) -> vec3f {
  if (fr.cam0.w < 1.5) { return max(h, vec3f(0.0)); }
  return max(h * t + s, vec3f(0.0));
}
`;
const DAY_ATMO_SRGB_WGSL = `fn atmoApplySrgb(c: vec3f, t: vec3f, s: vec3f) -> vec3f {
  if (fr.cam0.w < 1.5) { return clamp(c, vec3f(0.0), vec3f(1.0)); }
  return pow(tone(untone(pow(max(c, vec3f(0.0)), vec3f(2.2))) * t + s), vec3f(1.0 / 2.2));
}
`;

// 雲の影。cs は雲の影（cloudShadow。1 が日なた）、lit は撮ったときの日なた（1）・日かげ（0）。
// cloudShadeDay: 写真の色 c（sRGB）の日なたの所だけ、青い空の光が残るように暗くする。写真にもとからある濃い日かげ（暗い所や、
// 暗くて青みのある所）には二重に掛けない
// cloudShadeLin: 線形の値に掛ける倍率（?light= のとき）。影の中は空の光だけになるので、青みを残す
const DAY_CLOUD_SHADE_WGSL = /* wgsl */`
fn cloudShadeDay(c: vec3f, lit: f32, cs: f32) -> vec3f {
  let y = dot(c, vec3f(0.2126, 0.7152, 0.0722));
  let photoLit = smoothstep(0.10, 0.34, y) * (1.0 - smoothstep(0.03, 0.11, c.b - c.r) * (1.0 - smoothstep(0.25, 0.45, y)));
  let s = (1.0 - cs) * clamp(lit, 0.0, 1.0) * photoLit;
  return c * mix(vec3f(1.0), vec3f(0.54, 0.60, 0.68), s);
}
fn cloudShadeLin(lit: f32, cs: f32) -> vec3f {
  return mix(vec3f(1.0), vec3f(0.24, 0.30, 0.40), (1.0 - cs) * clamp(lit, 0.0, 1.0));
}
`;

// 明るさの曲線の逆（gpu-atmo.js の untone と同じ式）。木を重ねるシェーダーには大気の部品が入っていないので、ここで持つ。
// oitUntoneHue: 明るい色（いちばん大きい成分が 0.7〜0.95 より上）だけ、色ごとではなく明るさで戻し、色の比はそのままにする。
// 色ごとに戻すと、白に近い色（白線や標識のスプラット）は 1 に近い色の成分だけが何倍にも大きくなり（0.95 で 3 倍ほど、
// 0.999 で 7 倍ほど）、半分透けた所で下の画面と重ねると青だけが強く残って、青く光って見えた。暗い色（木の葉）は前のまま
// （明るさで戻すと、緑が青っぽく濃くなった）
function dayOitUntoneWGSL(aces) {
  return `fn oitUntone(y0: vec3f) -> vec3f {
  ${aces ? `let y = min(y0, vec3f(0.999));
  let a = y * 2.43 - 2.51;
  let b = y * 0.59 - 0.03;
  let c = y * 0.14;
  return (-b - sqrt(max(b * b - 4.0 * a * c, vec3f(0.0)))) / (2.0 * a);`
  : 'return -log(max(1.0 - y0, vec3f(1e-4)));'}
}
fn oitUntoneHue(c: vec3f) -> vec3f {
  let l = max(dot(c, vec3f(0.2126, 0.7152, 0.0722)), 1e-5);
  let hi = smoothstep(0.7, 0.95, max(max(c.r, c.g), c.b));
  return mix(oitUntone(c), c * (oitUntone(vec3f(l)).x / l), hi);
}`;
}

// かすみの強さ [遠く, 近く, 距離 km] をカメラの高さ h [km] で決める。低い所から中くらいの高さでは、水平線まで空へなめらかに
// 溶かす。高さ 8〜30 km にかけて、遠くのかすみを 0.4 倍まで弱めて、宇宙から見たときに地面全体が白くならないようにする
// （?aerial= などを付けたときは、その値 atmo をそのまま使う）
function dayAerial(h, atmo, explicit) {
  if (explicit) return [atmo.aerial, atmo.aerialNear, atmo.aerialKm];
  const k = Math.min(Math.max((h - 8) / 22, 0), 1), s = k * k * (3 - 2 * k);
  return [1.0 + (0.4 - 1.0) * s, 0.72 + (1.0 - 0.72) * s, 18 + (100 - 18) * s];
}

// 昼の水面の映り込み（gpu-reflect.js の day のとき）。夜とは次の所を変える:
// - jitter: 面を傾ける乱数は画素ごと（夜は水面の位置の区画ごと）で、傾きも小さく（0.01 まで）。橋や対岸のビルが崩れずに映る
// - start: 進み始める所を画素ごとに少しずらす（同じ距離から進むと、当たる所が同心円の模様になった）
// - refine: 当たったら、前の点との間を 4 回半分に分けて当たった所を詰める（当たる所が段々になるのを防ぐ）
// - edge: 画面の縁で弱める幅
// - hit: 当たった所の色（夜と違い、明かりの割合 lit は使わない）
// - composite: 水の色と映った色を、Fresnel の割合（0.06〜0.48）で混ぜる。浮動小数点の画面では、1.8 を超える太陽の照り返しは
//   混ぜずにそのまま残す
const DAY_REFLECT = {
  jitter: `let h1 = hash2(vec2f(px));
  let h2 = hash2(vec2f(px) + vec2f(17.3, 31.7));
  let sig = min(sqrt(wv.z) * 0.5, 0.010);`,
  start: ' * (0.8 + 0.4 * h1)',
  refine: `var lo = prevT;
        var hi = t;
        for (var b = 0; b < 4; b++) {
          let mid = 0.5 * (lo + hi);
          let mq = rel + r * mid;
          let mcl = p.vp * vec4f(mq, 1.0);
          if (mcl.w <= 0.0) { break; }
          let mn2 = mcl.xy / mcl.w;
          if (abs(mn2.x) > 1.0 || abs(mn2.y) > 1.0) { break; }
          let msp = vec2i(vec2f((mn2.x * 0.5 + 0.5), (0.5 - mn2.y * 0.5)) * vec2f(size));
          let msd = depthAt(clamp(msp, vec2i(0), size - 1));
          if (msd > 0.0 && near / msd < mcl.w) { hi = mid; hitUv = mn2; hitSp = msp; }
          else { lo = mid; }
        }`,
  edge: '0.14',
  hit: hdr => hdr ? `hit = max(s4.rgb, vec3f(0.0));
          found = 1.0;` : `hit = pow(s4.rgb, vec3f(2.2));
          found = 1.0;`,
  composite: hdr => hdr ? `let glintKeep = max(base - vec3f(1.8), vec3f(0.0));
  let baseC = min(base, vec3f(1.8));
  var outc = base;
  if (found > 0.5) {
    let rMix = clamp(F * 1.15, 0.06, 0.48) * hitEdge * water * p.misc.y;
    outc = mix(baseC, hit, rMix) + glintKeep;
  }
  return vec4f(outc, 1.0);` : `var outc = base;
  if (found > 0.5) {
    let rMix = clamp(F * 1.15, 0.06, 0.48) * hitEdge * water * p.misc.y;
    outc = mix(base, hit, rMix);
  }
  return vec4f(pow(max(outc, vec3f(0.0)), vec3f(1.0 / 2.2)), 1.0);`,
};
