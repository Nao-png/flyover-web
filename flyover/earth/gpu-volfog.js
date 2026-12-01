// WebGPU 版のビューア（gpu.html）の夜景の、地表近くの夜気と、街明かりで照らされた光のドーム（3D の霧）。
// 画面を縦横 128 x 72 に分け、奥行きを 48 段（遠いほど間隔を広く）に分けた箱の 3D の画像に、
// 1. 箱ごとに地表からの高さ（地球の丸みも入れる）を求め、低いほど濃い夜気の濃さと、まわりの画面で光っている所
//    （繁華街・競技場・幹線道路・塔）の色を上空へ広げた光を入れる（csInject）
// 2. 手前から奥へ、光が抜ける割合（濃さ x 距離の exp）を掛けながら足していく（csAccum）
// 3. 画素ごとにその距離の箱を引き、元の色 x 抜ける割合 + 霧の光 にする（fsApply）。空も地面も同じ距離の求め方と
//    同じ式で混ぜるので（空は 24 km 先）、山の稜線と夜空の境目に段がつかない。アルファ（1 - 水面）はそのまま残す
'use strict';
function makeVolFog(device, format, hdr = false) {
  const FX = 128, FY = 72, FZ = 48;
  const VOL_FMT = 'rgba16float';

  const injectCode = /* wgsl */`
struct P {
  ivp: mat4x4f,
  nup: vec4f,     // xyz: カメラの真上の向き、w: 時刻 [秒]
  ngrid: vec4f,   // xyz: 20 km ごとの区切りの点からカメラまで [m]、w: カメラの高さ [m]
  range: vec4f,   // x: near, y: zNear, z: zFar, w: log(zFar/zNear)
  misc: vec4f,    // x: strength, y: cityGlow, z: screenW, w: screenH
};
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var depth: DEPTH_T;
@group(0) @binding(2) var<uniform> p: P;
@group(0) @binding(3) var volRaw: texture_storage_3d<rgba16float, write>;

fn hash3(q: vec3f) -> f32 {
  var x = fract(q * 0.1031);
  x += dot(x, x.yzx + 33.33);
  return fract((x.x + x.y) * x.z);
}

fn noise3(q: vec3f) -> f32 {
  let i = floor(q);
  var f = fract(q);
  f = f * f * (3.0 - 2.0 * f);
  let n00 = mix(hash3(i + vec3f(0.0, 0.0, 0.0)), hash3(i + vec3f(1.0, 0.0, 0.0)), f.x);
  let n10 = mix(hash3(i + vec3f(0.0, 1.0, 0.0)), hash3(i + vec3f(1.0, 1.0, 0.0)), f.x);
  let n01 = mix(hash3(i + vec3f(0.0, 0.0, 1.0)), hash3(i + vec3f(1.0, 0.0, 1.0)), f.x);
  let n11 = mix(hash3(i + vec3f(0.0, 1.0, 1.0)), hash3(i + vec3f(1.0, 1.0, 1.0)), f.x);
  return mix(mix(n00, n10, f.y), mix(n01, n11, f.y), f.z);
}

fn sliceDist(s: f32) -> f32 {
  return p.range.y * exp(s * p.range.w / (${FZ}.0 - 1.0));
}

fn rayDir(uv: vec2f) -> vec3f {
  let ndc = vec4f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, 0.5, 1.0);
  let h = p.ivp * ndc;
  return normalize(h.xyz / h.w);
}

fn unproject(px: vec2i, d: f32) -> vec3f {
  let uv = (vec2f(px) + 0.5) / p.misc.zw;
  let ndc = vec4f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, d, 1.0);
  let h = p.ivp * ndc;
  return h.xyz / h.w;
}

@compute @workgroup_size(8, 8, 1)
fn csInject(@builtin(global_invocation_id) gid: vec3u) {
  if (gid.x >= ${FX}u || gid.y >= ${FY}u || gid.z >= ${FZ}u) { return; }

  let uv = (vec2f(gid.xy) + 0.5) / vec2f(${FX}.0, ${FY}.0);
  let v = rayDir(uv);
  let dMid = sliceDist(f32(gid.z));
  let rel = v * dMid;
  let up = p.nup.xyz;
  // 地表からの高さ [m]（地球の丸みで遠くほど高くなる分も入れる）
  let alt = max(p.ngrid.w + dot(rel, up) + (dMid * dMid) / (2.0 * 6371000.0), 0.0);

  let pw = (rel + p.ngrid.xyz) * 0.0014 + vec3f(p.nup.w * 0.015, p.nup.w * 0.008, 0.0);
  let n3 = 0.65 + 0.7 * noise3(pw);
  let heightFalloff = exp(-alt / 220.0) + 0.08 * exp(-alt / 950.0);
  let city = p.misc.y;
  // 夜気の濃さ（nightHaze() に重ねても遠くの山がつぶれないよう、薄くする）
  let sigma = (0.000010 + 0.000013 * city) * heightFalloff * n3 * p.misc.x;

  // まわりの画面で光っている所のうち、この箱と距離の近いものの色を拾い、上空へ広げる（光のドーム）
  let scr = vec2i(p.misc.zw);
  let cpx = vec2i(uv * p.misc.zw);
  let stepPx = max(scr / vec2i(${FX}, ${FY}), vec2i(2));
  var localGlow = vec3f(0.0);
  var wsum = 0.0;

  for (var oy = -1; oy <= 2; oy++) {
    for (var ox = -1; ox <= 1; ox++) {
      let sp = clamp(cpx + vec2i(ox, oy) * stepPx, vec2i(0), scr - 1);
      let sd = textureLoad(depth, sp, 0);
      if (!(sd > 1e-6)) { continue; }
      let sp3 = unproject(sp, sd);
      let sp2 = dot(sp3, sp3);
      if (!(sp2 > 0.0 && sp2 < 1e12)) { continue; }
      let sceneDist = sqrt(sp2);
      let dz = abs(dMid - sceneDist);
      let prox = exp(-(dz * dz) / (240.0 * 240.0 + dMid * dMid * 0.02));
      if (prox < 0.02) { continue; }
      let sc = ${hdr ? 'min(max(textureLoad(src, sp, 0).rgb, vec3f(0.0)), vec3f(6.0))' : 'pow(max(textureLoad(src, sp, 0).rgb, vec3f(0.0)), vec3f(2.2))'};
      let lum = dot(sc, vec3f(0.2126, 0.7152, 0.0722));
      let emit = max(lum - ${hdr ? '0.25' : '0.08'}, 0.0) / max(lum, 1e-4);
      let w = select(0.55, 1.0, ox == 0 && oy == 0) * prox;
      localGlow += sc * (emit * w);
      wsum += w;
    }
  }
  localGlow /= max(wsum, 1.0);

  // 夜気そのものの色は、街の中でも地平線の夜空に近い青みのある灰色にする（暖かい色は光のドームだけから）
  let ambientTint = ${hdr ? 'mix(vec3f(0.008, 0.013, 0.026), vec3f(0.014, 0.017, 0.028), city)' : 'mix(vec3f(0.004, 0.007, 0.015), vec3f(0.008, 0.010, 0.017), city)'};
  let domeAlt = exp(-alt / 360.0);
  let inScatter = (ambientTint * (0.45 + 0.9 * city) + localGlow * 0.45 * domeAlt) * sigma;

  textureStore(volRaw, vec3i(gid), vec4f(inScatter, sigma));
}`;

  const accumCode = /* wgsl */`
struct P {
  ivp: mat4x4f,
  nup: vec4f,
  ngrid: vec4f,
  range: vec4f,
  misc: vec4f,
};
@group(0) @binding(0) var volRaw: texture_3d<f32>;
@group(0) @binding(1) var<uniform> p: P;
@group(0) @binding(2) var volAccum: texture_storage_3d<rgba16float, write>;

fn sliceDist(s: f32) -> f32 {
  return p.range.y * exp(s * p.range.w / (${FZ}.0 - 1.0));
}

@compute @workgroup_size(8, 8, 1)
fn csAccum(@builtin(global_invocation_id) gid: vec3u) {
  if (gid.x >= ${FX}u || gid.y >= ${FY}u) { return; }
  var accum = vec3f(0.0);
  var trans = 1.0;
  var prevD = sliceDist(0.0);

  textureStore(volAccum, vec3i(i32(gid.x), i32(gid.y), 0), vec4f(0.0, 0.0, 0.0, 1.0));

  for (var z = 1; z < ${FZ}; z++) {
    let nextD = sliceDist(f32(z));
    let ds = max(nextD - prevD, 0.1);
    prevD = nextD;

    let cell = textureLoad(volRaw, vec3i(i32(gid.x), i32(gid.y), z), 0);
    let scatter = cell.rgb;
    let sigma = max(cell.a, 0.0);
    let sliceT = exp(-sigma * ds);
    let integ = (scatter - scatter * sliceT) / max(sigma, 1e-6);
    accum += trans * integ;
    trans *= sliceT;

    textureStore(volAccum, vec3i(i32(gid.x), i32(gid.y), z), vec4f(accum, trans));
  }
}`;

  const applyCode = /* wgsl */`
struct P {
  ivp: mat4x4f,
  nup: vec4f,
  ngrid: vec4f,
  range: vec4f,
  misc: vec4f,
};
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var depth: DEPTH_T;
@group(0) @binding(2) var volAccum: texture_3d<f32>;
@group(0) @binding(3) var volSamp: sampler;
@group(0) @binding(4) var<uniform> p: P;

struct V { @builtin(position) pos: vec4f };
@vertex fn vs(@builtin(vertex_index) i: u32) -> V {
  let q = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return V(vec4f(q * 2.0 - 1.0, 0.0, 1.0));
}

fn unproject(px: vec2i, d: f32) -> vec3f {
  let uv = (vec2f(px) + 0.5) / p.misc.zw;
  let ndc = vec4f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, d, 1.0);
  let h = p.ivp * ndc;
  return h.xyz / h.w;
}

@fragment fn fsApply(i: V) -> @location(0) vec4f {
  let px = vec2i(i.pos.xy);
  let c4 = textureLoad(src, px, 0);
  let d0 = textureLoad(depth, px, 0);
  let uv = (vec2f(px) + 0.5) / p.misc.zw;

  // csInject と同じ、カメラからの距離で箱を引く（空は 24 km 先にする）ので、空と遠くの地面の境目に段がつかない
  var sceneDist = p.range.z;
  if (d0 > 1e-6) {
    let p3 = unproject(px, d0);
    let d2 = dot(p3, p3);
    if (d2 > 0.0 && d2 < 1e12) {
      sceneDist = clamp(sqrt(d2), p.range.y, p.range.z);
    }
  }
  let sz = clamp(log(sceneDist / p.range.y) / p.range.w, 0.0, 1.0);
  let wz = (sz * (${FZ}.0 - 1.0) + 0.5) / ${FZ}.0;
  let fog = textureSampleLevel(volAccum, volSamp, vec3f(uv, wz), 0.0);

  let baseLin = ${hdr ? 'max(c4.rgb, vec3f(0.0))' : 'pow(max(c4.rgb, vec3f(0.0)), vec3f(2.2))'};
  let outLin = baseLin * fog.a + fog.rgb;
  return vec4f(${hdr ? 'max(outLin, vec3f(0.0))' : 'pow(max(outLin, vec3f(0.0)), vec3f(1.0 / 2.2))'}, c4.a);
}`;

  const volSamp = device.createSampler({ magFilter: 'linear', minFilter: 'linear', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge', addressModeW: 'clamp-to-edge' });
  const accMod = device.createShaderModule({ code: accumCode });
  const accLayout = device.createBindGroupLayout({ entries: [
    { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { viewDimension: '3d' } },
    { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
    { binding: 2, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: VOL_FMT, viewDimension: '3d' } }] });
  const accPipe = device.createComputePipeline({
    layout: device.createPipelineLayout({ bindGroupLayouts: [accLayout] }),
    compute: { module: accMod, entryPoint: 'csAccum' } });

  const pipes = {};
  const forMs = ms => {
    const k = ms ? 'ms' : 'one';
    if (pipes[k]) return pipes[k];
    const dt = ms ? 'texture_depth_multisampled_2d' : 'texture_depth_2d';

    const injMod = device.createShaderModule({ code: injectCode.replace('DEPTH_T', dt) });
    const injLayout = device.createBindGroupLayout({ entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: {} },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'depth', multisampled: ms } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: VOL_FMT, viewDimension: '3d' } }] });
    const injPipe = device.createComputePipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [injLayout] }),
      compute: { module: injMod, entryPoint: 'csInject' } });

    const appMod = device.createShaderModule({ code: applyCode.replace('DEPTH_T', dt) });
    const appLayout = device.createBindGroupLayout({ entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: {} },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth', multisampled: ms } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { viewDimension: '3d' } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
      { binding: 4, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } }] });
    const appPipe = device.createRenderPipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [appLayout] }),
      vertex: { module: appMod, entryPoint: 'vs' },
      fragment: { module: appMod, entryPoint: 'fsApply', targets: [{ format }] },
      primitive: { topology: 'triangle-list' } });

    return (pipes[k] = { injLayout, injPipe, appLayout, appPipe });
  };

  const volRaw = device.createTexture({ size: [FX, FY, FZ], dimension: '3d', format: VOL_FMT,
    usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING });
  const volAccum = device.createTexture({ size: [FX, FY, FZ], dimension: '3d', format: VOL_FMT,
    usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING });
  const volRawView = volRaw.createView({ dimension: '3d' });
  const volAccumView = volAccum.createView({ dimension: '3d' });

  const makeOut = (w, h) => {
    const tex = device.createTexture({ size: [w, h], format,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
    const ubuf = device.createBuffer({ size: 128, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const accBG = device.createBindGroup({ layout: accLayout, entries: [
      { binding: 0, resource: volRawView }, { binding: 1, resource: { buffer: ubuf } }, { binding: 2, resource: volAccumView }] });
    const o = { w, h, tex, texView: tex.createView(), ubuf, accBG };
    o.destroy = () => { tex.destroy(); ubuf.destroy(); };
    return o;
  };

  const outs = [];
  const outFor = (w, h) => {
    const hit = outs.find(o => o.w === w && o.h === h);
    if (hit) return hit;
    if (outs.length >= 2) outs.shift().destroy();
    const o = makeOut(w, h);
    outs.push(o);
    return o;
  };

  function apply(enc, src, depthTex, ms, w, h, u, own) {
    if (!u || !(u.strength > 1e-4)) return src;
    const P = forMs(ms), o = own || outFor(w, h);
    const zNear = Math.max(u.near, 15.0), zFar = 24000.0;
    const f = new Float32Array(32);
    f.set(u.ivp, 0);
    f.set(u.nup, 16);
    f.set([u.ngrid[0], u.ngrid[1], u.ngrid[2], u.camAlt], 20);
    f.set([u.near, zNear, zFar, Math.log(zFar / zNear)], 24);
    f.set([u.strength, u.cityGlow, w, h], 28);
    device.queue.writeBuffer(o.ubuf, 0, f);

    const srcView = src.createView();
    const dView = depthTex.createView({ aspect: 'depth-only' });

    const p1 = enc.beginComputePass();
    p1.setPipeline(P.injPipe);
    p1.setBindGroup(0, device.createBindGroup({ layout: P.injLayout, entries: [
      { binding: 0, resource: srcView }, { binding: 1, resource: dView },
      { binding: 2, resource: { buffer: o.ubuf } }, { binding: 3, resource: volRawView }] }));
    p1.dispatchWorkgroups(FX / 8, FY / 8, FZ);
    p1.end();

    const p2 = enc.beginComputePass();
    p2.setPipeline(accPipe);
    p2.setBindGroup(0, o.accBG);
    p2.dispatchWorkgroups(FX / 8, FY / 8, 1);
    p2.end();

    const p3 = enc.beginRenderPass({ colorAttachments: [{ view: o.texView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }] });
    p3.setPipeline(P.appPipe);
    p3.setBindGroup(0, device.createBindGroup({ layout: P.appLayout, entries: [
      { binding: 0, resource: srcView }, { binding: 1, resource: dView },
      { binding: 2, resource: volAccumView }, { binding: 3, resource: volSamp },
      { binding: 4, resource: { buffer: o.ubuf } }] }));
    p3.draw(3);
    p3.end();

    return o.tex;
  }

  function applyOnce(enc, src, depthTex, ms, w, h, u) {
    if (!u || !(u.strength > 1e-4)) return { tex: src, destroy() {} };
    const o = makeOut(w, h);
    apply(enc, src, depthTex, ms, w, h, u, o);
    return o;
  }

  return { apply, applyOnce };
}
