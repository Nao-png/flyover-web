// WebGPU 版のビューア（gpu.html）の夜景の、点の明かりのきらめき（白い芯、細い 6 本の光の筋、かすかな横の筋）。
// 1. 画面を 32 x 32 画素の区画に分け、区画ごとに、まわり 8 画素よりはっきり明るい小さな明かり（街灯・航空障害灯・
//    車の明かり）を 1 つ選び、位置（奥行きから戻す）・色・強さを取る。広く白い面や明かりの密集した帯は選ばない。
//    映り込みを足す前の画面のアルファ（1 - 水面）を見て、水面に映った明かりは選ばない（csExtract）
// 2. 選んだ明かりの数だけ、その位置に画面に向けた四角を描き、きらめきを浮動小数点の画像へ線形の値で足していく
//    （8 ビットの画面に直接足すと光が膨らむので）。建物の陰に入ったものは奥行きで滑らかに消す（vsSprite・fsSprite）
// 3. 足したきらめきを、強すぎる所ほど抑えて（上を丸めて）、元の画面に線形の値で足す（fsComp）。
//    出力は別の画像なので、スクリーンショット（shot()）でもそのまま後ろのにじみ・光芒へ渡せる
'use strict';
function makeLightSprites(device, format, hdr = false) {
  const TILE = 32;
  const HDR = 'rgba16float';

  const extractCode = /* wgsl */`
struct P {
  vp: mat4x4f,
  ivp: mat4x4f,
  size: vec4f,    // x: w, y: h, z: tilesX, w: tilesY
  misc: vec4f,    // x: near, y: strength, z: time, w: maxSprites
};
struct Sprite {
  pos: vec3f,
  sizePx: f32,
  color: vec3f,
  intensity: f32,
};
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var depth: DEPTH_T;
@group(0) @binding(2) var<uniform> p: P;
@group(0) @binding(3) var<storage, read_write> sprites: array<Sprite>;
@group(0) @binding(4) var<storage, read_write> drawArgs: array<atomic<u32>, 4>;
@group(0) @binding(5) var maskTex: texture_2d<f32>;

var<workgroup> wgPeak: array<f32, 64>;
var<workgroup> wgPos: array<vec3f, 64>;
var<workgroup> wgCol: array<vec3f, 64>;
var<workgroup> wgPx: array<vec2i, 64>;

fn unproject(px: vec2i, d: f32) -> vec3f {
  let uv = (vec2f(px) + 0.5) / p.size.xy;
  let ndc = vec4f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, d, 1.0);
  let h = p.ivp * ndc;
  return h.xyz / h.w;
}

@compute @workgroup_size(8, 8)
fn csExtract(
  @builtin(workgroup_id) wid: vec3u,
  @builtin(local_invocation_id) lid: vec3u,
  @builtin(local_invocation_index) lidx: u32
) {
  let size = vec2i(p.size.xy);
  let basePx = vec2i(wid.xy) * ${TILE} + vec2i(lid.xy) * 4;
  var bestV = 0.0;
  var bestP = vec3f(0.0);
  var bestC = vec3f(0.0);
  var bestPx = vec2i(0);

  for (var dy = 0; dy < 4; dy++) {
    for (var dx = 0; dx < 4; dx++) {
      let px = basePx + vec2i(dx, dy);
      if (px.x < size.x && px.y < size.y) {
        let d = textureLoad(depth, px, 0);
        if (d > 1e-6) {
          // 映り込みを足す前のアルファ（1 - 水面）で、水面に映った明かりを除く
          let ma = textureLoad(maskTex, px, 0).a;
          if (ma > 0.90) {
            let c4 = textureLoad(src, px, 0);
            let lin = ${hdr ? 'max(c4.rgb, vec3f(0.0))' : 'pow(max(c4.rgb, vec3f(0.0)), vec3f(2.2))'};
            let peak = max(lin.r, max(lin.g, lin.b));
            if (peak > ${hdr ? '2.2' : '0.72'} && peak > bestV) {
              let p3 = unproject(px, d);
              let d2 = dot(p3, p3);
              if (d2 > 0.25 && d2 < 1e8) {
                bestV = peak;
                bestP = p3;
                bestC = lin;
                bestPx = px;
              }
            }
          }
        }
      }
    }
  }

  wgPeak[lidx] = bestV;
  wgPos[lidx] = bestP;
  wgCol[lidx] = bestC;
  wgPx[lidx] = bestPx;
  workgroupBarrier();

  for (var stride = 32u; stride > 0u; stride >>= 1u) {
    if (lidx < stride && wgPeak[lidx + stride] > wgPeak[lidx]) {
      wgPeak[lidx] = wgPeak[lidx + stride];
      wgPos[lidx] = wgPos[lidx + stride];
      wgCol[lidx] = wgCol[lidx + stride];
      wgPx[lidx] = wgPx[lidx + stride];
    }
    workgroupBarrier();
  }

  if (lidx == 0u && wgPeak[0] > ${hdr ? '2.2' : '0.72'}) {
    let cpx = wgPx[0];
    var surround = 0.0;
    var flatCount = 0u;
    let offs = array<vec2i, 8>(
      vec2i(3, 0), vec2i(-3, 0), vec2i(0, 3), vec2i(0, -3),
      vec2i(2, 2), vec2i(-2, 2), vec2i(2, -2), vec2i(-2, -2)
    );
    for (var k = 0; k < 8; k++) {
      let sp = clamp(cpx + offs[k], vec2i(0), size - 1);
      let sc = ${hdr ? 'max(textureLoad(src, sp, 0).rgb, vec3f(0.0))' : 'pow(max(textureLoad(src, sp, 0).rgb, vec3f(0.0)), vec3f(2.2))'};
      let nPeak = max(sc.r, max(sc.g, sc.b));
      surround += nPeak * 0.125;
      if (nPeak > wgPeak[0] * 0.78) { flatCount += 1u; }
    }
    let contrast = wgPeak[0] - surround;
    // まわり 8 画素よりはっきり明るい小さな明かりだけを残す（広く白い面や密集した帯は除く）
    if (contrast > ${hdr ? '1.2' : '0.30'} && flatCount <= 3u) {
      let dist = length(wgPos[0]);
      let distFade = 1.0 - smoothstep(1400.0, 3200.0, dist);
      if (distFade > 0.02) {
        let slot = atomicAdd(&drawArgs[1], 1u);
        if (slot < u32(p.misc.w)) {
          let resK = clamp(p.size.y / 1080.0, 0.75, 2.5);
          let pxRad = clamp(mix(13.0, 5.0, smoothstep(80.0, 1800.0, dist)) * (0.65 + 0.55 * ${hdr ? 'min(contrast * 0.35, 1.5)' : 'contrast'}) * resK, 4.0, 16.0 * resK);
          let inten = ${hdr ? 'clamp((contrast - 1.2) * 0.55 + 0.35, 0.3, 2.2)' : 'clamp(contrast * 1.1, 0.12, 1.4)'} * p.misc.y * distFade;
          let spCol = ${hdr ? 'wgCol[0] / max(wgPeak[0], 1.0)' : 'wgCol[0]'};
          sprites[slot] = Sprite(wgPos[0], pxRad, spCol, inten);
        }
      }
    }
  }
}`;

  const renderCode = /* wgsl */`
struct P {
  vp: mat4x4f,
  ivp: mat4x4f,
  size: vec4f,
  misc: vec4f,
};
struct Sprite {
  pos: vec3f,
  sizePx: f32,
  color: vec3f,
  intensity: f32,
};
@group(0) @binding(0) var<uniform> p: P;
@group(0) @binding(1) var<storage, read> sprites: array<Sprite>;
@group(0) @binding(2) var depth: DEPTH_T;

struct V {
  @builtin(position) pos: vec4f,
  @location(0) local: vec2f,
  @location(1) color: vec3f,
  @location(2) intensity: f32,
  @location(3) refDepth: f32,
};

@vertex fn vsSprite(@builtin(vertex_index) vid: u32, @builtin(instance_index) iid: u32) -> V {
  let sp = sprites[iid];
  let corners = array<vec2f, 6>(
    vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0),
    vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0)
  );
  let corner = corners[vid];
  let clip = p.vp * vec4f(sp.pos, 1.0);
  var o: V;
  if (!(clip.w > 0.0)) {
    o.pos = vec4f(2.0, 2.0, 0.0, 1.0);
    o.local = vec2f(0.0); o.color = vec3f(0.0); o.intensity = 0.0; o.refDepth = 0.0;
    return o;
  }
  let ndc = clip.xy / clip.w;
  let offNdc = corner * (sp.sizePx * 2.0 / p.size.xy);
  o.pos = vec4f(ndc + offNdc, 0.0, 1.0);
  o.local = corner;
  o.color = sp.color;
  o.intensity = sp.intensity;
  o.refDepth = p.misc.x / max(clip.w, 1e-3);
  return o;
}

@fragment fn fsSprite(i: V) -> @location(0) vec4f {
  let r = length(i.local);
  if (r > 1.0) { discard; }
  // 建物の陰に入ったきらめきは、奥行きの差で滑らかに消す
  let px = clamp(vec2i(i.pos.xy), vec2i(0), vec2i(p.size.xy) - 1);
  let sd = textureLoad(depth, px, 0);
  let occ = 1.0 - smoothstep(i.refDepth * 1.02, i.refDepth * 1.12, sd);
  if (occ <= 0.01) { discard; }

  let core = exp(-r * r * 55.0) * 0.35;
  let halo = exp(-r * 6.5) * 0.08;
  let ang = atan2(i.local.y, i.local.x);
  let star = pow(max(abs(cos(ang * 3.0)), 0.0), 28.0) * exp(-r * 4.2) * 0.22;
  let anam = exp(-abs(i.local.y) * 18.0 - abs(i.local.x) * 2.8) * 0.07;

  let lum = (core + halo + star + anam) * i.intensity * occ * (1.0 - smoothstep(0.70, 1.0, r));
  let col = mix(i.color, vec3f(1.0, 0.98, 0.95), clamp(core * 2.0, 0.0, 1.0)) * lum;
  return vec4f(max(col, vec3f(0.0)), 0.0);
}`;

  const compCode = /* wgsl */`
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var spriteTex: texture_2d<f32>;

struct V { @builtin(position) pos: vec4f };
@vertex fn vs(@builtin(vertex_index) i: u32) -> V {
  let q = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return V(vec4f(q * 2.0 - 1.0, 0.0, 1.0));
}

@fragment fn fsComp(i: V) -> @location(0) vec4f {
  let px = vec2i(i.pos.xy);
  let c4 = textureLoad(src, px, 0);
  let spRaw = max(textureLoad(spriteTex, px, 0).rgb, vec3f(0.0));
  let sp = spRaw / (vec3f(1.0) + spRaw * ${hdr ? '0.35' : '0.6'});
  let baseLin = ${hdr ? 'max(c4.rgb, vec3f(0.0))' : 'pow(max(c4.rgb, vec3f(0.0)), vec3f(2.2))'};
  let outLin = baseLin + sp;
  return vec4f(${hdr ? 'outLin' : 'pow(max(outLin, vec3f(0.0)), vec3f(1.0 / 2.2))'}, c4.a);
}`;

  const compMod = device.createShaderModule({ code: compCode });
  const compLayout = device.createBindGroupLayout({ entries: [
    { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: {} },
    { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: {} }] });
  const compPipe = device.createRenderPipeline({
    layout: device.createPipelineLayout({ bindGroupLayouts: [compLayout] }),
    vertex: { module: compMod, entryPoint: 'vs' },
    fragment: { module: compMod, entryPoint: 'fsComp', targets: [{ format }] },
    primitive: { topology: 'triangle-list' } });

  const pipes = {};
  const forMs = ms => {
    const k = ms ? 'ms' : 'one';
    if (pipes[k]) return pipes[k];
    const dt = ms ? 'texture_depth_multisampled_2d' : 'texture_depth_2d';

    const extMod = device.createShaderModule({ code: extractCode.replace('DEPTH_T', dt) });
    const extLayout = device.createBindGroupLayout({ entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: {} },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'depth', multisampled: ms } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      { binding: 5, visibility: GPUShaderStage.COMPUTE, texture: {} }] });
    const extPipe = device.createComputePipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [extLayout] }),
      compute: { module: extMod, entryPoint: 'csExtract' } });

    const renMod = device.createShaderModule({ code: renderCode.replace('DEPTH_T', dt) });
    const renLayout = device.createBindGroupLayout({ entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth', multisampled: ms } }] });
    const renPipe = device.createRenderPipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [renLayout] }),
      vertex: { module: renMod, entryPoint: 'vsSprite' },
      fragment: { module: renMod, entryPoint: 'fsSprite', targets: [{
        format: HDR,
        blend: {
          color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
          alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' },
        } }] },
      primitive: { topology: 'triangle-list' } });

    return (pipes[k] = { extLayout, extPipe, renLayout, renPipe });
  };

  const makeBufs = (w, h) => {
    const tilesX = Math.max(1, Math.ceil(w / TILE)), tilesY = Math.max(1, Math.ceil(h / TILE));
    const maxSprites = tilesX * tilesY;
    const spriteTex = device.createTexture({ size: [w, h], format: HDR,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
    const tex = device.createTexture({ size: [w, h], format,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
    const spriteBuf = device.createBuffer({ size: Math.max(32, maxSprites * 32), usage: GPUBufferUsage.STORAGE });
    const drawArgsBuf = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST });
    const ubuf = device.createBuffer({ size: 192, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const o = { w, h, tilesX, tilesY, maxSprites, spriteTex, spriteView: spriteTex.createView(),
      tex, texView: tex.createView(), spriteBuf, drawArgsBuf, ubuf };
    o.destroy = () => { spriteTex.destroy(); tex.destroy(); spriteBuf.destroy(); drawArgsBuf.destroy(); ubuf.destroy(); };
    return o;
  };

  const pool = [];
  const bufsFor = (w, h) => {
    const hit = pool.find(o => o.w === w && o.h === h);
    if (hit) return hit;
    if (pool.length >= 2) pool.shift().destroy();
    const o = makeBufs(w, h);
    pool.push(o);
    return o;
  };

  function apply(enc, srcTex, depthTex, ms, w, h, u, maskTex, own) {
    if (!u || !(u.strength > 1e-4)) return srcTex;
    const P = forMs(ms), o = own || bufsFor(w, h);
    const f = new Float32Array(40);
    f.set(u.vp, 0); f.set(u.ivp, 16);
    f.set([w, h, o.tilesX, o.tilesY], 32);
    f.set([u.near, u.strength, u.time || 0, o.maxSprites], 36);
    device.queue.writeBuffer(o.ubuf, 0, f);
    device.queue.writeBuffer(o.drawArgsBuf, 0, new Uint32Array([6, 0, 0, 0]));

    const srcView = srcTex.createView();
    const maskView = (maskTex || srcTex).createView();
    const dView = depthTex.createView({ aspect: 'depth-only' });

    const cp = enc.beginComputePass();
    cp.setPipeline(P.extPipe);
    cp.setBindGroup(0, device.createBindGroup({ layout: P.extLayout, entries: [
      { binding: 0, resource: srcView }, { binding: 1, resource: dView },
      { binding: 2, resource: { buffer: o.ubuf } }, { binding: 3, resource: { buffer: o.spriteBuf } },
      { binding: 4, resource: { buffer: o.drawArgsBuf } }, { binding: 5, resource: maskView }] }));
    cp.dispatchWorkgroups(o.tilesX, o.tilesY);
    cp.end();

    const rp = enc.beginRenderPass({ colorAttachments: [{ view: o.spriteView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }] });
    rp.setPipeline(P.renPipe);
    rp.setBindGroup(0, device.createBindGroup({ layout: P.renLayout, entries: [
      { binding: 0, resource: { buffer: o.ubuf } }, { binding: 1, resource: { buffer: o.spriteBuf } },
      { binding: 2, resource: dView }] }));
    rp.drawIndirect(o.drawArgsBuf, 0);
    rp.end();

    const mp = enc.beginRenderPass({ colorAttachments: [{ view: o.texView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }] });
    mp.setPipeline(compPipe);
    mp.setBindGroup(0, device.createBindGroup({ layout: compLayout, entries: [
      { binding: 0, resource: srcView }, { binding: 1, resource: o.spriteView }] }));
    mp.draw(3);
    mp.end();

    return o.tex;
  }

  function applyOnce(enc, srcTex, depthTex, ms, w, h, u, maskTex) {
    if (!u || !(u.strength > 1e-4)) return { tex: srcTex, destroy() {} };
    const o = makeBufs(w, h);
    apply(enc, srcTex, depthTex, ms, w, h, u, maskTex, o);
    return o;
  }

  return { apply, applyOnce };
}
