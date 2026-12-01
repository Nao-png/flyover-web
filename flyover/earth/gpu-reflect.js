// WebGPU 版のビューア（gpu.html）の夜景の水面の映り込み（画面の上で探す反射。screen-space reflection）。
// 夜の水面の画素は、描くときにアルファへ水面の割合を入れておく（gpu-render.js の nightWater。1 - 水面）。ここでは
// 水面の画素の位置を奥行きから戻し、昼と同じ波（waterWaves）で傾けた面で視線を映して、映った向きへ画面の上を
// 進みながら、奥行きの画像でその点より手前に面がある所（当たった所）を探し、その画素の色を Fresnel の割合で足す。
// 対岸のビルの窓、橋の明かり、塔のライトアップなど、画面に描かれているものがそのまま映る。波で映る向きが画素ごとに
// 揺れるので、明かりは縦に伸びてちぎれた光の帯になる。画面の外や、見つからない所は映さない（夜空はほぼ黒）
'use strict';
function makeReflect(device, format, wavesWGSL, hdr = false, day = false) {
  const STEPS = 40;
  const code = /* wgsl */`
// vp・ivp: カメラを原点にした位置と画面の行列とその逆。nup: カメラの真上の向きと w に波の時刻 [秒]。
// ngrid: 波を決める 20 km ごとの区切りの点からカメラまで [m] と w に 1 画素の角度。misc: x 近い面の距離 [m]、y 強さ、z 明かりの映り込みの割合
struct P { vp: mat4x4f, ivp: mat4x4f, nup: vec4f, ngrid: vec4f, misc: vec4f };
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var<uniform> p: P;
@group(0) @binding(2) var depth: DEPTH_T;
@group(0) @binding(3) var waveTex: texture_3d<f32>;
@group(0) @binding(4) var waveSamp: sampler;
${wavesWGSL}
struct V { @builtin(position) pos: vec4f };
@vertex fn vs(@builtin(vertex_index) i: u32) -> V {
  let q = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return V(vec4f(q * 2.0 - 1.0, 0.0, 1.0));
}
fn depthAt(px: vec2i) -> f32 { return textureLoad(depth, px, 0); }
fn hash2(q: vec2f) -> f32 {
  var v = bitcast<vec2u>(vec2i(q)) * 1664525u + 1013904223u;
  v.x += v.y * 1664525u; v.y += v.x * 1013904223u;
  v ^= v >> vec2u(16u);
  return f32((v.x + v.y * 3u) >> 8u) / 16777216.0;
}
@fragment fn fs(i: V) -> @location(0) vec4f {
  let size = vec2i(textureDimensions(src));
  let px = vec2i(i.pos.xy);
  let c4 = textureLoad(src, px, 0);
  let water = 1.0 - c4.a;
  if (water < 0.01) { return vec4f(c4.rgb, 1.0); }
  let d = depthAt(px);
  if (d <= 0.0) { return vec4f(c4.rgb, 1.0); }
  // 水面の点（カメラからの位置）
  let uv = (vec2f(px) + 0.5) / vec2f(size);
  let ndc = vec4f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, d, 1.0);
  let h = p.ivp * ndc;
  let rel = h.xyz / h.w;
  let dist = length(rel);
  let v = rel / dist;
  let up = p.nup.xyz;
  let east = normalize(cross(vec3f(0.0, 0.0, 1.0), up));
  let north = cross(up, east);
  let pw = rel + p.ngrid.xyz;
  let fp = dist * p.ngrid.w / max(abs(dot(v, up)), 0.05);
  let wv = waterWaves(vec2f(dot(pw, east), dot(pw, north)), fp, p.nup.w);
  // 画面で細かすぎて消した波（wv.z はその傾きの分散）とさざ波の分は、画素ごとの乱数で面を傾ける（遠くの水面が鏡に
  // ならず、明かりが縦に伸びた光の帯になる）。傾きは視線の水平の向きに大きく、横には小さく。乱数は水面の位置の区画
  // （視線の向きに長い）と時刻で決める
  let fwd = normalize(v - up * dot(v, up) + east * 1e-4);
  let side = cross(fwd, up);
  ${day ? `let h1 = hash2(vec2f(px));
  let h2 = hash2(vec2f(px) + vec2f(17.3, 31.7));
  let sig = min(sqrt(wv.z) * 0.5, 0.010);` : `let cellQ = vec2f(dot(pw, side) / max(fp * 1.5, 0.3), dot(pw, fwd) / max(fp * 0.5, 0.1));
  let h1 = hash2(floor(cellQ) + floor(p.nup.w * 4.0) * vec2f(17.0, 31.0));
  let h2 = hash2(floor(cellQ) + vec2f(5.3, 9.1) + floor(p.nup.w * 4.0) * vec2f(13.0, 7.0));
  // 映った向きは傾きの 2 倍ずれる。ビル 1 棟は水面から数度しか見込まないので、傾きは 0.01〜0.025 ほどに抑える（大きいと
  // 映り込みが散って砂のようになった）
  let sig = min(sqrt(wv.z + 0.0004), 0.025);`}
  let jit = fwd * (h1 * 2.0 - 1.0) * sig + side * (h2 * 2.0 - 1.0) * sig * 0.25;
  let nw = normalize(up - (east * wv.x + north * wv.y) - jit);
  let r = reflect(v, nw);
  let cosV = max(dot(-v, nw), 1e-3);
  let F = 0.02 + 0.98 * pow(1.0 - cosV, 5.0);
  if (dot(r, up) <= 0.0) { return vec4f(c4.rgb, 1.0); }
  // 映った向きへ、1.2 倍ずつ伸ばしながら進む（近くは細かく、遠くは粗く）。奥行きは逆向き（手前 1、無限遠 0）で、
  // 距離 = 近い面の距離 / 奥行き
  let near = p.misc.x;
  var t = max(dist * 0.02, 1.0)${day ? ' * (0.8 + 0.4 * h1)' : ''};
  var prevT = 0.0;
  var hit = vec3f(0.0);
  var hitEdge = 0.0;
  var found = 0.0;
  // 当たった所が明かり（明るい画素。にじみを掛ける前の窓は 0.4〜0.5 ほど、明かりのない壁は 0.2 より暗い）なら 1。画面は
  // 8 ビットで 1 で頭打ちなので、本当はずっと明るい窓や街灯も 1 までしか残っていない。そのまま Fresnel（真上から見て 0.02 ほど）を掛けると映った明かりがほとんど見えないので、明かりに当たった
  // ときは割合を misc.z まで上げる（見えている明かりに近い明るさで映る）
  var lit = 0.0;
  // 通った空の画素（奥行き 0）の色。何にも当たらずに画面の外へ出たら、最後に通った空を映す（夕暮れの青い空が映り、
  // 画面の上の端で映り込みが急に途切れない）
  var sky = vec3f(0.0);
  var skyW = 0.0;
  for (var k = 0; k < ${STEPS}; k++) {
    let q = rel + r * t;
    let cl = p.vp * vec4f(q, 1.0);
    if (cl.w <= 0.0) { break; }
    let n2 = cl.xy / cl.w;
    if (abs(n2.x) > 1.0 || abs(n2.y) > 1.0) { break; }
    let sp = vec2i(vec2f((n2.x * 0.5 + 0.5), (0.5 - n2.y * 0.5)) * vec2f(size));
    let sd = depthAt(clamp(sp, vec2i(0), size - 1));
    let rayDist = cl.w;
    if (sd <= 0.0) {
      sky = textureLoad(src, clamp(sp, vec2i(0), size - 1), 0).rgb;
      skyW = 1.0;
    } else {
      let sceneDist = near / sd;
      // 面がこの点より手前にあり、その差が進んだ幅より小さければ当たり（ものの裏へ回り込んだ所は除く）
      if (sceneDist < rayDist && rayDist - sceneDist < max(t * 0.25, 4.0)) {
        var hitUv = n2;
        var hitSp = sp;
        ${day ? `var lo = prevT;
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
        }` : ''}
        let s4 = textureLoad(src, clamp(hitSp, vec2i(0), size - 1), 0);
        if (s4.a > 0.99) {
          // 画面の縁に近いほど弱める（急に切れないよう）
          let edge = smoothstep(0.0, ${day ? '0.14' : '0.12'}, 1.0 - max(abs(hitUv.x), abs(hitUv.y)));
          hitEdge = edge;
          ${day ? (hdr ? `hit = max(s4.rgb, vec3f(0.0));
          found = 1.0;` : `hit = pow(s4.rgb, vec3f(2.2));
          found = 1.0;`) : (hdr ? `hit = max(s4.rgb, vec3f(0.0)) * edge;
          found = 1.0;
          lit = smoothstep(0.6, 1.8, max(s4.r, max(s4.g, s4.b)));` : `hit = pow(s4.rgb, vec3f(2.2)) * edge;
          found = 1.0;
          lit = smoothstep(0.3, 0.5, max(s4.r, max(s4.g, s4.b)));`)}
        }
        break;
      }
    }
    prevT = t;
    t *= 1.2;
  }
  let base = ${hdr ? 'max(c4.rgb, vec3f(0.0))' : 'pow(c4.rgb, vec3f(2.2))'};
  ${day ? '' : `// 空も通らずに横から画面の外へ出たら（画面の左右の端の近く）、同じ列のいちばん上が空ならその色（前は映るものがなく、
  // 端に暗い縦の帯ができた）
  if (found < 0.5 && skyW < 0.5) {
    let top = vec2i(px.x, 0);
    if (depthAt(top) <= 0.0) { sky = textureLoad(src, top, 0).rgb; skyW = 1.0; }
  }`}
  ${day ? (hdr ? `let glintKeep = max(base - vec3f(1.8), vec3f(0.0));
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
  return vec4f(pow(max(outc, vec3f(0.0)), vec3f(1.0 / 2.2)), 1.0);`) : (hdr ? `let refl = select(max(sky, vec3f(0.0)) * skyW, hit, found > 0.5);
  let Feff = max(F, 0.03);
  let Fl = mix(Feff, max(Feff, p.misc.z * 0.35), lit);
  let outc = base + min(refl * Fl, vec3f(8.0)) * water * p.misc.y;
  return vec4f(outc, 1.0);` : `let refl = select(pow(sky, vec3f(2.2)) * skyW, hit, found > 0.5);
  let Fl = mix(F, max(F, p.misc.z), lit);
  let outc = base + refl * Fl * water * p.misc.y;
  return vec4f(pow(outc, vec3f(1.0 / 2.2)), 1.0);`)}
}`;
  const pipes = {};
  const forMs = ms => {
    const k = ms ? 'ms' : 'one';
    if (pipes[k]) return pipes[k];
    const module = device.createShaderModule({ code: code.replace('DEPTH_T', ms ? 'texture_depth_multisampled_2d' : 'texture_depth_2d') });
    const layout = device.createBindGroupLayout({ entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: {} },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth', multisampled: ms } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { viewDimension: '3d' } },
      { binding: 4, visibility: GPUShaderStage.FRAGMENT, sampler: {} }] });
    const pipe = device.createRenderPipeline({ layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
      vertex: { module, entryPoint: 'vs' }, fragment: { module, entryPoint: 'fs', targets: [{ format }] },
      primitive: { topology: 'triangle-list' } });
    return (pipes[k] = { layout, pipe });
  };
  const outs = [];
  const outFor = (w, h) => {
    const hit = outs.find(o => o.w === w && o.h === h);
    if (hit) return hit;
    if (outs.length >= 2) outs.shift().destroy();
    const o = { w, h, tex: device.createTexture({ size: [w, h], format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING }),
      ubuf: device.createBuffer({ size: 256, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }) };
    o.destroy = () => { o.tex.destroy(); o.ubuf.destroy(); };
    outs.push(o);
    return o;
  };
  // src（画面の形式。アルファに 1 - 水面）と depthTex（ms なら MSAA）から、映り込みを足した画面を作って返す（テクスチャ）。
  // u: { vp, ivp, nup: [x, y, z, 時刻], ngrid: [x, y, z, 1 画素の角度], near, strength, light（明かりに当たったときの割合） }。own は使い捨ての出力（スクリーンショット用）
  function apply(enc, src, depthTex, ms, w, h, waveView, waveSampler, u, own) {
    const P = forMs(ms), o = own || outFor(w, h);
    const f = new Float32Array(48);
    f.set(u.vp, 0); f.set(u.ivp, 16); f.set(u.nup, 32); f.set(u.ngrid, 36); f.set([u.near, u.strength, u.light, 0], 40);
    device.queue.writeBuffer(o.ubuf, 0, f);
    const bind = device.createBindGroup({ layout: P.layout, entries: [
      { binding: 0, resource: src.createView() }, { binding: 1, resource: { buffer: o.ubuf } },
      { binding: 2, resource: depthTex.createView({ aspect: 'depth-only' }) },
      { binding: 3, resource: waveView }, { binding: 4, resource: waveSampler }] });
    const r = enc.beginRenderPass({ colorAttachments: [{ view: o.tex.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }] });
    r.setPipeline(P.pipe); r.setBindGroup(0, bind); r.draw(3); r.end();
    return o.tex;
  }
  // スクリーンショット用: 別の大きさの出力を作って使い、使い終えたら捨てる
  function applyOnce(enc, src, depthTex, ms, w, h, waveView, waveSampler, u) {
    const o = { w, h, tex: device.createTexture({ size: [w, h], format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING }),
      ubuf: device.createBuffer({ size: 256, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }) };
    o.destroy = () => { o.tex.destroy(); o.ubuf.destroy(); };
    apply(enc, src, depthTex, ms, w, h, waveView, waveSampler, u, o);
    return o;
  }
  return { apply, applyOnce };
}
