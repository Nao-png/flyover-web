// WebGPU 版のビューア（gpu.html / gpu-apple.html）の BC4/BC5 圧縮済みテクスチャ永続キャッシュ（OPFS）。
// 一度 GPU で圧縮した Y（bc4-r-unorm）と UV（bc5-rg-unorm）のミップマップ全段バイト列を
// Origin Private File System（flyover-bc-v1/）に保存し、再訪問時は HEVC 展開・Y/UV 変換・
// ミップマップ生成・BC 圧縮を丸ごとスキップして writeTexture 一発で GPU へ戻す。
// 大きさの上限は MAX_BYTES。開いて少したったときと、上限の 1 割を書くたびに数え、超えていたら書いた時刻の古い順に 8 割まで消す。
// OPFS が使えない環境や ?opfs=0 のときは何もしない（安全に既存の HEVC 展開へフォールバック）。
'use strict';

function makeOpfsBcCache(enabled = true) {
  const MAGIC = 0x31594342; // 'BCY1'
  const DIR_NAME = 'flyover-bc-v1';
  const MAX_PENDING_WRITES = 32;   // 開いたときは 100 枚以上がまとめて届くので、8 では大半を書けなかった
  const MAX_BYTES = 4 * 2 ** 30, KEEP = 0.8;
  const stats = { hits: 0, misses: 0, writes: 0, enabled: false, bytes: null, removed: 0 };

  let dirP = null;
  let pendingWrites = 0, written = 0, pruning = false;

  if (enabled && typeof navigator !== 'undefined' && navigator.storage && typeof navigator.storage.getDirectory === 'function') {
    stats.enabled = true;
    dirP = navigator.storage.getDirectory()
      .then(root => root.getDirectoryHandle(DIR_NAME, { create: true }))
      .catch(() => { stats.enabled = false; return null; });
  }

  const safeName = key => key.replace(/[^a-zA-Z0-9._-]/g, '_') + '.bcy';

  async function get(key) {
    if (!dirP) return null;
    try {
      const dir = await dirP;
      if (!dir) return null;
      const fh = await dir.getFileHandle(safeName(key));
      const file = await fh.getFile();
      const buf = await file.arrayBuffer();
      if (buf.byteLength < 28) return null;
      const dv = new DataView(buf);
      if (dv.getUint32(0, true) !== MAGIC) return null;
      const w = dv.getUint32(4, true), h = dv.getUint32(8, true), levels = dv.getUint32(12, true);
      const yLen = dv.getUint32(16, true), uvLen = dv.getUint32(20, true);
      const uvW = dv.getUint32(24, true);
      const uvH = dv.getUint32(28, true);
      if (32 + yLen + uvLen !== buf.byteLength) return null;
      stats.hits++;
      return {
        w, h, levels, uvW, uvH,
        yBytes: new Uint8Array(buf, 32, yLen),
        uvBytes: new Uint8Array(buf, 32 + yLen, uvLen),
      };
    } catch (_) {
      stats.misses++;
      return null;
    }
  }

  function put(key, w, h, levels, uvW, uvH, yBytes, uvBytes) {
    if (!dirP || pendingWrites >= MAX_PENDING_WRITES) return;
    pendingWrites++;
    (async () => {
      try {
        const dir = await dirP;
        if (!dir) return;
        const total = 32 + yBytes.byteLength + uvBytes.byteLength;
        const out = new Uint8Array(total);
        const dv = new DataView(out.buffer);
        dv.setUint32(0, MAGIC, true);
        dv.setUint32(4, w, true);
        dv.setUint32(8, h, true);
        dv.setUint32(12, levels, true);
        dv.setUint32(16, yBytes.byteLength, true);
        dv.setUint32(20, uvBytes.byteLength, true);
        dv.setUint32(24, uvW, true);
        dv.setUint32(28, uvH, true);
        out.set(yBytes, 32);
        out.set(uvBytes, 32 + yBytes.byteLength);
        const fh = await dir.getFileHandle(safeName(key), { create: true });
        const wr = await fh.createWritable();
        await wr.write(out);
        await wr.close();
        stats.writes++;
        written += total;
        if (written > MAX_BYTES * 0.1) prune();
      } catch (_) {
        /* 書き込み失敗は無視して次回の通常展開に任せる */
      } finally {
        pendingWrites--;
      }
    })();
  }

  async function prune(max = MAX_BYTES) {
    if (!dirP || pruning) return;
    pruning = true; written = 0;
    try {
      const dir = await dirP;
      if (!dir) return;
      const files = [];
      let sum = 0;
      for await (const [name, fh] of dir.entries()) {
        if (fh.kind !== 'file') continue;
        try {
          const f = await fh.getFile();
          files.push([f.lastModified, f.size, name]); sum += f.size;
        } catch (_) { /* 書いている途中のもの */ }
      }
      if (sum > max) {
        files.sort((a, b) => a[0] - b[0]);
        for (const [, size, name] of files) {
          if (sum <= max * KEEP) break;
          try { await dir.removeEntry(name); sum -= size; stats.removed++; } catch (_) { /* 使っている途中のもの */ }
        }
      }
      stats.bytes = sum;
    } catch (_) {
      /* 数えられなければ次の回に任せる */
    } finally {
      pruning = false;
    }
  }
  if (dirP) setTimeout(prune, 20000);   // 開いた直後の読み込みとぶつからないよう

  return { get, put, prune, stats: () => ({ ...stats }) };
}

if (typeof module !== 'undefined') module.exports = { makeOpfsBcCache };
