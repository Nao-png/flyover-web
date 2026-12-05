// WebGPU 版のビューア（gpu.html）の、写真を GPU に載せるテクスチャまわり: 画像の展開（decodeImage）、ミップマップ、
// GPU 用の圧縮形式（BC4・BC5）への変換と OPFS のキャッシュ、HEVC のコマ（VideoFrame）から明るさ（Y）と色（UV）の
// テクスチャを作る処理、1 画素の空のテクスチャ。gpu-render.js から切り出したもの（中身は前と同じ）。
// makePhotoTextures の o: params（URL の値）、BC（圧縮形式を使うか）、NIGHT（夜景か）、mipModule・extModule（ミップマップと
// コマを写すシェーダー）、mipSampler（そのサンプラー）。返すもののうち upReady（載せるのに使うパイプラインができたか）と
// upSubmits（まとめて送った回数）は、変わっていく値なので、そのつど読む
'use strict';
function makePhotoTextures(device, o) {
const { params, BC, NIGHT, mipModule, extModule, mipSampler } = o;
// 写真のテクスチャの GPU のメモリ（ミップマップの 3 分の 1 を含む。調べる用）
const mem = { fly: 0, ground: 0 };
const BYTES = { rgba8unorm: 4, r8unorm: 1, rg8unorm: 2, 'bc4-r-unorm': 0.5, 'bc5-rg-unorm': 1 };
function photoTexture(w, h, fmt, acc) {
  const levels = Math.floor(Math.log2(Math.max(w, h))) + 1;
  const tex = device.createTexture({ size: [w, h], format: fmt, mipLevelCount: levels,
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT });
  tex.bytes = Math.round(w * h * BYTES[fmt] * 4 / 3); tex.acc = acc;
  mem[acc] += tex.bytes;
  return { tex, levels };
}
// 写真を GPU に載せる命令（ミップマップ、Y・UV への変換、BC 圧縮）は 1 つにまとめて、コマの終わり（コマの外で
// 作ったときは今の仕事の終わり）に 1 回で送る。送る前に捨てられないもの（作業用のテクスチャやバッファ、HEVC の
// コマ）は送ったあとで捨てる。?batch=0 で 1 枚ずつ送る
const BATCH = params.get('batch') !== '0';
let upEnc = null, upAfter = [], upSubmits = 0;
function upEncoder() {
  if (!upEnc) { upEnc = device.createCommandEncoder(); setTimeout(flushUploads, 0); }
  return upEnc;
}
function upDone() { if (!BATCH) flushUploads(); }
function afterUpload(fn) { if (upEnc) upAfter.push(fn); else fn(); }
function flushUploads() {
  if (!upEnc) return;
  device.queue.submit([upEnc.finish()]);
  upEnc = null; upSubmits++;
  const after = upAfter;
  upAfter = [];
  after.forEach(f => f());
}
function dropTexture(tex) { if (tex.acc) mem[tex.acc] -= tex.bytes; afterUpload(() => tex.destroy()); }
// JPEG・PNG は ImageDecoder で開いて CPU に出し（JPEG は Y・U・V のまま、ほかは RGBA）、GPU には putPixels で
// 送る。ImageBitmap を copyExternalImageToTexture で写すと、描いている最中は 1 枚で数十 ms 止まることがある。yuv が true なら、I420 のときは { w, h, y, uv }（UV は U と V を交互に並べたもの）。開けなければ ImageBitmap。
// ?imgdec=0 で今までどおり ImageBitmap
const IMGDEC = typeof ImageDecoder !== 'undefined' && params.get('imgdec') !== '0';
// straight が true なら、色をアルファで掛けない（夜景の道路の画像。アルファに夜の明るさが入っている）
async function decodeImage(data, type, yuv, straight = false) {
  const bitmap = () => createImageBitmap(new Blob([data], { type }), straight ? { premultiplyAlpha: 'none' } : undefined);
  if (!IMGDEC) return bitmap();
  let dec = null, f = null;
  try {
    dec = new ImageDecoder({ data, type, premultiplyAlpha: straight ? 'none' : 'default' });
    f = (await dec.decode()).image;
    const w = f.visibleRect.width, h = f.visibleRect.height;
    if (yuv && f.format === 'I420') {
      const buf = new Uint8Array(f.allocationSize());
      const [py, pu, pv] = await f.copyTo(buf);
      let y = buf.subarray(py.offset, py.offset + w * h);
      if (py.stride !== w) {
        y = new Uint8Array(w * h);
        for (let j = 0; j < h; j++) y.set(buf.subarray(py.offset + j * py.stride, py.offset + j * py.stride + w), j * w);
      }
      const cw = (w + 1) >> 1, ch = (h + 1) >> 1, uv = new Uint8Array(cw * ch * 2);
      for (let j = 0; j < ch; j++) {
        const ou = pu.offset + j * pu.stride, ov = pv.offset + j * pv.stride, o = j * cw * 2;
        for (let i = 0; i < cw; i++) { uv[o + 2 * i] = buf[ou + i]; uv[o + 2 * i + 1] = buf[ov + i]; }
      }
      return { w, h, y, uv };
    }
    const rgba = new Uint8Array(w * h * 4);
    await f.copyTo(rgba, { format: 'RGBA' });
    return { w, h, rgba };
  } catch (e) {
    return bitmap();
  } finally {
    if (f) f.close();
    if (dec) dec.close();
  }
}
// CPU の画素（items: { tex, data, w, h, bpp }）をテクスチャの一番上の段に送る。書き込める状態で作ったバッファに 1 行
// 256 バイトにそろえて詰め、テクスチャへの写しはまとめた命令の中で（queue.writeTexture は、描いている最中だと 1 回で
// 100 ms を超えて待たされることがある）
function putPixels(items) {
  let size = 0;
  const lay = items.map(it => { const row = Math.ceil(it.w * it.bpp / 256) * 256, o = size; size += row * it.h; return { row, o }; });
  const buf = device.createBuffer({ size, usage: GPUBufferUsage.COPY_SRC, mappedAtCreation: true });
  const dst = new Uint8Array(buf.getMappedRange());
  items.forEach((it, k) => {
    const { row, o } = lay[k], w = it.w * it.bpp;
    if (row === w) dst.set(it.data.subarray(0, w * it.h), o);
    else for (let j = 0; j < it.h; j++) dst.set(it.data.subarray(j * w, j * w + w), o + j * row);
  });
  buf.unmap();
  const enc = upEncoder();
  items.forEach((it, k) => enc.copyBufferToTexture({ buffer: buf, offset: lay[k].o, bytesPerRow: lay[k].row, rowsPerImage: it.h },
    { texture: it.tex }, [it.w, it.h]));
  afterUpload(() => buf.destroy());
}
// 画像（ImageBitmap か decodeImage の RGBA）をテクスチャの一番上の段に写す。r8unorm なら赤だけ
function putImage(src, tex) {
  if (!src.rgba) {
    device.queue.copyExternalImageToTexture({ source: src }, { texture: tex }, [src.width, src.height]);
    src.close();
    return;
  }
  let data = src.rgba, bpp = 4;
  if (tex.format === 'r8unorm') {
    data = new Uint8Array(src.w * src.h);
    for (let i = 0; i < data.length; i++) data[i] = src.rgba[i * 4];
    bpp = 1;
  } else if (tex.format === 'rg8unorm') {
    data = new Uint8Array(src.w * src.h * 2);
    for (let i = 0; i < src.w * src.h; i++) { data[i * 2] = src.rgba[i * 4]; data[i * 2 + 1] = src.rgba[i * 4 + 1]; }
    bpp = 2;
  }
  putPixels([{ tex, data, w: src.w, h: src.h, bpp }]);
}
const imageSize = src => src.rgba || src.y ? [src.w, src.h] : [src.width, src.height];
const mipPipes = new Map();
const pipeFor = (fmt, entry) => {
  const k = fmt + entry;
  if (!mipPipes.has(k)) mipPipes.set(k, device.createRenderPipeline({ layout: 'auto', vertex: { module: mipModule, entryPoint: 'vs' },
    fragment: { module: mipModule, entryPoint: entry, targets: [{ format: fmt }] }, primitive: { topology: 'triangle-list' } }));
  return mipPipes.get(k);
};
// 写真を GPU に載せるときに使うパイプラインは、起動のときに先に作っておく（使うときに作ると、そのコマが重くなる）。
// できるのは待たずに先へ進む（0.2 秒ほどかかり、その間タイルを読み始められなかった）。使うのは、HEVC の展開を頼むの
// （hevcNext）と描くの（tick）を、下の bcPipe と合わせてできてから（upReady）
const extPipes = new Map();
const upPipesP = Promise.all([
  ...[['rgba8unorm', 'fs'], ['r8unorm', 'fs'], ['rg8unorm', 'fs'], ['r8unorm', 'fsY'], ['rg8unorm', 'fsUV']].map(([fmt, entry]) =>
    device.createRenderPipelineAsync({ layout: 'auto', vertex: { module: mipModule, entryPoint: 'vs' },
      fragment: { module: mipModule, entryPoint: entry, targets: [{ format: fmt }] }, primitive: { topology: 'triangle-list' } })
      .then(p => mipPipes.set(fmt + entry, p))),
  ...[['r8unorm', 'fsY'], ['rg8unorm', 'fsUV']].map(([fmt, entry]) =>
    device.createRenderPipelineAsync({ layout: 'auto', vertex: { module: extModule, entryPoint: 'vs' },
      fragment: { module: extModule, entryPoint: entry, targets: [{ format: fmt }] }, primitive: { topology: 'triangle-list' } })
      .then(p => extPipes.set(entry, p))),
]);
const blitCache = new WeakMap();
function blit(enc, pipe, src, dst) {
  let m = blitCache.get(pipe);
  if (!m) { m = new WeakMap(); blitCache.set(pipe, m); }
  let bind = m.get(src);
  if (!bind) {
    bind = device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [
      { binding: 0, resource: mipSampler }, { binding: 1, resource: src }] });
    m.set(src, bind);
  }
  const pass = enc.beginRenderPass({ colorAttachments: [{ view: dst, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }] });
  pass.setPipeline(pipe); pass.setBindGroup(0, bind); pass.draw(3); pass.end();
}
function makeMips(enc, tex, levels) {
  const pipe = pipeFor(tex.format, 'fs');
  for (let l = 1; l < levels; l++) {
    blit(enc, pipe, tex.createView({ baseMipLevel: l - 1, mipLevelCount: 1 }), tex.createView({ baseMipLevel: l, mipLevelCount: 1 }));
  }
}
// 画像（ImageBitmap）をミップマップ付きのテクスチャに（fmt が r8unorm なら赤だけ。日の当たり方の画像）
function bitmapTexture(src, acc, fmt = 'rgba8unorm') {
  const [w, h] = imageSize(src);
  const { tex, levels } = photoTexture(w, h, fmt, acc);
  putImage(src, tex);
  makeMips(upEncoder(), tex, levels);
  upDone();
  return tex;
}
// 写真の圧縮: 明るさ（r8）を BC4、色（rg8）を BC5 にする。4 x 4 画素ごとに、いちばん明るい値と暗い値と、その間の
// 8 段階のどれかで表す（1 画素 4 ビット。メモリと GPU が読む量が半分になる）。ミップマップを作ったあとの各段を、
// GPU の計算シェーダーで 1 ブロックずつ詰めてバッファに書き、テクスチャに写す。大きさが 4 の倍数でなければしない
const BC_WGSL = /* wgsl */`
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var<storage, read_write> out: array<u32>;
struct P { blocksX: u32, blocksY: u32, rowWords: u32, chans: u32 };
@group(0) @binding(2) var<uniform> p: P;
// 16 画素（0〜255）を BC4 の 1 ブロック（8 バイト）に。1 バイト目が明るいほう、2 バイト目が暗いほう（明るいほうが
// 大きいと 8 段階）、続いて画素ごとに 3 ビットの番号（0: 明るいほう、1: 暗いほう、2〜7: 明るいほうから順に間の 6 段）
fn bc4(v: ptr<function, array<u32, 16>>) -> vec2u {
  var hi = 0u;
  var lo = 255u;
  for (var i = 0u; i < 16u; i++) { hi = max(hi, (*v)[i]); lo = min(lo, (*v)[i]); }
  var a = hi | (lo << 8u);
  var b = 0u;
  if (hi > lo) {
    let d = f32(hi - lo);
    for (var i = 0u; i < 16u; i++) {
      let t = u32(round(f32(hi - (*v)[i]) * 7.0 / d));
      let idx = select(select(t + 1u, 1u, t == 7u), 0u, t == 0u);
      let bit = 16u + 3u * i;
      if (bit < 32u) {
        a |= idx << bit;
        if (bit > 29u) { b |= idx >> (32u - bit); }
      } else { b |= idx << (bit - 32u); }
    }
  }
  return vec2u(a, b);
}
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) g: vec3u) {
  if (g.x >= p.blocksX || g.y >= p.blocksY) { return; }
  let size = vec2i(textureDimensions(src));
  var r: array<u32, 16>;
  var c: array<u32, 16>;
  for (var i = 0u; i < 16u; i++) {
    let at = min(vec2i(i32(g.x * 4u + (i & 3u)), i32(g.y * 4u + (i >> 2u))), size - 1);
    let s = textureLoad(src, at, 0);
    r[i] = u32(round(s.r * 255.0));
    c[i] = u32(round(s.g * 255.0));
  }
  let o = g.y * p.rowWords + g.x * 2u * p.chans;
  let x = bc4(&r);
  out[o] = x.x; out[o + 1u] = x.y;
  if (p.chans == 2u) { let y = bc4(&c); out[o + 2u] = y.x; out[o + 3u] = y.y; }
}`;
let bcPipe = null, upReady = false;
const upReadyP = Promise.all([upPipesP, BC && device.createComputePipelineAsync({ layout: 'auto',
  compute: { module: device.createShaderModule({ code: BC_WGSL }), entryPoint: 'main' } }).then(p => { bcPipe = p; })])
  .then(() => { upReady = true; });
