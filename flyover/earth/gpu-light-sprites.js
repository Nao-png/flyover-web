// WebGPU 版のビューア（gpu.html）の夜景用 3D 独立ライトスプライト（GPU インスタンシング＋レンズグレア）。
//
// 2 パス構成:
// 1. csExtractSprites（Compute, 16x16 画素タイルごとに強発光ピークを抽出）:
//    描画済み夜景フレームと逆 Z 深度バッファから、街灯・航空障害灯・車のライト・橋の灯りなど
//    鋭い強発光点の 3D 位置（カメラ原点）・色・強さを GPU バッファへ書き込み、drawIndirect 引数を更新する。
// 2. vsSprite / fsSprite（Render, drawIndirect による 3D ビルボード加算描画）:
//    各ライトをカメラ向きの 3D クワッドとして独立描画し、深度テスト（ソフト遮蔽）付きで
//    「明るい白芯＋6 条スターバースト回折＋ほのかな横アナモルフィック筋」を重ねる。
'use strict';
function makeLightSprites(device, format) {
  const TILE = 16;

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
  let basePx = vec2i(wid.xy) * ${TILE} + vec2i(lid.xy) * 2;
  var bestV = 0.0;
  var bestP = vec3f(0.0);
  var bestC = vec3f(0.0);
  var bestPx = vec2i(0);

  for (var dy = 0; dy < 2; dy++) {
    for (var dx = 0; dx < 2; dx++) {
      let px = basePx + vec2i(dx, dy);
      if (px.x < size.x && px.y < size.y) {
        let d = textureLoad(depth, px, 0);
        if (d > 0.0) {
          let c4 = textureLoad(src, px, 0);
          // 水面上の反射画素はスプライト化しない
          if (c4.a > 0.85) {
            let lin = pow(max(c4.rgb, vec3f(0.0)), vec3f(2.2));
            let peak = max(lin.r, max(lin.g, lin.b));
            if (peak > 0.58 && peak > bestV) {
              bestV = peak;
              bestP = unproject(px, d);
              bestC = lin;
              bestPx = px;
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

  if (lidx == 0u && wgPeak[0] > 0.58) {
    // 周囲 2 画素より突出した「点光源らしさ（局所コントラスト）」があるものだけを採用（広い白い面を避ける）
    let cpx = wgPx[0];
    var surround = 0.0;
    let offs = array<vec2i, 4>(vec2i(3, 0), vec2i(-3, 0), vec2i(0, 3), vec2i(0, -3));
    for (var k = 0; k < 4; k++) {
      let sp = clamp(cpx + offs[k], vec2i(0), size - 1);
      let sc = pow(max(textureLoad(src, sp, 0).rgb, vec3f(0.0)), vec3f(2.2));
      surround += max(sc.r, max(sc.g, sc.b)) * 0.25;
    }
    let contrast = wgPeak[0] - surround;
    if (contrast > 0.14) {
      let slot = atomicAdd(&drawArgs[1], 1u);
      if (slot < u32(p.misc.w)) {
        let dist = length(wgPos[0]);
        let pxRad = clamp(mix(22.0, 7.5, smoothstep(80.0, 2500.0, dist)) * (0.7 + 0.5 * contrast), 6.0, 28.0);
        let inten = clamp(contrast * 1.4, 0.15, 1.8) * p.misc.y;
        sprites[slot] = Sprite(wgPos[0], pxRad, wgCol[0], inten);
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
  if (clip.w <= 0.0) {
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
  // 深度テスト（ソフト遮蔽）: 建物の裏に隠れたスプライトは出さない
  let px = clamp(vec2i(i.pos.xy), vec2i(0), vec2i(p.size.xy) - 1);
  let sd = textureLoad(depth, px, 0);
  if (sd > i.refDepth * 1.08) { discard; }

  // 明るい白芯 + 6 条スターバースト回折 + ほのかな横アナモルフィック筋
  let core = exp(-r * r * 36.0);
  let halo = exp(-r * 4.8) * 0.22;
  let ang = atan2(i.local.y, i.local.x);
  let star = pow(max(abs(cos(ang * 3.0)), 0.0), 18.0) * exp(-r * 3.2) * 0.34;
  let anam = exp(-abs(i.local.y) * 14.0 - abs(i.local.x) * 2.2) * 0.16;

  let lum = (core * 0.45 + halo + star + anam) * i.intensity * (1.0 - smoothstep(0.75, 1.0, r));
  let col = mix(i.color, vec3f(1.0, 0.98, 0.95), clamp(core * 0.85, 0.0, 1.0)) * lum;
  // 元の画面（sRGB）へ加算合成するので sRGB 相当の控えめな値で出力
  return vec4f(pow(max(col, vec3f(0.0)), vec3f(1.0 / 2.2)) * 0.42, 0.0);
}`;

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
      { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } }] });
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
        format,
        blend: {
          color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
          alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' },
        } }] },
      primitive: { topology: 'triangle-list' } });

    return (pipes[k] = { extLayout, extPipe, renLayout, renPipe });
  };

  const makeBufs = (w, h) => {
    const tilesX = Math.max(1, Math.ceil(w / TILE)), tilesY = Math.max(1, Math.ceil(h / TILE));
    const maxSprites = Math.min(tilesX * tilesY, 16384);
    const spriteBuf = device.createBuffer({ size: Math.max(32, maxSprites * 32), usage: GPUBufferUsage.STORAGE });
    const drawArgsBuf = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST });
    const ubuf = device.createBuffer({ size: 192, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const o = { w, h, tilesX, tilesY, maxSprites, spriteBuf, drawArgsBuf, ubuf };
    o.destroy = () => { spriteBuf.destroy(); drawArgsBuf.destroy(); ubuf.destroy(); };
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

  // targetTex（src と同じテクスチャに loadOp:'load' で加算描画する）
  function apply(enc, srcTex, depthTex, ms, w, h, u, own) {
    const P = forMs(ms), o = own || bufsFor(w, h);
    const f = new Float32Array(40);
    f.set(u.vp, 0); f.set(u.ivp, 16);
    f.set([w, h, o.tilesX, o.tilesY], 32);
    f.set([u.near, u.strength, u.time || 0, o.maxSprites], 36);
    device.queue.writeBuffer(o.ubuf, 0, f);
    // drawIndirect: vertexCount=6, instanceCount=0 (atomicAdd で加算), firstVertex=0, firstInstance=0
    device.queue.writeBuffer(o.drawArgsBuf, 0, new Uint32Array([6, 0, 0, 0]));

    const srcView = srcTex.createView();
    const dView = depthTex.createView({ aspect: 'depth-only' });

    // Pass 1: Compute で強発光点を抽出
    const cp = enc.beginComputePass();
    cp.setPipeline(P.extPipe);
    cp.setBindGroup(0, device.createBindGroup({ layout: P.extLayout, entries: [
      { binding: 0, resource: srcView }, { binding: 1, resource: dView },
      { binding: 2, resource: { buffer: o.ubuf } }, { binding: 3, resource: { buffer: o.spriteBuf } },
      { binding: 4, resource: { buffer: o.drawArgsBuf } }] }));
    cp.dispatchWorkgroups(o.tilesX, o.tilesY);
    cp.end();

    // Pass 2: drawIndirect で 3D ビルボードグレアを加算描画（元テクスチャへ直接上乗せ）
    const rp = enc.beginRenderPass({ colorAttachments: [{ view: srcView, loadOp: 'load', storeOp: 'store' }] });
    rp.setPipeline(P.renPipe);
    rp.setBindGroup(0, device.createBindGroup({ layout: P.renLayout, entries: [
      { binding: 0, resource: { buffer: o.ubuf } }, { binding: 1, resource: { buffer: o.spriteBuf } },
      { binding: 2, resource: dView }] }));
    rp.drawIndirect(o.drawArgsBuf, 0);
    rp.end();

    return srcTex;
  }

  function applyOnce(enc, srcTex, depthTex, ms, w, h, u) {
    const o = makeBufs(w, h);
    apply(enc, srcTex, depthTex, ms, w, h, u, o);
    return o;
  }

  return { apply, applyOnce };
}
