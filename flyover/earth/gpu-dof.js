// WebGPU 版のビューア（gpu.html・takaoka.html）の被写界深度（ピントの合っていない所をぼかす）。どれも元の大きさの画像で描く
// （縦横半分で描いて引き伸ばすと、ぼけの境目やぼけの強さの変わり目が 2 画素ずつの四角になり、あとからモザイクを
// 掛けたように見えた）。
// 1: 色（線形の値）と、ぼけの大きさ（錯乱円の半径 [画素]。手前は負、奥は正）を入れる。ぼけの大きさは、ピントの距離 F と、
//    その画素までの距離 D から、薄いレンズの近似で  強さ x (1 - F / D)（奥の空は強さそのもの）。
// 2: 黄金角でらせん状に並べた点（TAPS 点から、ぼけが大きいときは点の間が 1.5 画素ほどになるまで増やす。らせんは画素ごとに
//    少し回して、決まった網目の模様が出ないようにする）で円の形に集めてぼかす。奥の層と手前の層の 2 枚に分けて描く。
//    奥の層（ピントより奥と、ピントの合った所）: 集める点のぼけがこの画素まで届く分だけ足す。ぼけが 0.5 画素より小さい所は
//    元の色のまま（元の画面とぼかした画像を混ぜて切り替えると、ぼけの始まる所に線が見えた）。ピントの合った物のふちは
//    にじまない。この画素より奥の点は、この画素のぼけの 2 倍までに抑える（ピントの合った手前の物の上に、ぼけた奥の物が
//    かぶらないよう）。この画素がピントより手前の物なら、まわりの奥の点をそのまま集める（手前の物に隠れた奥の景色の代わり）。
//    手前の層（ピントより手前でぼけた点）: 色と、その円がこの画素をおおう割合。カメラと同じに、手前の物のぼけは半分すけて、
//    ふちが奥のピントの合った物の上へやわらかくはみ出し、ふちの内側には奥の景色がすける。
// 3: 奥の層の上に、手前の層をおおう割合で重ねる。
// ピントの距離は、?focus= [m] で決めなければ、画面の真ん中のまわり 9 点の距離（シェーダーの中で読む）に合わせる（オートフォーカス。
// 真ん中が空なら、真ん中から下へたどって初めに当たった物に）。
// らせん状に集める組み立ては、Dennis Gustafsson「Bokeh depth of field in a single pass」（2018）の考え方による（コードは使っていない）
'use strict';
function makeDof(device, format, hdr = false) {
  const LOW = 'rgba16float', TAPS = 48;
  const code = /* wgsl */`
// k: x 強さ（最大のぼけの半径 [画素]）、y ピントの距離 [m]（0 ならオートフォーカス）、z 近い面の距離 near、
//    w 1 画素の大きさ（uv）の x。e: x 同じく y
struct P { k: vec4f, e: vec4f };
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var<uniform> p: P;
@group(0) @binding(3) var blurT: texture_2d<f32>;
@group(0) @binding(4) var depth: DEPTH_T;
@group(0) @binding(5) var nearT: texture_2d<f32>;
@group(0) @binding(6) var splatT: texture_2d<f32>;
struct V { @builtin(position) pos: vec4f, @location(0) uv: vec2f };
@vertex fn vs(@builtin(vertex_index) i: u32) -> V {
  let q = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  var o: V;
  o.pos = vec4f(q * 2.0 - 1.0, 0.0, 1.0);
  o.uv = vec2f(q.x, 1.0 - q.y);
  return o;
}
// 奥行き（reversed-Z の無限遠の透視投影: 手前 1、無限遠 0）から距離 [m]（1000 km まで）。空（0）は 1 万 km。
// 木（スプラット）は奥行きを書かないので、木の奥行き（濃さで重みをつけた平均）を別に読み、木が 3 割以上おおっていて
// 手前にあればそれを使う（使わないと、木や建物のふちのスプラットが、後ろの遠い山の距離でぼけた）
fn dist(px: vec2i) -> f32 {
  let full = vec2i(textureDimensions(depth));
  let q = clamp(px, vec2i(0), full - 1);
  var z = textureLoad(depth, q, 0);
  let sd = textureLoad(splatT, q, 0).rg;
  if (sd.y > 0.3) { z = max(z, exp2(-sd.x / sd.y)); }
  if (z <= 0.0) { return 1e7; }                            // 空
  return min(p.k.z / z, 1e6);
}
// ピントの距離: 決めてあればそれ、なければ画面の真ん中のまわり 9 点の距離の、近いほうから 3 つ目（空や細い物に引っぱられにくい）
fn focus() -> f32 {
  if (p.k.y > 0.0) { return p.k.y; }
  let full = vec2f(textureDimensions(depth));
  var d: array<f32, 9>;
  for (var k = 0; k < 9; k++) {
    let o = vec2f(f32(k % 3) - 1.0, f32(k / 3) - 1.0) * 0.04;
    d[k] = dist(vec2i((vec2f(0.5) + o) * full));
  }
  for (var a = 0; a < 3; a++) {
    for (var b = a + 1; b < 9; b++) { if (d[b] < d[a]) { let t = d[a]; d[a] = d[b]; d[b] = t; } }
  }
  if (d[2] < 5e6) { return d[2]; }
  // 真ん中が空（水平に近く見たとき）: 真ん中から下へたどって、初めに当たった物に合わせる
  for (var k = 1; k <= 12; k++) {
    let D = dist(vec2i(vec2f(0.5, 0.5 + f32(k) * 0.04) * full));
    if (D < 5e6) { return D; }
  }
  return 1e6;
}
fn coc(D: f32, F: f32) -> f32 { return clamp(p.k.x * (1.0 - F / D), -p.k.x, p.k.x); }
fn lin(c: vec3f) -> vec3f { return ${hdr ? 'min(max(c, vec3f(0.0)), vec3f(64.0))' : 'pow(max(c, vec3f(0.0)), vec3f(2.2))'}; }
// 1: 色とぼけの大きさ
@fragment fn fsPre(i: V) -> @location(0) vec4f {
  let px = vec2i(i.pos.xy);
  return vec4f(lin(textureLoad(src, px, 0).rgb), coc(dist(px), focus()));
}
// 2: 円の形に集めてぼかす
struct Two { @location(0) far: vec4f, @location(1) near: vec4f };
@fragment fn fsBlur(i: V) -> Two {
  let texel = vec2f(p.k.w, p.e.x);
  let center = textureLoad(blurT, vec2i(i.pos.xy), 0);
  let cr = abs(center.a);
  let cNear = center.a < -0.5;
  var sum = vec3f(0.0);
  var wsum = 0.0;
  var fsum = vec3f(0.0);
  var fw = 0.0;
  var fr = 0.0;
  if (cNear) { fsum = center.rgb; fw = 1.0; fr = cr; } else { sum = center.rgb; wsum = 1.0; }
  let ga = 2.39996323;
  // らせんを画素ごとに回す角度（Jimenez のインターリーブド・グラディエント・ノイズ）
  let spin = 6.2831853 * fract(52.9829189 * fract(dot(i.pos.xy, vec2f(0.06711056, 0.00583715))));
  // 点の数: 点の間が 1.5 画素ほどになるよう、ぼけの円の大きさに合わせる（強くぼかすと、少ない点では網目の模様が出た）
  let n = clamp(i32(ceil(1.4 * p.k.x * p.k.x)), ${TAPS}, 256);
  for (var k = 1; k <= n; k++) {
    let rr = p.k.x * sqrt((f32(k) - 0.5) / f32(n));        // この点までの距離 [画素]
    let a = f32(k) * ga + spin;
    let s = textureSampleLevel(blurT, samp, i.uv + vec2f(cos(a), sin(a)) * rr * texel, 0.0);
    let sr = abs(s.a);
    if (s.a < -0.5) {
      // 手前の層: この点のぼけがここまで届く分
      let w = clamp(sr - rr + 0.5, 0.0, 1.0);
      fsum += s.rgb * w;
      fw += w;
      fr = max(fr, sr * step(rr, sr + 0.5));
    } else {
      // 奥の層: この画素が手前の物なら、まわりの奥の点をそのまま（隠れた奥の景色の代わり。この画素のぼけの円の中だけ）
      var w = 0.0;
      if (cNear) { w = step(rr, cr); } else {
        var r2 = sr;
        if (s.a > center.a) { r2 = min(r2, cr * 2.0); }    // この画素より奥の点
        w = clamp(r2 - rr + 0.5, 0.0, 1.0);
      }
      sum += s.rgb * w;
      wsum += w;
    }
  }
  // 手前の層がこの画素をおおう割合: 届いた点の数を、手前のぼけの円の中に入る点の数で割る（点は面積で一様に並べてある）
  let q = min(fr / p.k.x, 1.0);
  let cover = clamp(fw / max(f32(n) * q * q + 1.0, 1.0), 0.0, 1.0);
  let fc = select(vec3f(0.0), fsum / max(fw, 1e-4), fw > 0.0);
  var o: Two;
  o.far = vec4f(select(fc, sum / max(wsum, 1e-4), wsum > 0.0), center.a);
  o.near = vec4f(fc, cover);
  return o;
}
// 3: 奥の層の上に、手前の層を重ねる
@fragment fn fsComp(i: V) -> @location(0) vec4f {
  let px = vec2i(i.pos.xy);
  let b = textureLoad(blurT, px, 0);
  let nr = textureLoad(nearT, px, 0);
  let o = mix(b.rgb, nr.rgb, nr.a);
  return vec4f(${hdr ? 'o' : 'pow(max(o, vec3f(0.0)), vec3f(1.0 / 2.2))'}, 1.0);
}`;
  const variant = ms => device.createShaderModule({ code: code.replace('DEPTH_T', ms ? 'texture_depth_multisampled_2d' : 'texture_depth_2d') });
  const layouts = {}, pipes = {};
  const samp = device.createSampler({ magFilter: 'linear', minFilter: 'linear', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' });
  const forMs = ms => {
    const k = ms ? 'ms' : 'one';
    if (pipes[k]) return pipes[k];
    const module = variant(ms);
    const layout = layouts[k] = device.createBindGroupLayout({ entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: {} },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: {} },
      { binding: 4, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth', multisampled: ms } },
      { binding: 5, visibility: GPUShaderStage.FRAGMENT, texture: {} },
      { binding: 6, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float' } }] });
    const pl = device.createPipelineLayout({ bindGroupLayouts: [layout] });
    const pipe = (entry, fmt, two) => device.createRenderPipeline({ layout: pl, vertex: { module, entryPoint: 'vs' },
      fragment: { module, entryPoint: entry, targets: two ? [{ format: fmt }, { format: fmt }] : [{ format: fmt }] }, primitive: { topology: 'triangle-list' } });
    return (pipes[k] = { layout, pre: pipe('fsPre', LOW), blur: pipe('fsBlur', LOW, true), comp: pipe('fsComp', format) });
  };
  const dummy = device.createTexture({ size: [1, 1], format: LOW, usage: GPUTextureUsage.TEXTURE_BINDING });
  const dummyView = dummy.createView();
  // 大きさごとの画像 3 枚（色とぼけの大きさ、奥の層、手前の層）と、混ぜたあとの画面（にじみなどを続けて掛けるとき用）
  const chains = [];
  const chainFor = (w, h) => {
    const hit = chains.find(c => c.w === w && c.h === h);
    if (hit) return hit;
    if (chains.length >= 2) chains.shift().destroy();
    const lw = w, lh = h;
    const mk = (fmt, cw, ch) => device.createTexture({ size: [cw, ch], format: fmt, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
    const a = mk(LOW, lw, lh), b = mk(LOW, lw, lh), nr = mk(LOW, lw, lh), out = mk(format, w, h);
    const c = { w, h, lw, lh, a, b, nr, out, aView: a.createView(), bView: b.createView(), nView: nr.createView(), outView: out.createView(),
      ubuf: device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
      bgCache: { ms: new WeakMap(), one: new WeakMap() } };
    c.destroy = () => { c.a.destroy(); c.b.destroy(); c.nr.destroy(); c.out.destroy(); c.ubuf.destroy(); };
    chains.push(c);
    return c;
  };
  // src（画面の形式）と depth（奥行き。ms なら MSAA）から、ぼかした画面を dst に描く（dst を渡さなければ自分のテクスチャに
  // 描いてそれを返す）。u: { strength: 最大のぼけの半径（画面の高さに対する割合）、focus: ピントの距離 [m]（0 でオートフォーカス）、near、
  // splat: 木の奥行き（rg16float。描くときの木をためるもの oit.sdepthView） }
  function apply(enc, src, depthTex, ms, w, h, u, dst, own) {
    const P = forMs(ms), c = own || chainFor(w, h);
    device.queue.writeBuffer(c.ubuf, 0, new Float32Array([u.strength * c.lh, u.focus || 0, u.near, 1 / c.lw, 1 / c.lh, 0, 0, 0]));
    const mCache = c.bgCache[ms ? 'ms' : 'one'];
    let dMap = mCache.get(src);
    if (!dMap) { dMap = new WeakMap(); mCache.set(src, dMap); }
    let bgs = dMap.get(depthTex);
    if (!bgs || bgs.splat !== u.splat) {
      const sv = src.createView(), dv = depthTex.createView({ aspect: 'depth-only' });
      bgs = [[dummyView, dummyView], [c.aView, dummyView], [c.bView, c.nView]].map(([hv, nv]) => device.createBindGroup({ layout: P.layout, entries: [
        { binding: 0, resource: sv }, { binding: 1, resource: samp }, { binding: 2, resource: { buffer: c.ubuf } },
        { binding: 3, resource: hv }, { binding: 4, resource: dv }, { binding: 5, resource: nv }, { binding: 6, resource: u.splat }] }));
      bgs.splat = u.splat;
      dMap.set(depthTex, bgs);
    }
    const run = (pipe, target, bind, target2) => {
      const att = v => ({ view: v, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] });
      const r = enc.beginRenderPass({ colorAttachments: target2 ? [att(target), att(target2)] : [att(target)] });
      r.setPipeline(pipe); r.setBindGroup(0, bind); r.draw(3); r.end();
    };
    run(P.pre, c.aView, bgs[0]);
    run(P.blur, c.bView, bgs[1], c.nView);   // 奥の層と手前の層
    run(P.comp, dst || c.outView, bgs[2]);
    return dst ? true : c.out;
  }
  // スクリーンショット用: 別の大きさのテクスチャを作って使い、使い終えたら捨てる
  function applyOnce(enc, src, depthTex, ms, w, h, u, dst) {
    const c = chainFor(w, h);
    chains.splice(chains.indexOf(c), 1);
    const r = apply(enc, src, depthTex, ms, w, h, u, dst, c);
    return { out: r === true ? null : r, chain: c };
  }
  return { apply, applyOnce };
}
