// WebGPU 版のビューア（gpu.html）の夜景の、街明かりが壁や路面を照らす光（間接光）。画面に描いたものから求める。
// 1. 画面を 16 x 16 画素の区画に分け、区画ごとに一番強く光っている所（窓・街灯・ネオン・車の明かり。水面と空は除く）の
//    位置（奥行きから戻す）と、光の強さで重みをつけた色を 1 つ選ぶ（csExtract）
// 2. 縦横半分の大きさで、画素ごとに面の向きを奥行きの差から求め（上下左右 1 画素。空と接する輪郭では弱める）、
//    (a) まわり 5 x 5 区画で選んだ明かりから届く光と、(b) 画面の上を 8 方向に 4 歩ずつ進んで拾う、まわりの明るい面から
//    はね返る光を足す（fsGI）。アルファには距離の log2 を入れておく（16 ビットの浮動小数点でも遠くの距離がつぶれない）
// 3. 元の大きさに戻すとき、距離の log2 が近い画素だけを混ぜ（3 x 3）、建物の輪郭から夜空へ光がにじまないようにする。
//    暗い所にだけ、足しすぎないよう上限（線形で 0.035）をつけて足す。木や草（緑の強い画素）は照り返しを弱める（fsComp）
// 画面を浮動小数点の形式で描いたとき（?hdr=0 でないとき）も、拾う明かりの明るさは 1 までにする（1 を超える強い明かりを
// そのまま使うと、屋上の赤い灯のまわりなどに区画の形の四角いむらが出た）
// アルファ（1 - 水面）はそのまま残す
'use strict';
function makeNightGI(device, format, hdr = false) {
  const TILE = 16;
  const HDR = 'rgba16float';

  const extractCode = /* wgsl */`
struct P {
  ivp: mat4x4f,
  size: vec4f,    // x: w, y: h, z: tilesX, w: tilesY
  misc: vec4f,    // x: near, y: strength, z: time, w: cityGlow
};
struct ClusterLight {
  pos: vec3f,
  radius: f32,
  color: vec3f,
  power: f32,
};
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var depth: DEPTH_T;
@group(0) @binding(2) var<uniform> p: P;
@group(0) @binding(3) var<storage, read_write> lights: array<ClusterLight>;

var<workgroup> wgScore: array<f32, 64>;
var<workgroup> wgPos: array<vec3f, 64>;
var<workgroup> wgCol: array<vec3f, 64>;
var<workgroup> wgFlux: array<f32, 64>;
var<workgroup> wgFluxCol: array<vec3f, 64>;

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
  var bestS = 0.0;
  var bestP = vec3f(0.0);
  var bestC = vec3f(0.0);
  var flux = 0.0;
  var fluxCol = vec3f(0.0);

  for (var dy = 0; dy < 2; dy++) {
    for (var dx = 0; dx < 2; dx++) {
      let px = basePx + vec2i(dx, dy);
      if (px.x < size.x && px.y < size.y) {
        let d = textureLoad(depth, px, 0);
        if (d > 1e-6) {
          let c4 = textureLoad(src, px, 0);
          if (c4.a > 0.85) {
            let lin = ${hdr ? 'min(max(c4.rgb, vec3f(0.0)), vec3f(1.0))' : 'pow(max(c4.rgb, vec3f(0.0)), vec3f(2.2))'};
            let lum = dot(lin, vec3f(0.2126, 0.7152, 0.0722));
            let exc = max(lum - ${hdr ? '0.28' : '0.16'}, 0.0);
            if (exc > 0.0) {
              let p3 = unproject(px, d);
              let dist2 = dot(p3, p3);
              if (dist2 > 0.25 && dist2 < 1e8) {
                flux += exc;
                fluxCol += lin * exc;
                if (exc > bestS) {
                  bestS = exc;
                  bestP = p3;
                  bestC = lin;
                }
              }
            }
          }
        }
      }
    }
  }

  wgScore[lidx] = bestS;
  wgPos[lidx] = bestP;
  wgCol[lidx] = bestC;
  wgFlux[lidx] = flux;
  wgFluxCol[lidx] = fluxCol;
  workgroupBarrier();

  for (var stride = 32u; stride > 0u; stride >>= 1u) {
    if (lidx < stride) {
      wgFlux[lidx] += wgFlux[lidx + stride];
      wgFluxCol[lidx] += wgFluxCol[lidx + stride];
      if (wgScore[lidx + stride] > wgScore[lidx]) {
        wgScore[lidx] = wgScore[lidx + stride];
        wgPos[lidx] = wgPos[lidx + stride];
        wgCol[lidx] = wgCol[lidx + stride];
      }
    }
    workgroupBarrier();
  }

  if (lidx == 0u) {
    let tilesX = u32(p.size.z);
    let idx = wid.y * tilesX + wid.x;
    let sc = wgScore[0];
    let fl = wgFlux[0];
    if (sc > 0.008 && fl > 0.008) {
      let dist = length(wgPos[0]);
      let rad = clamp(14.0 + dist * 0.02, 14.0, 52.0);
      let avgCol = wgFluxCol[0] / max(fl, 1e-4);
      let col = mix(wgCol[0], avgCol, 0.45);
      let pwr = min(sc * 0.75 + fl * 0.02, 2.5);
      lights[idx] = ClusterLight(wgPos[0], rad, col, pwr);
    } else {
      lights[idx] = ClusterLight(vec3f(0.0), 0.0, vec3f(0.0), 0.0);
    }
  }
}`;

  const giCode = /* wgsl */`
struct P {
  ivp: mat4x4f,
  size: vec4f,    // x: w, y: h, z: tilesX, w: tilesY
  misc: vec4f,    // x: near, y: strength, z: time, w: cityGlow
};
struct ClusterLight {
  pos: vec3f,
  radius: f32,
  color: vec3f,
  power: f32,
};
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var depth: DEPTH_T;
@group(0) @binding(2) var<uniform> p: P;
@group(0) @binding(3) var<storage, read> lights: array<ClusterLight>;

struct V { @builtin(position) pos: vec4f };
@vertex fn vs(@builtin(vertex_index) i: u32) -> V {
  let q = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return V(vec4f(q * 2.0 - 1.0, 0.0, 1.0));
}

fn depthAt(px: vec2i) -> f32 {
  let s = vec2i(p.size.xy);
  return textureLoad(depth, clamp(px, vec2i(0), s - 1), 0);
}

fn unproject(px: vec2i, d: f32) -> vec3f {
  let uv = (vec2f(px) + 0.5) / p.size.xy;
  let ndc = vec4f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, d, 1.0);
  let h = p.ivp * ndc;
  return h.xyz / h.w;
}

struct NormalInfo {
  n: vec3f,
  edgeFade: f32,
};

// 上下左右 1 画素の奥行きの差から面の向き N を求める（差の小さい側を使い、輪郭をまたがない）。空と接する輪郭では弱める
fn reconNormal(px: vec2i, d0: f32, p0: vec3f) -> NormalInfo {
  let dR = depthAt(px + vec2i(1, 0));
  let dL = depthAt(px - vec2i(1, 0));
  let dD = depthAt(px + vec2i(0, 1));
  let dU = depthAt(px - vec2i(0, 1));

  let skyAdj = !(dR > 1e-6) || !(dL > 1e-6) || !(dD > 1e-6) || !(dU > 1e-6);
  let diffR = abs(dR - d0);
  let diffL = abs(dL - d0);
  let diffD = abs(dD - d0);
  let diffU = abs(dU - d0);

  let useR = (diffR <= diffL && dR > 1e-6) || !(dL > 1e-6);
  let useD = (diffD <= diffU && dD > 1e-6) || !(dU > 1e-6);
  let pxX = select(px - vec2i(1, 0), px + vec2i(1, 0), useR);
  let dX = select(dL, dR, useR);
  let pxY = select(px - vec2i(0, 1), px + vec2i(0, 1), useD);
  let dY = select(dU, dD, useD);

  let fallback = normalize(-p0);
  if (!(dX > 1e-6) || !(dY > 1e-6)) {
    return NormalInfo(fallback, 0.2);
  }
  // 左右とも、または上下とも奥行きが大きく変わる所（輪郭）でも弱める
  let jumpX = abs(dX - d0) > d0 * 0.25;
  let jumpY = abs(dY - d0) > d0 * 0.25;
  let edgeFade = select(1.0, 0.2, skyAdj || jumpX || jumpY);

  var tX = unproject(pxX, dX) - p0;
  var tY = unproject(pxY, dY) - p0;
  if (!useR) { tX = -tX; }
  if (!useD) { tY = -tY; }
  let n = cross(tY, tX);
  let l2 = dot(n, n);
  if (!(l2 > 1e-8 && l2 < 1e20)) {
    return NormalInfo(fallback, edgeFade);
  }
  var nn = n * inverseSqrt(l2);
  if (dot(nn, p0) > 0.0) { nn = -nn; }
  return NormalInfo(nn, edgeFade);
}

fn hash2(q: vec2f) -> f32 {
  var v = bitcast<vec2u>(vec2i(q)) * 1664525u + 1013904223u;
  v.x += v.y * 1664525u; v.y += v.x * 1664525u;
  v ^= v >> vec2u(16u);
  return f32((v.x + v.y * 3u) >> 8u) / 16777216.0;
}

@fragment fn fsGI(i: V) -> @location(0) vec4f {
  let size = vec2i(p.size.xy);
  let px = min(vec2i(i.pos.xy) * 2, size - 1);
  let d0 = depthAt(px);
  if (!(d0 > 1e-6)) { return vec4f(0.0, 0.0, 0.0, -1.0); }

  let p0 = unproject(px, d0);
  let dist2_0 = dot(p0, p0);
  if (!(dist2_0 > 0.01 && dist2_0 < 1e10)) { return vec4f(0.0, 0.0, 0.0, -1.0); }
  let dist0 = sqrt(dist2_0);
  let logDist0 = log2(clamp(dist0, 1.0, 65536.0));

  let farFade = 1.0 - smoothstep(1200.0, 4000.0, dist0);
  if (!(farFade > 0.0)) { return vec4f(0.0, 0.0, 0.0, logDist0); }

  let ni = reconNormal(px, d0, p0);
  let N = ni.n;

  // (a) まわり 5 x 5 区画で選んだ明かりから届く光
  let tx0 = px.x / ${TILE};
  let ty0 = px.y / ${TILE};
  let tilesX = i32(p.size.z);
  let tilesY = i32(p.size.w);
  var direct = vec3f(0.0);

  for (var oy = -2; oy <= 2; oy++) {
    let ty = ty0 + oy;
    if (ty < 0 || ty >= tilesY) { continue; }
    for (var ox = -2; ox <= 2; ox++) {
      let tx = tx0 + ox;
      if (tx < 0 || tx >= tilesX) { continue; }
      let lt = lights[u32(ty * tilesX + tx)];
      if (!(lt.power > 0.0 && lt.radius > 0.0)) { continue; }
      let Lvec = lt.pos - p0;
      let d2 = dot(Lvec, Lvec);
      let r2 = lt.radius * lt.radius;
      if (!(d2 > 1.0 && d2 < r2)) { continue; }
      let dist = sqrt(d2);
      let selfFade = smoothstep(2.0, 7.0, dist);
      let L = Lvec / dist;
      let ndl = clamp((dot(N, L) + 0.12) / 1.12, 0.0, 1.0);
      let q = 1.0 - d2 / r2;
      let atten = (q * q) / (1.0 + d2 * 0.015);
      direct += lt.color * (lt.power * ndl * atten * selfFade);
    }
  }

  // (b) 画面の上を 8 方向に 4 歩ずつ進んで拾う、まわりの明るい面からはね返る光
  let rnd = hash2(vec2f(px) + vec2f(13.7, 29.3));
  let baseAng = rnd * 6.2831853;
  var gi = vec3f(0.0);
  let nDirs = 8;
  let nSteps = 4;
  for (var dir = 0; dir < nDirs; dir++) {
    let ang = baseAng + f32(dir) * 0.78539816; // 45°
    let dir2 = vec2f(cos(ang), sin(ang));
    var stepPx = 4.0 + rnd * 2.5;
    for (var st = 0; st < nSteps; st++) {
      let sp = px + vec2i(dir2 * stepPx);
      stepPx *= 1.85;
      if (sp.x < 0 || sp.y < 0 || sp.x >= size.x || sp.y >= size.y) { break; }
      let sd = depthAt(sp);
      if (!(sd > 1e-6)) { continue; }
      let s4 = textureLoad(src, sp, 0);
      if (s4.a < 0.85) { continue; }
      let sp3 = unproject(sp, sd);
      let dv = sp3 - p0;
      let d2 = dot(dv, dv);
      if (!(d2 > 2.25 && d2 < 8100.0)) { continue; } // 1.5〜90 m
      let L = dv * inverseSqrt(d2);
      let ndl = clamp((dot(N, L) + 0.08) / 1.08, 0.0, 1.0);
      if (!(ndl > 0.01)) { continue; }
      let sc = ${hdr ? 'min(max(s4.rgb, vec3f(0.0)), vec3f(1.0))' : 'pow(max(s4.rgb, vec3f(0.0)), vec3f(2.2))'};
      let lum = dot(sc, vec3f(0.2126, 0.7152, 0.0722));
      let emit = max(lum - ${hdr ? '0.22' : '0.12'}, 0.0) / max(lum, 1e-4);
      let falloff = 1.0 / (1.0 + d2 * 0.008);
      gi += sc * (emit * ndl * falloff);
    }
  }
  gi *= (1.0 / f32(nDirs));

  let total = (direct * 0.14 + gi * 0.18) * p.misc.y * farFade * ni.edgeFade;
  let safeTotal = clamp(select(vec3f(0.0), total, total == total), vec3f(0.0), vec3f(0.8));
  return vec4f(safeTotal, logDist0);
}`;

  const compCode = /* wgsl */`
struct P {
  ivp: mat4x4f,
  size: vec4f,
  misc: vec4f,
};
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var depth: DEPTH_T;
@group(0) @binding(2) var giTex: texture_2d<f32>;
@group(0) @binding(3) var<uniform> p: P;

struct V { @builtin(position) pos: vec4f };
@vertex fn vs(@builtin(vertex_index) i: u32) -> V {
  let q = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return V(vec4f(q * 2.0 - 1.0, 0.0, 1.0));
}

fn unproject(px: vec2i, d: f32) -> vec3f {
  let uv = (vec2f(px) + 0.5) / p.size.xy;
  let ndc = vec4f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, d, 1.0);
  let h = p.ivp * ndc;
  return h.xyz / h.w;
}

@fragment fn fsComp(i: V) -> @location(0) vec4f {
  let px = vec2i(i.pos.xy);
  let c4 = textureLoad(src, px, 0);
  let d0 = textureLoad(depth, px, 0);
  if (!(d0 > 1e-6)) { return c4; }
  let water = 1.0 - c4.a;
  if (water > 0.98) { return c4; }

  let p0 = unproject(px, d0);
  let dist2_0 = dot(p0, p0);
  if (!(dist2_0 > 0.01 && dist2_0 < 1e10)) { return c4; }
  let logDist0 = log2(clamp(sqrt(dist2_0), 1.0, 65536.0));

  let giSize = vec2i(textureDimensions(giTex));
  let gpx = px / 2;
  var acc = vec3f(0.0);
  var wsum = 0.0;

  for (var oy = -1; oy <= 1; oy++) {
    for (var ox = -1; ox <= 1; ox++) {
      let sp = clamp(gpx + vec2i(ox, oy), vec2i(0), giSize - 1);
      let g = textureLoad(giTex, sp, 0);
      if (!(g.a >= 0.0)) { continue; }
      let dw = exp(-abs(g.a - logDist0) / 0.14);
      let sw = select(select(0.25, 0.5, ox == 0 || oy == 0), 1.0, ox == 0 && oy == 0);
      let w = dw * sw;
      acc += g.rgb * w;
      wsum += w;
    }
  }
  if (!(wsum > 1e-3)) { return c4; }
  let bounce = max(acc / wsum, vec3f(0.0));
  let baseLin = ${hdr ? 'max(c4.rgb, vec3f(0.0))' : 'pow(max(c4.rgb, vec3f(0.0)), vec3f(2.2))'};
  let baseLum = dot(baseLin, vec3f(0.2126, 0.7152, 0.0722));
  // 明るく光っている窓や明かりには足さず、暗い壁や路地にだけ足す
  let darkMask = (1.0 - smoothstep(${hdr ? '0.15, 0.65' : '0.08, 0.35'}, baseLum)) * (1.0 - water);
  // 川岸の木や草（緑の強い画素）は照り返しを弱める（色は強めない）
  let greenDom = smoothstep(0.02, 0.14, (c4.g - max(c4.r, c4.b)) / max(c4.g, 0.04));
  let surfK = mix(0.28, 0.08, greenDom);
  let addLin = clamp(bounce * surfK * darkMask, vec3f(0.0), vec3f(${hdr ? '0.045' : '0.035'}));
  let safeAdd = max(select(vec3f(0.0), addLin, addLin == addLin), vec3f(0.0));
  let outLin = baseLin + safeAdd;
  return vec4f(${hdr ? 'outLin' : 'pow(outLin, vec3f(1.0 / 2.2))'}, c4.a);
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
      { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } }] });
    const extPipe = device.createComputePipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [extLayout] }),
      compute: { module: extMod, entryPoint: 'csExtract' } });

    const giMod = device.createShaderModule({ code: giCode.replace('DEPTH_T', dt) });
    const giLayout = device.createBindGroupLayout({ entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: {} },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth', multisampled: ms } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } }] });
    const giPipe = device.createRenderPipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [giLayout] }),
      vertex: { module: giMod, entryPoint: 'vs' },
      fragment: { module: giMod, entryPoint: 'fsGI', targets: [{ format: HDR }] },
      primitive: { topology: 'triangle-list' } });

    const compMod = device.createShaderModule({ code: compCode.replace('DEPTH_T', dt) });
    const compLayout = device.createBindGroupLayout({ entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: {} },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth', multisampled: ms } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: {} },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } }] });
    const compPipe = device.createRenderPipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [compLayout] }),
      vertex: { module: compMod, entryPoint: 'vs' },
      fragment: { module: compMod, entryPoint: 'fsComp', targets: [{ format }] },
      primitive: { topology: 'triangle-list' } });

    return (pipes[k] = { extLayout, extPipe, giLayout, giPipe, compLayout, compPipe });
  };

  const makeTarget = (w, h) => {
    const hw = Math.max(1, Math.ceil(w / 2)), hh = Math.max(1, Math.ceil(h / 2));
    const tilesX = Math.max(1, Math.ceil(w / TILE)), tilesY = Math.max(1, Math.ceil(h / TILE));
    const giTex = device.createTexture({ size: [hw, hh], format: HDR,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
    const tex = device.createTexture({ size: [w, h], format,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
    const lightsBuf = device.createBuffer({ size: Math.max(32, tilesX * tilesY * 32), usage: GPUBufferUsage.STORAGE });
    const ubuf = device.createBuffer({ size: 128, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const o = { w, h, hw, hh, tilesX, tilesY, giTex, giView: giTex.createView(), tex, texView: tex.createView(), lightsBuf, ubuf };
    o.destroy = () => { giTex.destroy(); tex.destroy(); lightsBuf.destroy(); ubuf.destroy(); };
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

  function apply(enc, src, depthTex, ms, w, h, u, own) {
    if (!u || !(u.strength > 1e-4)) return src;
    const P = forMs(ms), o = own || outFor(w, h);
    const f = new Float32Array(24);
    f.set(u.ivp, 0);
    f.set([w, h, o.tilesX, o.tilesY], 16);
    f.set([u.near, u.strength, u.time || 0, u.cityGlow || 0], 20);
    device.queue.writeBuffer(o.ubuf, 0, f);

    const srcView = src.createView();
    const dView = depthTex.createView({ aspect: 'depth-only' });

    const cp = enc.beginComputePass();
    cp.setPipeline(P.extPipe);
    cp.setBindGroup(0, device.createBindGroup({ layout: P.extLayout, entries: [
      { binding: 0, resource: srcView }, { binding: 1, resource: dView },
      { binding: 2, resource: { buffer: o.ubuf } }, { binding: 3, resource: { buffer: o.lightsBuf } }] }));
    cp.dispatchWorkgroups(o.tilesX, o.tilesY);
    cp.end();

    const gp = enc.beginRenderPass({ colorAttachments: [{ view: o.giView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, -1] }] });
    gp.setPipeline(P.giPipe);
    gp.setBindGroup(0, device.createBindGroup({ layout: P.giLayout, entries: [
      { binding: 0, resource: srcView }, { binding: 1, resource: dView },
      { binding: 2, resource: { buffer: o.ubuf } }, { binding: 3, resource: { buffer: o.lightsBuf } }] }));
    gp.draw(3);
    gp.end();

    const mp = enc.beginRenderPass({ colorAttachments: [{ view: o.texView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }] });
    mp.setPipeline(P.compPipe);
    mp.setBindGroup(0, device.createBindGroup({ layout: P.compLayout, entries: [
      { binding: 0, resource: srcView }, { binding: 1, resource: dView },
      { binding: 2, resource: o.giView }, { binding: 3, resource: { buffer: o.ubuf } }] }));
    mp.draw(3);
    mp.end();

    return o.tex;
  }

  function applyOnce(enc, src, depthTex, ms, w, h, u) {
    if (!u || !(u.strength > 1e-4)) return { tex: src, destroy() {} };
    const o = makeTarget(w, h);
    apply(enc, src, depthTex, ms, w, h, u, o);
    return o;
  }

  return { apply, applyOnce };
}
