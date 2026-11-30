// タイルをブラウザで読むとき（?raw=1）の展開の一部を WebAssembly（native.wasm。元は flyover/_native_wasm.c）でする。
// c3m.js の huffDecode と、r3d.js の kBody・kFill・kReplay。結果は JavaScript 版と同じ（手元の C3M 196 枚・R3D 732 枚で
// ビット単位で一致。R3D の展開は 14.5 秒 → 11.5 秒）。読み込む前と、読めないときは JavaScript 版を使う
'use strict';

function makeNativeWasm(instance) {
  const ex = instance.exports;
  const mem = ex.memory;

  function alloc(bytes) {
    const p = ex.wasm_alloc(bytes);
    if (!p) throw new Error('WASM memory growth failed');
    return p;
  }

  // 表をページごとの配列から 1 本の配列にしたもの（表に一度だけ作って持たせる）
  function ensureFlatTable(t) {
    if (t._flat) return t._flat;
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
    t._flat = { flatVals, flatLens, offs };
    return t._flat;
  }

  function huffDecode(t, data, len1, len2) {
    const out = new Uint8Array(len1 + 3);
    if (len1 < 2) return out;
    const n = len1 >> 1;
    const { flatVals, flatLens, offs } = ensureFlatTable(t);

    // ビッグエンディアンの 32 ビットの語にし、後ろに 0 を 16 バイト足す
    const nWords = ((len2 + 16) >> 2);
    ex.wasm_reset();
    const pWords = alloc(nWords * 4);
    const pVals = alloc(flatVals.byteLength);
    const pLens = alloc(flatLens.byteLength);
    const pOffs = alloc(offs.byteLength);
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

    new Int32Array(mem.buffer, pVals, flatVals.length).set(flatVals);
    new Int32Array(mem.buffer, pLens, flatLens.length).set(flatLens);
    new Int32Array(mem.buffer, pOffs, offs.length).set(offs);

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

  return { huffDecode, kBody, kFill, kReplay };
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