const align = (n, a) => Math.ceil(n / a) * a;
const opfsCache = BC && params.get('opfs') !== '0' && typeof makeOpfsBcCache === 'function' ? makeOpfsBcCache(true) : null;
const bcBufPool = [], bcUbufPool = [];
function takeBcBuf(size) {
  let idx = -1;
  for (let i = 0; i < bcBufPool.length; i++) if (bcBufPool[i].size >= size && (idx < 0 || bcBufPool[i].size < bcBufPool[idx].size)) idx = i;
  if (idx >= 0) return bcBufPool.splice(idx, 1)[0];
  return device.createBuffer({ size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
}
function releaseBcBuf(b) { if (bcBufPool.length < 6) bcBufPool.push(b); else b.destroy(); }
function takeBcUbuf(size) {
  let idx = bcUbufPool.findIndex(b => b.size >= size);
  if (idx >= 0) return bcUbufPool.splice(idx, 1)[0];
  return device.createBuffer({ size, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
}
function releaseBcUbuf(b) { if (bcUbufPool.length < 6) bcUbufPool.push(b); else b.destroy(); }

function bcLayoutOf(w, h, levels, chans) {
  const blockBytes = 8 * chans, lv = [];
  let size = 0;
  for (let l = 0; l < levels; l++) {
    const bx = Math.ceil(Math.max(1, w >> l) / 4), by = Math.ceil(Math.max(1, h >> l) / 4), row = align(bx * blockBytes, 256);
    lv.push({ bx, by, row, offset: size });
    size += align(row * by, 256);
  }
  return { lv, size };
}

function bcTextureFromBytes(w, h, levels, chans, bytes, acc) {
  const fmt = chans === 1 ? 'bc4-r-unorm' : 'bc5-rg-unorm';
  const { lv } = bcLayoutOf(w, h, levels, chans);
  const tex = device.createTexture({ size: [w, h], format: fmt, mipLevelCount: levels,
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
  tex.bytes = Math.round(w * h * BYTES[fmt] * 4 / 3); tex.acc = acc;
  if (tex.acc) mem[tex.acc] += tex.bytes;
  for (let l = 0; l < levels; l++) {
    const v = lv[l];
    device.queue.writeTexture({ texture: tex, mipLevel: l }, bytes.subarray(v.offset, v.offset + v.row * v.by),
      { bytesPerRow: v.row, rowsPerImage: v.by }, [v.bx * 4, v.by * 4]);
  }
  return tex;
}

function bcTexture(src, chans, readback = null) {
  const w = src.width, h = src.height, levels = src.mipLevelCount, fmt = chans === 1 ? 'bc4-r-unorm' : 'bc5-rg-unorm';
  const { lv, size } = bcLayoutOf(w, h, levels, chans);
  const buf = takeBcBuf(size);
  const ubuf = takeBcUbuf(256 * levels);
  const u = new Uint32Array(64 * levels);
  lv.forEach((v, l) => u.set([v.bx, v.by, v.row / 4, chans], l * 64));
  device.queue.writeBuffer(ubuf, 0, u);
  const tex = device.createTexture({ size: [w, h], format: fmt, mipLevelCount: levels,
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
  tex.bytes = Math.round(w * h * BYTES[fmt] * 4 / 3); tex.acc = src.acc;
  if (tex.acc) mem[tex.acc] += tex.bytes;
  const enc = upEncoder();
  const pass = enc.beginComputePass();
  pass.setPipeline(bcPipe);
  lv.forEach((v, l) => {
    pass.setBindGroup(0, device.createBindGroup({ layout: bcPipe.getBindGroupLayout(0), entries: [
      { binding: 0, resource: src.createView({ baseMipLevel: l, mipLevelCount: 1 }) },
      { binding: 1, resource: { buffer: buf, offset: v.offset, size: v.row * v.by } },
      { binding: 2, resource: { buffer: ubuf, offset: l * 256, size: 16 } }] }));
    pass.dispatchWorkgroups(Math.ceil(v.bx / 8), Math.ceil(v.by / 8));
  });
  pass.end();
  lv.forEach((v, l) => enc.copyBufferToTexture({ buffer: buf, offset: v.offset, bytesPerRow: v.row, rowsPerImage: v.by },
    { texture: tex, mipLevel: l }, [v.bx * 4, v.by * 4]));
  if (readback) {
    const rb = device.createBuffer({ size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    enc.copyBufferToBuffer(buf, 0, rb, 0, size);
    readback.buf = rb; readback.size = size; readback.w = w; readback.h = h; readback.levels = levels;
  }
  afterUpload(() => { releaseBcBuf(buf); releaseBcUbuf(ubuf); });
  dropTexture(src);
  upDone();
  return tex;
}
// Y と UV を圧縮したものに取りかえる（できないときはそのまま）。opfsKey があれば圧縮結果を OPFS へ保存する
function bcYuv(t, opfsKey = null) {
  if (!BC || t.y.width % 4 || t.y.height % 4 || t.uv.width % 4 || t.uv.height % 4) return t;
  const rbY = opfsKey && opfsCache ? {} : null;
  const rbUV = opfsKey && opfsCache ? {} : null;
  const out = { y: bcTexture(t.y, 1, rbY), uv: bcTexture(t.uv, 2, rbUV) };
  if (rbY && rbY.buf && rbUV && rbUV.buf) {
    afterUpload(() => {
      Promise.all([rbY.buf.mapAsync(GPUMapMode.READ), rbUV.buf.mapAsync(GPUMapMode.READ)]).then(() => {
        const yBytes = new Uint8Array(rbY.buf.getMappedRange(0, rbY.size)).slice();
        const uvBytes = new Uint8Array(rbUV.buf.getMappedRange(0, rbUV.size)).slice();
        rbY.buf.unmap(); rbY.buf.destroy();
        rbUV.buf.unmap(); rbUV.buf.destroy();
        opfsCache.put(opfsKey, rbY.w, rbY.h, rbY.levels, rbUV.w, rbUV.h, yBytes, uvBytes);
      }, () => { rbY.buf.destroy(); rbUV.buf.destroy(); });
    });
  }
  return out;
}
// 写真（ImageBitmap か decodeImage の RGBA）を GPU の中で明るさ（Y、r8）と縦横半分の色（UV、rg8）のテクスチャに（今の
// ビューアの gpuPlanes と同じ。UV は RGB の 2 x 2 画素の真ん中を線形補間で引いて平均する）。decodeImage が Y と UV で
// 出したものは planeTextures へ
function yuvTextures(src, acc) {
  if (src.y) return planeTextures(src, acc);
  const [w, h] = imageSize(src);
  const rgb = device.createTexture({ size: [w, h], format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT });
  putImage(src, rgb);
  const y = photoTexture(w, h, 'r8unorm', acc), uv = photoTexture((w + 1) >> 1, (h + 1) >> 1, 'rg8unorm', acc);
  const enc = upEncoder();
  blit(enc, pipeFor('r8unorm', 'fsY'), rgb.createView(), y.tex.createView({ baseMipLevel: 0, mipLevelCount: 1 }));
  blit(enc, pipeFor('rg8unorm', 'fsUV'), rgb.createView(), uv.tex.createView({ baseMipLevel: 0, mipLevelCount: 1 }));
  makeMips(enc, y.tex, y.levels);
  makeMips(enc, uv.tex, uv.levels);
  afterUpload(() => rgb.destroy());
  upDone();
  return bcYuv({ y: y.tex, uv: uv.tex });
}
// 展開したコマ（VideoFrame）から、RGB の画像を作らずに直接 Y と UV のテクスチャに。コマは命令を送ったらすぐ閉じる
// （専用回路のコマを抱えていると、次の展開が詰まる）
function frameTextures(frame, acc, opfsKey = null) {
  try {
    const w = frame.visibleRect.width, h = frame.visibleRect.height;
    const ext = device.importExternalTexture({ source: frame });
    const y = photoTexture(w, h, 'r8unorm', acc), uv = photoTexture((w + 1) >> 1, (h + 1) >> 1, 'rg8unorm', acc);
    const enc = upEncoder();
    for (const [t, entry] of [[y, 'fsY'], [uv, 'fsUV']]) blit(enc, extPipes.get(entry), ext, t.tex.createView({ baseMipLevel: 0, mipLevelCount: 1 }));
    makeMips(enc, y.tex, y.levels);
    makeMips(enc, uv.tex, uv.levels);
    const out = { ...bcYuv({ y: y.tex, uv: uv.tex }, opfsKey), ready: true };
    upDone();
    return out;
  } finally { afterUpload(() => frame.close()); }
}
// 展開したもの（frameTextures の結果、ImageBitmap、CPU の Y と UV）を手放す
function dropFrames(frames) {
  for (const f of frames || []) {
    if (!f) continue;
    if (f.ready) { dropTexture(f.y); dropTexture(f.uv); }
    else if (f.bitmap) f.bitmap.close();
  }
}
// CPU にある Y と UV（hevc.js が読み戻したもの（季節の色のとき）と、decodeImage が開いた JPEG）から
function planeTextures(p, acc) {
  const cw = (p.w + 1) >> 1, ch = (p.h + 1) >> 1;
  const y = photoTexture(p.w, p.h, 'r8unorm', acc), uv = photoTexture(cw, ch, 'rg8unorm', acc);
  putPixels([{ tex: y.tex, data: p.y, w: p.w, h: p.h, bpp: 1 }, { tex: uv.tex, data: p.uv, w: cw, h: ch, bpp: 2 }]);
  const enc = upEncoder();
  makeMips(enc, y.tex, y.levels);
  makeMips(enc, uv.tex, uv.levels);
  upDone();
  return bcYuv({ y: y.tex, uv: uv.tex });
}
const tex1 = (fmt, data) => {
  const t = device.createTexture({ size: [1, 1], format: fmt, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
  device.queue.writeTexture({ texture: t }, new Uint8Array(data), { bytesPerRow: 4 }, [1, 1]);
  return t;
};
const noRoad = tex1('rgba8unorm', [0, 0, 0, 0]);    // 道路の画像がないとき
const noArea = tex1('rgba8unorm', [0, 0, 0, 255]);  // 範囲の画像がないとき（アルファは 255 から競技場を引いたもの）
const noDir = tex1('rgba8unorm', [128, 128, 128, 255]);  // 道路の向きの画像がないとき（向きなし）
const noLight = tex1('r8unorm', [0, 0, 0, 0]);       // 夜の明るさがないとき（昼、北極と南極のふた）
const white = tex1('rgba8unorm', [255, 255, 255, 255]), whiteR = tex1(NIGHT ? 'rg8unorm' : 'r8unorm', [255, 255, 0, 0]);   // 夜は緑も白（ガラスなし）
return {
  mem, flushUploads, dropTexture, decodeImage, pipeFor, blit, makeMips, bitmapTexture, upReadyP, opfsCache,
  bcTextureFromBytes, bcYuv, yuvTextures, frameTextures, dropFrames, planeTextures, tex1,
  noRoad, noArea, noDir, noLight, white, whiteR,
  get upReady() { return upReady; }, get upSubmits() { return upSubmits; },
};
}
