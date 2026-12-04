// タイルをブラウザで読むとき（?raw=1）の展開の一部を WebAssembly（native.wasm。元は flyover/_native_wasm.c）でする。
// c3m.js の huffDecode・decodeClers・processClers と、r3d.js の kBody・kFill・kReplay・positionProg・uvIndices・uvProg。
// R3D では decodeClers と processClers を WebAssembly の中で続けてする（clersFused。間の配列を JavaScript に戻さない）。
// 結果は JavaScript 版と同じ（手元の C3M 589 枚・R3D 1,908 枚でビット単位で一致）。読み込む前と、読めないときは
// JavaScript 版を使う
'use strict';

// processClers などが返すエラーの番号と、JavaScript 版と同じ文言
const EB_ERRORS = {
  [-1]: 'bufMetaCtr <= 0',
  [-2]: 'writeBufOff <= 0',
  [-3]: 'closeStar が終わらない',
  [-4]: 'readBoundary が終わらない',
  [-5]: 'S の境界が終わらない',
  [-6]: 'unknown CLERS symbol',
  [-7]: 'res1v_min1ag not -1',
  [-10]: 'no decoding of data2',
};

function makeNativeWasm(instance) {
  const ex = instance.exports;
  const mem = ex.memory;

  function alloc(bytes) {
    const p = ex.wasm_alloc(bytes);
    if (!p) throw new Error('WASM memory growth failed');
    return p;
  }

  // ハフマン表を 1 本の配列にして、WebAssembly のメモリの消さない領域に 1 回だけ置く（タイルごとに写さない）。表は
  // 種類ごとに 1 つで、c3m.js の tables と同じく解放しない
  function ensurePinnedTable(t) {
    if (t._wasmPin) return t._wasmPin;
    let total = 0;
    const offs = new Int32Array(t.vals.length);
    for (let i = 0; i < t.vals.length; i++) {
      offs[i] = total;
      total += t.vals[i].length;
    }
    const flatVals = new Int32Array(total);
    const flatLens = new Int32Array(total);
    for (let i = 0; i < t.vals.length; i++) {
      flatVals.set(t.vals[i], offs[i]);
      const srcL = i === 0 ? t.lens0 : t.lens[i];
      for (let j = 0; j < srcL.length; j++) flatLens[offs[i] + j] = srcL[j] & 0xFF;
    }
    const pVals = ex.wasm_alloc_perm(flatVals.byteLength);
    const pLens = ex.wasm_alloc_perm(flatLens.byteLength);
    const pOffs = ex.wasm_alloc_perm(offs.byteLength);
    if (!pVals || !pLens || !pOffs) throw new Error('WASM perm alloc failed');
    new Int32Array(mem.buffer, pVals, flatVals.length).set(flatVals);
    new Int32Array(mem.buffer, pLens, flatLens.length).set(flatLens);
    new Int32Array(mem.buffer, pOffs, offs.length).set(offs);
    t._wasmPin = { pVals, pLens, pOffs };
    return t._wasmPin;
  }

  function huffDecode(t, data, len1, len2) {
    const out = new Uint8Array(len1 + 3);
    if (len1 < 2) return out;
    const n = len1 >> 1;
    const { pVals, pLens, pOffs } = ensurePinnedTable(t);

    const nWords = ((len2 + 16) >> 2);
    // ビッグエンディアンの 32 ビットの語にし、後ろに 0 を 16 バイト足す
    ex.wasm_reset();
    const pWords = alloc(nWords * 4);
    const pOut = alloc(n * 2);

    const u32 = new Uint32Array(mem.buffer, pWords, nWords);
    const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const fullWords = len2 >> 2;
    for (let i = 0; i < fullWords; i++) u32[i] = dv.getUint32(i * 4, false);
    const rem = len2 & 3;
    if (rem) {
      let w = 0;
      for (let k = 0; k < rem; k++) w |= data[fullWords * 4 + k] << (24 - 8 * k);
      u32[fullWords] = w >>> 0;
      for (let i = fullWords + 1; i < nWords; i++) u32[i] = 0;
    } else {
      for (let i = fullWords; i < nWords; i++) u32[i] = 0;
    }

    ex.huffman_decode_wasm(pWords, len2, n, pVals, pLens, pOffs, pOut);
    new Uint8Array(out.buffer, 0, n * 2).set(new Uint8Array(mem.buffer, pOut, n * 2));
    return out;
  }

  function kBody(by, nbits, p, syms, lns, codes, count, strict) {
    const out = new Float64Array(count);
    if (count === 0) return [out, 0];
    if (lns.length === 1 && lns[0] === 0) { out.fill(syms[0]); return [out, 0]; }
    let mx = 0;
    for (let i = 0; i < lns.length; i++) if (lns[i] > mx) mx = lns[i];
    if (mx > 22) return [out, 1];
    if (p >= nbits) return [out, 2];

    const tsize = 1 << mx;
    ex.wasm_reset();
    const pBy = alloc(by.length);
    const pSyms = alloc(syms.length * 8);
    const pLns = alloc(lns.length * 4);
    const pCodes = alloc(codes.length * 8);
    const pSymTab = alloc(tsize * 8);
    const pLenTab = alloc(tsize);
    const pOut = alloc(count * 8);

    new Uint8Array(mem.buffer, pBy, by.length).set(by);
    new Float64Array(mem.buffer, pSyms, syms.length).set(syms);
    new Int32Array(mem.buffer, pLns, lns.length).set(lns);
    new Float64Array(mem.buffer, pCodes, codes.length).set(codes);

    const st = ex.r3d_k_body_wasm(
      pBy, by.length, nbits, p, pSyms, pLns, pCodes, syms.length,
      count, strict ? 1 : 0, pSymTab, pLenTab, mx, pOut
    );
    out.set(new Float64Array(mem.buffer, pOut, count));
    return [out, st];
  }

  function kFill(bits, vals, n, table) {
    const m = vals.length;
    let size = 1;
    for (let k = 0; k < m; k++) if (vals[k] + 1 > size) size = vals[k] + 1;
    ex.wasm_reset();
    const pBits = alloc(bits.length);
    const pVals = alloc(m * 8);
    const pTab = alloc(size * 8);
    const pOut = alloc(n * 8);
    const pBad = alloc(4);

    new Uint8Array(mem.buffer, pBits, bits.length).set(bits);
    new Float64Array(mem.buffer, pVals, m).set(vals);

    const ok = ex.r3d_k_fill_wasm(pBits, pVals, m, n, table ? 1 : 0, pTab, size, pOut, pBad);
    const out = new Float64Array(n);
    out.set(new Float64Array(mem.buffer, pOut, n));
    const bad = new Int32Array(mem.buffer, pBad, 1)[0];
    return [out, !!ok, bad];
  }

  function kReplay(prog, D, n) {
    const m = (prog.length / 5) | 0;
    ex.wasm_reset();
    const pProg = alloc(prog.length * 4);
    const pD = alloc(D.length * 8);
    const pOut = alloc(n * 8);

    new Int32Array(mem.buffer, pProg, prog.length).set(prog);
    new Float64Array(mem.buffer, pD, D.length).set(D);

    ex.r3d_k_replay_wasm(pProg, m, pD, n, pOut);
    const out = new Float64Array(n);
    out.set(new Float64Array(mem.buffer, pOut, n));
    return out;
  }

  function decodeClers(b2, res9, b5unkn32, opp) {
    ex.wasm_reset();
    const pB2 = alloc(b2.length);
    const pOpp = alloc(opp.byteLength);
    const pMeta = alloc(res9 * 4);
    const pClers = alloc(res9 * 3);
    const pPair = alloc(8);

    new Uint8Array(mem.buffer, pB2, b2.length).set(b2);
    new Int32Array(mem.buffer, pOpp, opp.length).set(opp);

    const err = ex.edgebreaker_decode_clers_wasm(pB2, b2.length, res9, b5unkn32, pOpp, opp.length, pMeta, pClers, pPair);
    if (err) throw new Error('no decoding of data2');
    const pair = new Int32Array(mem.buffer, pPair, 2);
    const meta = new Int32Array(res9);
    const clers = new Uint8Array(res9 * 3);
    meta.set(new Int32Array(mem.buffer, pMeta, res9));
    clers.set(new Uint8Array(mem.buffer, pClers, res9 * 3));
    return { metaCtr: pair[0], meta, wbo: pair[1], clers };
  }

  function processClers(meta, metaCtr, clers, wbo, b5unkn32, res1, a, b) {
    ex.wasm_reset();
    const pMeta = alloc(meta.byteLength);
    const pClers = alloc(clers.length);
    const pA = alloc(a.byteLength);
    const pB = alloc(b.byteLength);
    const pTmp = alloc(Math.max(1, 3 * wbo) * 4);

    new Int32Array(mem.buffer, pMeta, meta.length).set(meta);
    new Uint8Array(mem.buffer, pClers, clers.length).set(clers);
    new Int32Array(mem.buffer, pA, a.length).set(a);
    new Int32Array(mem.buffer, pB, b.length).set(b);

    const err = ex.edgebreaker_process_clers_wasm(
      pMeta, meta.length, metaCtr, pClers, clers.length, wbo, b5unkn32, res1, pA, pB, a.length, pTmp
    );
    if (err) throw new Error(EB_ERRORS[err] || ('processClers error ' + err));
    a.set(new Int32Array(mem.buffer, pA, a.length));
    b.set(new Int32Array(mem.buffer, pB, b.length));
  }

  // R3D 用: decodeClers と processClers を WebAssembly の中で続けてする（meta と clers を JavaScript に写さない）
  function clersFused(b2, F, nb, V, a) {
    const n3 = 3 * F;
    ex.wasm_reset();
    const pB2 = alloc(b2.length);
    const pA = alloc(n3 * 4);
    const pB = alloc(n3 * 4);
    const pMeta = alloc(F * 4);
    const pClers = alloc(n3);
    const pTmp = alloc(n3 * 4);

    new Uint8Array(mem.buffer, pB2, b2.length).set(b2);
    new Int32Array(mem.buffer, pA, n3).set(a);

    const err = ex.edgebreaker_clers_fused_wasm(pB2, b2.length, F, nb, V, pA, pB, pMeta, pClers, pTmp);
    if (err) throw new Error(EB_ERRORS[err] || ('clersFused error ' + err));
    a.set(new Int32Array(mem.buffer, pA, n3));
    const cor = new Int32Array(n3);
    cor.set(new Int32Array(mem.buffer, pB, n3));
    return cor;
  }

  function positionProg(cor, a, F, V) {
    ex.wasm_reset();
    const pCor = alloc(cor.byteLength);
    const pA = alloc(a.byteLength);
    const pSeen = alloc(V);
    const pDone = alloc(F);
    const pQueue = alloc(F * 4);
    const pProg = alloc(V * 5 * 4);

    new Int32Array(mem.buffer, pCor, cor.length).set(cor);
    new Int32Array(mem.buffer, pA, a.length).set(a);

    const m = ex.r3d_position_prog_wasm(pCor, pA, F, V, pSeen, pDone, pQueue, pProg);
    const prog = new Int32Array(m * 5);
    prog.set(new Int32Array(mem.buffer, pProg, m * 5));
    return prog;
  }

  function uvIndices(cor, a, nib, F, V) {
    ex.wasm_reset();
    const pCor = alloc(cor.byteLength);
    const pA = alloc(a.byteLength);
    const pNib = alloc(nib.length);
    const pDone = alloc(F);
    const pTriChart = alloc(F * 4);
    const pRes = alloc(3 * F * 4);
    const pUvof = alloc(V * 4);
    const pStamp = alloc(V * 4);
    const pKidII = alloc(3 * F * 4);
    const pKidAV = alloc(3 * F * 4);
    const pKidN = alloc(F * 4);
    const pKidI = alloc(F * 4);

    new Int32Array(mem.buffer, pCor, cor.length).set(cor);
    new Int32Array(mem.buffer, pA, a.length).set(a);
    new Uint8Array(mem.buffer, pNib, nib.length).set(nib);

    const U = ex.r3d_uv_indices_wasm(
      pCor, pA, pNib, F, V, pDone, pTriChart, pRes, pUvof, pStamp, pKidII, pKidAV, pKidN, pKidI
    );
    const res = new Int32Array(3 * F);
    const triChart = new Int32Array(F);
    res.set(new Int32Array(mem.buffer, pRes, 3 * F));
    triChart.set(new Int32Array(mem.buffer, pTriChart, F));
    return { res, U, triChart };
  }

  function uvProg(res, a, F, U) {
    ex.wasm_reset();
    const pRes = alloc(res.byteLength);
    const pA = alloc(a.byteLength);
    const pKnown = alloc(U);
    const pDone = alloc(F);
    const pQueue = alloc(F * 4);
    const pProg = alloc((3 * F + U) * 5 * 4);

    new Int32Array(mem.buffer, pRes, res.length).set(res);
    new Int32Array(mem.buffer, pA, a.length).set(a);

    const m = ex.r3d_uv_prog_wasm(pRes, pA, F, U, pKnown, pDone, pQueue, pProg);
    const prog = new Int32Array(m * 5);
    prog.set(new Int32Array(mem.buffer, pProg, m * 5));
    return prog;
  }

  function traverse(a, res4, res6, d8, d1, vtd, uvd, res1, res9, res3Total) {
    ex.wasm_reset();
    const pA = alloc(a.byteLength);
    const pR4 = alloc(res4.byteLength);
    const pR6 = alloc(res6.byteLength);
    const pD8 = alloc(d8.length);
    const pD1 = alloc(Math.max(1, d1.length));
    const pVtd = alloc(vtd.byteLength);
    const pUvd = alloc(uvd.byteLength);
    const pVtx = alloc(res1 * 3 * 4);
    const pUv = alloc(res3Total * 2 * 4);
    const pR5 = alloc(res9 * 3 * 4);
    const pGrp = alloc(res9 * 4);
    const pSeen = alloc(res1);
    const pUvof = alloc(res1 * 4);
    const pDone = alloc(res9);
    const pStack = alloc(res9 * 3 * 4);
    const pLater = alloc(res9 * 3 * 4);

    new Int32Array(mem.buffer, pA, a.length).set(a);
    new Int32Array(mem.buffer, pR4, res4.length).set(res4);
    new Int32Array(mem.buffer, pR6, res6.length).set(res6);
    new Uint8Array(mem.buffer, pD8, d8.length).set(d8);
    if (d1.length) new Uint8Array(mem.buffer, pD1, d1.length).set(d1);
    new Int32Array(mem.buffer, pVtd, vtd.length).set(vtd);
    new Int32Array(mem.buffer, pUvd, uvd.length).set(uvd);

    const nUv = ex.c3m_traverse_wasm(
      pA, pR4, res4.length, pR6, pD8, pD1, pVtd, pUvd,
      res1, res9, res3Total, pVtx, pUv, pR5, pGrp, pSeen, pUvof, pDone, pStack, pLater
    );
    const vtx = new Int32Array(res1 * 3);
    const uv = new Int32Array(res3Total * 2);
    const res5 = new Int32Array(res9 * 3);
    const group = new Int32Array(res9);
    vtx.set(new Int32Array(mem.buffer, pVtx, vtx.length));
    uv.set(new Int32Array(mem.buffer, pUv, uv.length));
    res5.set(new Int32Array(mem.buffer, pR5, res5.length));
    group.set(new Int32Array(mem.buffer, pGrp, group.length));
    return { vtx, uv, res5, group, nUv };
  }

  function assemble(r) {
    const nUv = r.uvCount, nF = r.facesCount, nVerts = r.vertices.length / 3;
    ex.wasm_reset();
    const pInV = alloc(r.vertices.byteLength);
    const pInUV = alloc(r.uv.byteLength);
    const pFaces = alloc(r.faces.byteLength);
    const pR5 = alloc(r.res5.byteLength);
    const pR8 = alloc(r.res8.length);
    const pFst = alloc(nUv * 4);
    const pSnd = alloc(nUv * 4);
    const pOutV = alloc(nUv * 3 * 4);
    const pOutUV = alloc(nUv * 2 * 4);
    const pOutIdx = alloc(3 * nF * 4);

    new Float32Array(mem.buffer, pInV, r.vertices.length).set(r.vertices);
    new Float32Array(mem.buffer, pInUV, r.uv.length).set(r.uv);
    new Int32Array(mem.buffer, pFaces, r.faces.length).set(r.faces);
    new Int32Array(mem.buffer, pR5, r.res5.length).set(r.res5);
    new Uint8Array(mem.buffer, pR8, r.res8.length).set(r.res8);

    ex.c3m_assemble_wasm(pInV, nVerts, pInUV, pFaces, pR5, pR8, r.res8.length, nUv, nF, pFst, pSnd, pOutV, pOutUV, pOutIdx);

    const V = new Float32Array(nUv * 3), UV = new Float32Array(nUv * 2), idx = new Int32Array(3 * nF);
    V.set(new Float32Array(mem.buffer, pOutV, V.length));
    UV.set(new Float32Array(mem.buffer, pOutUV, UV.length));
    idx.set(new Int32Array(mem.buffer, pOutIdx, idx.length));
    const groups = new Map();
    for (let t = 0; t < nF; t++) {
      const m = r.groups[t];
      let g = groups.get(m);
      if (!g) { g = []; groups.set(m, g); }
      g.push(idx[3 * t], idx[3 * t + 1], idx[3 * t + 2]);
    }
    for (const [m, g] of groups) groups.set(m, Int32Array.from(g));
    return { vertices: V, uv: UV, groups };
  }

  return {
    huffDecode, kBody, kFill, kReplay,
    decodeClers, processClers, clersFused,
    positionProg, uvIndices, uvProg,
    traverse, assemble,
  };
}

async function loadNativeWasm(url = 'native.wasm') {
  if (typeof WebAssembly === 'undefined') return null;
  try {
    if (typeof fetch === 'function') {
      const resp = await fetch(url);
      if (!resp.ok) return null;
      const bytes = await resp.arrayBuffer();
      const { instance } = await WebAssembly.instantiate(bytes);
      return makeNativeWasm(instance);
    }
  } catch (_) {
    return null;
  }
  return null;
}

if (typeof module !== 'undefined') module.exports = { makeNativeWasm, loadNativeWasm };
