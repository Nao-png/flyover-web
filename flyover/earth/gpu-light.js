// WebGPU 版のビューア（gpu.html）の ?light=（朝・夕方・曇り・夜景・夕暮れ・?sun=）で、写真の影を取り除いて今の光で
// 照らし直すシェーダーの部品（lightLin、lightRgb、meshLit。WGSL の文字列）。gpuLightWGSL の o: light（gpu-render.js の
// LIGHTS の 1 つ。なければ写真の色のまま）、night（夜景で窓に明かりをともすか）
'use strict';
function gpuLightWGSL(o) {
  const { light, night: NIGHT } = o;
  const { RAD } = GM;
  const f4 = x => x.toFixed(5);
  // 光の描き直し（今のビューアの lightApply を WGSL に）。c は sRGB、lit は撮ったときの日なた（1）・日かげ（0）、
  // n は面の向き（地球の座標の軸。画面上の位置の変化から求める）
  const LIGHT_WGSL = !light ? 'fn lightRgb(c: vec3f, lit: f32, n: vec3f) -> vec3f { return c; }' : (() => {
    const s = light.sun && light.sun.map(d => d * RAD);
    const sunENU = s ? [Math.sin(s[0]) * Math.cos(s[1]), Math.cos(s[0]) * Math.cos(s[1]), Math.sin(s[1])] : [0, 0, 1];
    return /* wgsl */`
  // 線形の値で返す（写真の色 c は sRGB。2.2 乗で線形に戻す。かすみ（atmoApplyLin）と同じ）
  const LUMA = vec3f(0.2126, 0.7152, 0.0722);
  // 写真の画素の位置の、日かげの明るさ / 日なたの明るさ（線形の明るさ。日の当たり方の画像の日なたと日かげで分けて平均する）。
  // まわり 3 つの輪（48・192・768 テクセル、それぞれ 4 点。輪ごとに 45° ずつ回す）と真ん中を、ミップマップの粗い段（輪の半径の 1/3 ほどの平均）で引き、
  // 外の輪ほど軽く（1・0.5・0.25）重ねる。輪をいつも全部使うので、比は画素ごとになめらかに変わる（日なたが見つかった輪だけを
  // 使うと、輪の切り替わりで境目が出る）。近くで見る細かいタイルは写真のテクセルが細かく、前の 24・96 テクセルの輪では
  // 大きな日かげの中で日なたに届かず、今までの倍率に戻って白く浮いた。y は確かさ（日なたと日かげの重みの小さいほうで 0〜1。
  // 0 なら今までの倍率。間はなめらかに混ぜる）
  fn localShade() -> vec2f {
    let ts = vec2f(textureDimensions(tex));
    var sl = 0.0; var wl = 0.0; var ss = 0.0; var ws = 0.0;
    for (var ring = 0; ring < 3; ring++) {
      let fr_ = f32(ring);
      let r = 48.0 * exp2(2.0 * fr_);
      let lev = 4.0 + 2.0 * fr_;
      let w = exp2(-fr_);
      for (var t = 0; t < 5; t++) {
        if (ring > 0 && t == 4) { break; }
        let a = f32(t) * 1.5707963 + fr_ * 0.7853982;
        let o = select(vec2f(cos(a), sin(a)) * r, vec2f(0.0), t == 4) / ts;
        let q = shUV + o;
        var y: f32;
        if (shMode == 2u) { y = pow(textureSampleLevel(tex, samp, q, lev).r, 2.2); }
        else { y = dot(pow(textureSampleLevel(tex, samp, q, lev).rgb, vec3f(2.2)), LUMA); }
        let m = clamp(textureSampleLevel(shadeTex, samp, q, lev).r, 0.0, 1.0) * w;
        let m0 = w - m;
        sl += y * m; wl += m; ss += y * m0; ws += m0;
      }
    }
    let conf = smoothstep(0.1, 0.6, min(wl, ws));
    if (conf <= 0.0) { return vec2f(0.0); }
    return vec2f(clamp((ss / ws) / max(sl / wl, 1e-4), 0.0, 1.0), conf);
  }
  fn lightLin(c: vec3f, lit0: f32, n: vec3f) -> vec3f {
    let lit = clamp(lit0, 0.0, 1.0);
    ${light.check ? 'return vec3f(lit);' : ''}
    let east = u.east.xyz;
    let north = u.north.xyz;
    let up = cross(east, north);
    // 撮ったときの太陽（u.sun0。東・北・上の向き。w が 0 なら分からない）に対する面の向き。0.25〜2 倍に抑える
    var k = 1.0;
    if (u.sun0.w > 0.5) {
      let s0 = normalize(east * u.sun0.x + north * u.sun0.y + up * u.sun0.z);
      k = clamp(dot(n, s0) / u.sun0.z, 0.25, 2.0);
    }
    // 影を取り除いた色。日かげは日なたの R 0.10・G 0.15・B 0.17 倍ほどに写っている（SHADE）。ただし写真の日かげがそれより
    // 明るい所（ビルの谷間の壁など。まわりの壁の照り返し）では、その倍率で割ると白く飛ぶ（丸の内の壁で、日かげは日なたの
    // 0.6〜0.7 倍だった）。日の当たり方の画像で日かげの画素は、まわりの写真で日かげと日なたの明るさを比べて（localShade）、
    // 割る値をそこまで上げる
    let shade = vec3f(0.10, 0.15, 0.17);
    let litDiv = mix(shade, vec3f(1.0), k);
    var shadeDiv = shade;
    if (lit < 0.99 && shMode > 0u) {
      let est = localShade();
      if (est.y > 0.0) {
        let yS = dot(shade, LUMA);
        let yL = dot(litDiv, LUMA);
        let t = clamp((est.x * yL - yS) / max(yL - yS, 1e-3), 0.0, 1.0) * est.y;
        shadeDiv = mix(shade, litDiv, t);
      }
    }
    // 夜は割る値を 0.35 より小さくしない（夜の弱い光で、日かげの JPEG のノイズや色むらが浮き出ないよう）
    ${NIGHT ? 'shadeDiv = max(shadeDiv, vec3f(0.35));' : ''}
    let albedo = pow(c, vec3f(2.2)) / mix(shadeDiv, litDiv, lit);
    let sunE = normalize(east * ${f4(sunENU[0])} + north * ${f4(sunENU[1])} + up * ${f4(sunENU[2])});
    let sky = 0.65 + 0.35 * dot(n, up);
    let L = fr.lsky.xyz * sky${light.sun ? ' + fr.lsun.xyz * max(dot(n, sunE), 0.0) * sunVis' : ''};
    return albedo * L;
  }
  fn lightRgb(c: vec3f, lit: f32, n: vec3f) -> vec3f { return linearToSrgb(lightLin(c, lit, n)); }
  // メッシュの日の当たり方。植物の色の所（青より赤や緑が強い。緑の木も紅葉も）は、日かげとみなさない。新しい Flyover の
  // 森の地面のメッシュは、上から撮った木の写真で、木の陰で多くが日かげになっている。そのまま日かげを取り除くと 6〜10 倍に
  // 明るくなり、その上に描く木（スプラット）より明るく浮いて見えた。日かげの壁や道は空の光で青っぽく写るので、0 のまま
  fn meshLit(c: vec3f, lit: f32) -> f32 {
    let m = max(c.r, c.g);
    let veg = smoothstep(0.08, 0.3, (m - c.b) / max(m, 0.02));
    return max(lit, veg * 0.85);
  }`;
  })();
  return LIGHT_WGSL;
}
