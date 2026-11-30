// WebGPU 版のビューア（gpu.html）の夜景の水面の映り込み（Hi-Z 階層深度レイマーチング SSR ＋ 異方性縦長ブラー）。
//
// 3 パス構成:
// 1. Hi-Z ピラミッド構築（csHiZ0 + csHiZDown, Compute, 5 段 r32float）:
//    逆 Z 深度バッファから各 2^mip x 2^mip 領域の最大深度（最も手前の面）を保守的に集計。
// 2. Hi-Z SSR レイマーチ（fsRay, rgba16float）:
//    粗い mip から進み、手前の面に近づいたときだけ mip 0 へ降りて二分探索で交点を精密化。
//    細い鉄塔や橋脚の突き抜けを防ぎつつ、遠景のビル群まで正確に反射を拾う。
// 3. 異方性縦長ブラー合成（fsAniso, フル解像度）:
//    波の傾き分散と距離に応じて画面の縦方向（反射の光の柱方向）に強く、横方向に狭くブラーをかけて合成する。
'use strict';
function makeReflect(device, format, wavesWGSL) {
  const HIZ_LEVELS = 5;
  const STEPS = 44;
  const HDR = 'rgba16float';

  const hiz0Code = /* wgsl */`
@group(0) @binding(0) var depth: DEPTH_T;
@group(0) @binding(1) var outTex: texture_storage_2d<r32float, write>;
@compute @workgroup_size(8, 8)
fn csHiZ0(@builtin(global_invocation_id) gid: vec3u) {
  let s = vec2i(textureDimensions(outTex));
  let px = vec2i(gid.xy);
  if (px.x >= s.x || px.y >= s.y) { return; }
  let d = textureLoad(depth, px, 0);
  textureStore(outTex, px, vec4f(d, 0.0, 0.0, 0.0));
}`;

  const hizDownCode = /* wgsl */`
@group(0) @binding(0) var srcTex: texture_2d<f32>;
@group(0) @binding(1) var dstTex: texture_storage_2d<r32float, write>;
@compute @workgroup_size(8, 8)
fn csHiZDown(@builtin(global_invocation_id) gid: vec3u) {
  let dstSize = vec2i(textureDimensions(dstTex));
  let srcSize = vec2i(textureDimensions(srcTex));
  let px = vec2i(gid.xy);
  if (px.x >= dstSize.x || px.y >= dstSize.y) { return; }
  let b = px * 2;
  // 逆 Z なので最大値 = 領域内で最もカメラに近い面（保守的 Hi-Z）
  let d00 = textureLoad(srcTex, clamp(b + vec2i(0, 0), vec2i(0), srcSize - 1), 0).r;
  let d10 = textureLoad(srcTex, clamp(b + vec2i(1, 0), vec2i(0), srcSize - 1), 0).r;
  let d01 = textureLoad(srcTex, clamp(b + vec2i(0, 1), vec2i(0), srcSize - 1), 0).r;
  let d11 = textureLoad(srcTex, clamp(b + vec2i(1, 1), vec2i(0), srcSize - 1), 0).r;
  textureStore(dstTex, px, vec4f(max(max(d00, d10), max(d01, d11)), 0.0, 0.0, 0.0));
}`;

  const rayCode = /* wgsl */`
struct P { vp: mat4x4f, ivp: mat4x4f, nup: vec4f, ngrid: vec4f, misc: vec4f };
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var<uniform> p: P;
@group(0) @binding(2) var hiz: texture_2d<f32>;
@group(0) @binding(3) var waveTex: texture_3d<f32>;
@group(0) @binding(4) var waveSamp: sampler;
${wavesWGSL}
struct V { @builtin(position) pos: vec4f };
@vertex fn vs(@builtin(vertex_index) i: u32) -> V {
  let q = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return V(vec4f(q * 2.0 - 1.0, 0.0, 1.0));
}
fn hizAt(px: vec2i, mip: i32) -> f32 {
  let ms = vec2i(textureDimensions(hiz, mip));
  return textureLoad(hiz, clamp(px >> vec2u(u32(mip)), vec2i(0), ms - 1), mip).r;
}
fn hash2(q: vec2f) -> f32 {
  var v = bitcast<vec2u>(vec2i(q)) * 1664525u + 1013904223u;
  v.x += v.y * 1664525u; v.y += v.x * 1664525u;
  v ^= v >> vec2u(16u);
  return f32((v.x + v.y * 3u) >> 8u) / 16777216.0;
}
@fragment fn fsRay(i: V) -> @location(0) vec4f {
  let size = vec2i(textureDimensions(src));
  let px = vec2i(i.pos.xy);
  let c4 = textureLoad(src, px, 0);
  let water = 1.0 - c4.a;
  if (water < 0.01) { return vec4f(0.0); }
  let d = hizAt(px, 0);
  if (d <= 0.0) { return vec4f(0.0); }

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

  let fwd = normalize(v - up * dot(v, up) + east * 1e-4);
  let side = cross(fwd, up);
  let cellQ = vec2f(dot(pw, side) / max(fp * 1.5, 0.3), dot(pw, fwd) / max(fp * 0.5, 0.1));
  let h1 = hash2(floor(cellQ) + floor(p.nup.w * 4.0) * vec2f(17.0, 31.0));
  let h2 = hash2(floor(cellQ) + vec2f(5.3, 9.1) + floor(p.nup.w * 4.0) * vec2f(13.0, 7.0));
  let sig = min(sqrt(wv.z + 0.0004), 0.025);
  let jit = fwd * (h1 * 2.0 - 1.0) * sig + side * (h2 * 2.0 - 1.0) * sig * 0.25;
  let nw = normalize(up - (east * wv.x + north * wv.y) - jit);
  let r = reflect(v, nw);
  let cosV = max(dot(-v, nw), 1e-3);
  let F = 0.02 + 0.98 * pow(1.0 - cosV, 5.0);
  if (dot(r, up) <= 0.0) { return vec4f(0.0); }

  let near = p.misc.x;
  var t = max(dist * 0.015, 1.0);
  var prevT = 0.0;
  var mip = 2;
  var hit = vec3f(0.0);
  var found = 0.0;
  var sky = vec3f(0.0);
  var skyW = 0.0;

  // Hi-Z 階層レイマーチ: 粗い mip で空振り区間を一気に飛ばし、手前に面があれば mip 0 で精密交差
  for (var k = 0; k < ${STEPS}; k++) {
    let q = rel + r * t;
    let cl = p.vp * vec4f(q, 1.0);
    if (cl.w <= 0.0) { break; }
    let n2 = cl.xy / cl.w;
    if (abs(n2.x) > 1.0 || abs(n2.y) > 1.0) { break; }
    let sp = clamp(vec2i(vec2f(n2.x * 0.5 + 0.5, 0.5 - n2.y * 0.5) * vec2f(size)), vec2i(0), size - 1);
    let rayDist = cl.w;
    let hd = hizAt(sp, mip);

    if (hd <= 0.0) {
      if (mip == 0) {
        sky = textureLoad(src, sp, 0).rgb;
        skyW = 1.0;
      }
      mip = min(mip + 1, ${HIZ_LEVELS - 1});
      prevT = t;
      t *= mix(1.18, 1.45, f32(mip) / ${HIZ_LEVELS - 1}.0);
      continue;
    }

    let hizDist = near / hd;
    if (hizDist < rayDist) {
      if (mip > 0) {
        // より細かい mip に降りて手前（prevT と t の間）を再検査
        mip -= 1;
        t = mix(prevT, t, 0.5);
        continue;
      }
      // mip 0 で精密ヒット: 3 回の二分探索で正確な交点を特定
      var lo = prevT;
      var hi = t;
      var bestSp = sp;
      for (var b = 0; b < 3; b++) {
        let mid = 0.5 * (lo + hi);
        let qm = rel + r * mid;
        let cm = p.vp * vec4f(qm, 1.0);
        if (cm.w > 0.0) {
          let nm = cm.xy / cm.w;
          let spm = clamp(vec2i(vec2f(nm.x * 0.5 + 0.5, 0.5 - nm.y * 0.5) * vec2f(size)), vec2i(0), size - 1);
          let dm = hizAt(spm, 0);
          if (dm > 0.0 && near / dm < cm.w) {
            hi = mid;
            bestSp = spm;
          } else {
            lo = mid;
          }
        }
      }
      let finalD = hizAt(bestSp, 0);
      let sceneDist = select(1e9, near / finalD, finalD > 0.0);
      if (rayDist - sceneDist < max(t * 0.28, 5.0)) {
        let s4 = textureLoad(src, bestSp, 0);
        if (s4.a > 0.99) {
          let edge = smoothstep(0.0, 0.12, 1.0 - max(abs(n2.x), abs(n2.y)));
          hit = pow(s4.rgb, vec3f(2.2)) * edge;
          found = 1.0;
        }
        break;
      }
    }
    prevT = t;
    t *= mix(1.16, 1.38, f32(mip) / ${HIZ_LEVELS - 1}.0);
  }

  if (found < 0.5 && skyW < 0.5) {
    let top = vec2i(px.x, 0);
    if (hizAt(top, 0) <= 0.0) { sky = textureLoad(src, top, 0).rgb; skyW = 1.0; }
  }
  let refl = select(pow(sky, vec3f(2.2)) * skyW, hit, found > 0.5);
  // アルファに異方性ブラー強度（波の粗さ × 距離）を格納
  let blurK = clamp(sig * 45.0 * (0.5 + 0.5 * smoothstep(200.0, 2500.0, dist)), 0.25, 1.0);
  return vec4f(refl * F * water * p.misc.y, blurK);
}`;

  const anisoCode = /* wgsl */`
struct P { vp: mat4x4f, ivp: mat4x4f, nup: vec4f, ngrid: vec4f, misc: vec4f };
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var reflTex: texture_2d<f32>;
@group(0) @binding(2) var<uniform> p: P;
struct V { @builtin(position) pos: vec4f };
@vertex fn vs(@builtin(vertex_index) i: u32) -> V {
  let q = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return V(vec4f(q * 2.0 - 1.0, 0.0, 1.0));
}
@fragment fn fsAniso(i: V) -> @location(0) vec4f {
  let size = vec2i(textureDimensions(src));
  let px = vec2i(i.pos.xy);
  let c4 = textureLoad(src, px, 0);
  let water = 1.0 - c4.a;
  if (water < 0.01) { return vec4f(c4.rgb, 1.0); }

  let c0 = textureLoad(reflTex, px, 0);
  let spreadY = 1.0 + 4.5 * c0.a;
  // 縦方向に長い異方性ガウスブラー（7 タップ縦 + 3 タップ微横）で水面の光の柱を滑らかにする
  var acc = c0.rgb * 0.28;
  var wsum = 0.28;
  let weights = array<f32, 3>(0.21, 0.12, 0.06);
  for (var k = 1; k <= 3; k++) {
    let dy = i32(round(f32(k) * spreadY));
    let w = weights[k - 1];
    let upPx = clamp(px + vec2i(0, -dy), vec2i(0), size - 1);
    let dnPx = clamp(px + vec2i(0, dy), vec2i(0), size - 1);
    let wUp = w * (1.0 - textureLoad(src, upPx, 0).a);
    let wDn = w * (1.0 - textureLoad(src, dnPx, 0).a);
    acc += textureLoad(reflTex, upPx, 0).rgb * wUp + textureLoad(reflTex, dnPx, 0).rgb * wDn;
    wsum += wUp + wDn;
  }
  // わずかな横方向ブレンドでギザつきを抑える
  let lPx = clamp(px + vec2i(-1, 0), vec2i(0), size - 1);
  let rPx = clamp(px + vec2i(1, 0), vec2i(0), size - 1);
  let wL = 0.08 * (1.0 - textureLoad(src, lPx, 0).a);
  let wR = 0.08 * (1.0 - textureLoad(src, rPx, 0).a);
  acc += textureLoad(reflTex, lPx, 0).rgb * wL + textureLoad(reflTex, rPx, 0).rgb * wR;
  wsum += wL + wR;

  let base = pow(c4.rgb, vec3f(2.2));
  let outc = base + acc / max(wsum, 1e-4);
  return vec4f(pow(max(outc, vec3f(0.0)), vec3f(1.0 / 2.2)), 1.0);
}`;

  const hizDownMod = device.createShaderModule({ code: hizDownCode });
  const hizDownLayout = device.createBindGroupLayout({ entries: [
    { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float' } },
    { binding: 1, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'r32float' } }] });
  const hizDownPipe = device.createComputePipeline({
    layout: device.createPipelineLayout({ bindGroupLayouts: [hizDownLayout] }),
    compute: { module: hizDownMod, entryPoint: 'csHiZDown' } });

  const rayMod = device.createShaderModule({ code: rayCode });
  const rayLayout = device.createBindGroupLayout({ entries: [
    { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: {} },
    { binding: 1, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
    { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float' } },
    { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { viewDimension: '3d' } },
    { binding: 4, visibility: GPUShaderStage.FRAGMENT, sampler: {} }] });
  const rayPipe = device.createRenderPipeline({
    layout: device.createPipelineLayout({ bindGroupLayouts: [rayLayout] }),
    vertex: { module: rayMod, entryPoint: 'vs' },
    fragment: { module: rayMod, entryPoint: 'fsRay', targets: [{ format: HDR }] },
    primitive: { topology: 'triangle-list' } });

  const anisoMod = device.createShaderModule({ code: anisoCode });
  const anisoLayout = device.createBindGroupLayout({ entries: [
    { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: {} },
    { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: {} },
    { binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } }] });
  const anisoPipe = device.createRenderPipeline({
    layout: device.createPipelineLayout({ bindGroupLayouts: [anisoLayout] }),
    vertex: { module: anisoMod, entryPoint: 'vs' },
    fragment: { module: anisoMod, entryPoint: 'fsAniso', targets: [{ format }] },
    primitive: { topology: 'triangle-list' } });

  const hiz0Pipes = {};
  const hiz0For = ms => {
    const k = ms ? 'ms' : 'one';
    if (hiz0Pipes[k]) return hiz0Pipes[k];
    const mod = device.createShaderModule({ code: hiz0Code.replace('DEPTH_T', ms ? 'texture_depth_multisampled_2d' : 'texture_depth_2d') });
    const layout = device.createBindGroupLayout({ entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'depth', multisampled: ms } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'r32float' } }] });
    const pipe = device.createComputePipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
      compute: { module: mod, entryPoint: 'csHiZ0' } });
    return (hiz0Pipes[k] = { layout, pipe });
  };

  const makeTarget = (w, h) => {
    const maxLevels = Math.max(1, Math.min(HIZ_LEVELS, Math.floor(Math.log2(Math.max(1, Math.min(w, h)))) + 1));
    const hizTex = device.createTexture({ size: [w, h], format: 'r32float', mipLevelCount: maxLevels,
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING });
    const hizMipViews = Array.from({ length: maxLevels }, (_, l) => hizTex.createView({ baseMipLevel: l, mipLevelCount: 1 }));
    const hizDownBGs = Array.from({ length: maxLevels - 1 }, (_, l) => device.createBindGroup({ layout: hizDownLayout, entries: [
      { binding: 0, resource: hizMipViews[l] }, { binding: 1, resource: hizMipViews[l + 1] }] }));
    const reflTex = device.createTexture({ size: [w, h], format: HDR,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
    const tex = device.createTexture({ size: [w, h], format,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
    const ubuf = device.createBuffer({ size: 256, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const o = { w, h, maxLevels, hizTex, hizView: hizTex.createView(), hizMipViews, hizDownBGs,
      reflTex, reflView: reflTex.createView(), tex, texView: tex.createView(), ubuf };
    o.destroy = () => { hizTex.destroy(); reflTex.destroy(); tex.destroy(); ubuf.destroy(); };
    return o;
  };

  const outs = [];
  const outFor = (w, h) => {
    const hit = outs.find(o => o.w === w && o.h === h);
    if (hit) return hit;
    if (outs.length >= 2) outs.shift().destroy();
    const o = makeTarget(w, h);
    outs.push(o);
    return o;
  };

  function apply(enc, src, depthTex, ms, w, h, waveView, waveSampler, u, own) {
    const H0 = hiz0For(ms), o = own || outFor(w, h);
    const f = new Float32Array(48);
    f.set(u.vp, 0); f.set(u.ivp, 16); f.set(u.nup, 32); f.set(u.ngrid, 36); f.set([u.near, u.strength, 0, 0], 40);
    device.queue.writeBuffer(o.ubuf, 0, f);

    const srcView = src.createView();
    const dView = depthTex.createView({ aspect: 'depth-only' });

    // Pass 1a: Hi-Z mip 0 コピー
    const c0 = enc.beginComputePass();
    c0.setPipeline(H0.pipe);
    c0.setBindGroup(0, device.createBindGroup({ layout: H0.layout, entries: [
      { binding: 0, resource: dView }, { binding: 1, resource: o.hizMipViews[0] }] }));
    c0.dispatchWorkgroups(Math.ceil(w / 8), Math.ceil(h / 8));
    c0.end();

    // Pass 1b: Hi-Z mip 1..4 ダウンサンプル
    let mw = w, mh = h;
    for (let l = 1; l < o.maxLevels; l++) {
      mw = Math.max(1, mw >> 1); mh = Math.max(1, mh >> 1);
      const cl = enc.beginComputePass();
      cl.setPipeline(hizDownPipe);
      cl.setBindGroup(0, o.hizDownBGs[l - 1]);
      cl.dispatchWorkgroups(Math.ceil(mw / 8), Math.ceil(mh / 8));
      cl.end();
    }

    // Pass 2: Hi-Z SSR レイマーチ
    const r = enc.beginRenderPass({ colorAttachments: [{ view: o.reflView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }] });
    r.setPipeline(rayPipe);
    r.setBindGroup(0, device.createBindGroup({ layout: rayLayout, entries: [
      { binding: 0, resource: srcView }, { binding: 1, resource: { buffer: o.ubuf } },
      { binding: 2, resource: o.hizView }, { binding: 3, resource: waveView }, { binding: 4, resource: waveSampler }] }));
    r.draw(3);
    r.end();

    // Pass 3: 異方性縦長ブラー合成
    const a = enc.beginRenderPass({ colorAttachments: [{ view: o.texView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }] });
    a.setPipeline(anisoPipe);
    a.setBindGroup(0, device.createBindGroup({ layout: anisoLayout, entries: [
      { binding: 0, resource: srcView }, { binding: 1, resource: o.reflView }, { binding: 2, resource: { buffer: o.ubuf } }] }));
    a.draw(3);
    a.end();

    return o.tex;
  }

  function applyOnce(enc, src, depthTex, ms, w, h, waveView, waveSampler, u) {
    const o = makeTarget(w, h);
    apply(enc, src, depthTex, ms, w, h, waveView, waveSampler, u, o);
    return o;
  }

  return { apply, applyOnce };
}
