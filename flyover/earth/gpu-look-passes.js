// WebGPU 版のビューア（gpu.html）で、夜景（?light=night・dusk）と、昼の google・?light= のときに、描いた画面に足す効果を
// まとめたもの。?light= のない昼の apple（Apple マップの色合いそのもの）では使わない（光のにじみは ?bloom=1 のときだけ）。
// - 光のにじみ（gpu-bloom.js）と、浮動小数点の画面に明るさの曲線をかけて画面の色に戻すパイプライン
// - 夜景の間接光（gpu-night-gi.js）、水面の映り込み（gpu-reflect.js）、3D の霧（gpu-volfog.js）、点の明かりのきらめき
//   （gpu-light-sprites.js）
// makeLookPasses の o: format（画面の形式）、sceneFmt（いったん描く画像の形式）、params・num（URL の値）、settings（gpu-settings.js
// の値）、wavesWGSL（波の関数）、waveView・waveSampler（波の画像）
'use strict';
function makeLookPasses(device, o) {
  const { format, sceneFmt: SCENE_FMT, params, num, wavesWGSL, waveView, waveSampler } = o;
  const { NIGHT, NIGHTLIKE, HDR, HDR_NIGHT, WATER, BLOOM, BLOOM_EXPLICIT, DUSK_K, ATMO } = o.settings;
  const { clamp } = GM;
  const bloom = BLOOM ? makeBloom(device, format, NIGHTLIKE, HDR, ATMO.aces) : null;
  // 浮動小数点の画面に明るさの曲線をかけて画面の色に戻すパイプライン（にじみを使わないとき。?bloom=0 や apple の昼）
  const hdrTonePipe = HDR ? (() => {
    const m = device.createShaderModule({ code: /* wgsl */`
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
@fragment fn fs(i: V) -> @location(0) vec4f {
  var o = max(textureSample(tex, samp, i.uv).rgb, vec3f(0.0));
  ${NIGHTLIKE ? `let oy = dot(o, vec3f(0.2126, 0.7152, 0.0722));
  o = mix(o, vec3f(oy), smoothstep(2.5, 10.0, oy) * 0.45);` : ''}
  o = ${ATMO.aces ? 'clamp((o * (2.51 * o + 0.03)) / (o * (2.43 * o + 0.59) + 0.14), vec3f(0.0), vec3f(1.0))' : '1.0 - exp(-o)'};
  var srgb = pow(max(o, vec3f(0.0)), vec3f(1.0 / 2.2));
  ${NIGHTLIKE ? `let ny = dot(srgb, vec3f(0.2126, 0.7152, 0.0722));
  let nk = 1.0 - smoothstep(0.02, 0.1, ny);
  srgb = srgb * mix(vec3f(1.0), vec3f(0.8, 0.95, 1.3), nk) + vec3f(0.0, 0.006, 0.014) * nk;` : ''}
  return vec4f(srgb, 1.0);
}` });
    return device.createRenderPipeline({ layout: 'auto', vertex: { module: m, entryPoint: 'vs' },
      fragment: { module: m, entryPoint: 'fs', targets: [{ format }] }, primitive: { topology: 'triangle-list' } });
  })() : null;
  // 夜景の間接光（gpu-night-gi.js）。?gi=0 で使わない、?gi=1.5 などで強さ（既定 1）
  const NIGHT_GI = NIGHT && params.get('gi') !== '0' ? Math.max(num('gi', 1), 0) : 0;
  const nightGI = NIGHT_GI > 0 && typeof makeNightGI === 'function' ? makeNightGI(device, SCENE_FMT, HDR_NIGHT) : null;
  // 水面の映り込み（gpu-reflect.js）。夜（明かり・空）と昼（建物・橋・雲、google または ?light= のみ）。?reflect=0 で使わない
  const reflectNight = NIGHT && params.get('reflect') !== '0' ? makeReflect(device, SCENE_FMT, wavesWGSL, HDR, false) : null;
  const reflectDay = WATER && !NIGHT && params.get('reflect') !== '0' ? makeReflect(device, SCENE_FMT, wavesWGSL, HDR, true) : null;
  const REFLECT_K = num('reflect', 1) > 0 && params.get('reflect') !== '1' ? num('reflect', 1) : 1;
  // 映った明かり（明るい画素）の割合（?reflectLight=、0 で Fresnel のまま）
  const REFLECT_LIGHT = clamp(num('reflectLight', 0.6), 0, 1);
  // 夜景の 3D の霧と光のドーム（gpu-volfog.js）。?volfog=0 で使わない、?volfog=1.5 などで濃さ（既定 1）
  const VOL_FOG = NIGHT && params.get('volfog') !== '0' ? Math.max(num('volfog', 1), 0) : 0;
  const volFog = VOL_FOG > 0 && typeof makeVolFog === 'function' ? makeVolFog(device, SCENE_FMT, HDR_NIGHT) : null;
  // 夜景の点の明かりのきらめき（gpu-light-sprites.js）。?sprites=0 で使わない、?sprites=1.5 などで強さ（既定 1）
  const LIGHT_SPRITES = NIGHT && params.get('sprites') !== '0' ? Math.max(num('sprites', 1), 0) : 0;
  const lightSprites = LIGHT_SPRITES > 0 && typeof makeLightSprites === 'function' ? makeLightSprites(device, SCENE_FMT, HDR_NIGHT) : null;
  const activeReflect = (look, light) => reflectNight || (reflectDay && (look === 'google' || !!light) ? reflectDay : null);
  // それぞれのパスに渡す値。s は gpu-render.js の screenU（画面の行列、区切りの点と時刻、カメラのまわりの夜の明るさ、高さ）
  const reflectU = s => ({ vp: s.vp, ivp: s.ivp, nup: s.nup, ngrid: s.ngrid, near: s.near, strength: REFLECT_K, light: REFLECT_LIGHT });
  const giU = s => ({ ivp: s.ivp, near: s.near, strength: NIGHT_GI * DUSK_K, time: s.nup[3], cityGlow: s.cityGlow });
  const volFogU = s => ({ ivp: s.ivp, nup: s.nup, ngrid: s.ngrid, near: s.near, camAlt: s.camAlt, strength: VOL_FOG * DUSK_K, cityGlow: s.cityGlow });
  const spriteU = s => ({ vp: s.vp, ivp: s.ivp, near: s.near, strength: LIGHT_SPRITES * DUSK_K, time: s.nup[3] });
  return {
    bloom, hdrTonePipe,
    // いったん画像に描いてから重ねる必要があるか（光芒と浮動小数点の画面のほかに）
    any: !!(bloom || reflectNight || reflectDay || nightGI || volFog || lightSprites),
    activeBloom: look => !!(bloom && (NIGHTLIKE || BLOOM_EXPLICIT || look === 'google')),
    // 描いた画面 src（scene は描いたままの画像。きらめきが使う）に、夜景の間接光・水面の映り込み・3D の霧・点の明かりの
    // きらめきを足して、足した画面を返す。s は screenU、look と light は今の色合いと光
    apply(enc, src, depth, ms, w, h, s, scene, look, light) {
      const refl = activeReflect(look, light);
      if (nightGI) src = nightGI.apply(enc, src, depth, ms, w, h, giU(s));
      if (refl) src = refl.apply(enc, src, depth, ms, w, h, waveView, waveSampler, reflectU(s));
      if (volFog) src = volFog.apply(enc, src, depth, ms, w, h, volFogU(s));
      if (lightSprites) src = lightSprites.apply(enc, src, depth, ms, w, h, spriteU(s), scene);
      return src;
    },
    // スクリーンショット用（1 回だけ。使った画像は chains を destroy する）
    applyOnce(enc, src, depth, w, h, s, scene, look, light) {
      const refl = activeReflect(look, light), chains = [];
      const step = c => { chains.push(c); src = c.tex; };
      if (nightGI) step(nightGI.applyOnce(enc, src, depth, false, w, h, giU(s)));
      if (refl) step(refl.applyOnce(enc, src, depth, false, w, h, waveView, waveSampler, reflectU(s)));
      if (volFog) step(volFog.applyOnce(enc, src, depth, false, w, h, volFogU(s)));
      if (lightSprites) step(lightSprites.applyOnce(enc, src, depth, false, w, h, spriteU(s), scene));
      return { src, chains };
    },
  };
}
