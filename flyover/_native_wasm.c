/*
 * flyover/_native_wasm.c — Standalone zero-libc WebAssembly accelerator for ?raw=1 mode
 * Build:
 *   clang --target=wasm32 -O3 -fno-builtin -nostdlib -Wl,--no-entry -Wl,--export-all \
 *         -Wl,--initial-memory=4194304 -Wl,--max-memory=268435456 \
 *         -o flyover/earth/native.wasm flyover/_native_wasm.c
 */
#include <stdint.h>

extern unsigned char __heap_base;
static uint32_t perm_ptr = 0;
static uint32_t temp_ptr = 0;

static uint32_t grow_for(uint32_t end) {
    uint32_t cur_pages = (uint32_t)__builtin_wasm_memory_size(0);
    uint32_t cur_bytes = cur_pages << 16;
    if (end > cur_bytes) {
        uint32_t need_pages = ((end - cur_bytes) + 65535u) >> 16;
        if (__builtin_wasm_memory_grow(0, need_pages) == (__SIZE_TYPE__)-1) {
            return 0;
        }
    }
    return 1;
}

__attribute__((export_name("wasm_alloc_perm")))
uint32_t wasm_alloc_perm(uint32_t bytes) {
    if (perm_ptr == 0) {
        perm_ptr = ((uint32_t)(uintptr_t)&__heap_base + 15u) & ~15u;
    }
    uint32_t ptr = (perm_ptr + 7u) & ~7u;
    uint32_t end = ptr + bytes;
    if (!grow_for(end)) return 0;
    perm_ptr = (end + 15u) & ~15u;
    temp_ptr = perm_ptr;
    return ptr;
}

__attribute__((export_name("wasm_reset")))
void wasm_reset(void) {
    if (perm_ptr == 0) {
        perm_ptr = ((uint32_t)(uintptr_t)&__heap_base + 15u) & ~15u;
    }
    temp_ptr = perm_ptr;
}

__attribute__((export_name("wasm_alloc")))
uint32_t wasm_alloc(uint32_t bytes) {
    if (temp_ptr == 0) wasm_reset();
    uint32_t ptr = (temp_ptr + 7u) & ~7u;
    uint32_t end = ptr + bytes;
    if (!grow_for(end)) return 0;
    temp_ptr = end;
    return ptr;
}

/* ---------------- 64-bit safe shifts ---------------- */
static inline uint64_t shl64(uint64_t x, int32_t n) {
    return (n >= 0 && n < 64) ? (x << n) : 0ULL;
}

static inline uint64_t shr64(uint64_t x, int32_t n) {
    return (n >= 0 && n < 64) ? (x >> n) : 0ULL;
}

/* ---------------- 1. C3M Huffman Decode ---------------- */
__attribute__((export_name("huffman_decode_wasm")))
void huffman_decode_wasm(
    const uint32_t *words,
    int32_t len2,
    int32_t n,
    const int32_t *flat_vals,
    const int32_t *flat_lens,
    const int32_t *offs,
    uint16_t *out
) {
    const int32_t len2mul8 = 8 * len2;
    const int32_t *fv = flat_vals;
    const int32_t *fl = flat_lens;
    int32_t shift1 = 0;
    uint64_t inp1 = 0;
    int32_t ri = 0;

    for (int32_t w = 0; w < n; w++) {
        if (shift1 <= 0) {
            int32_t k = 32 - shift1;
            if (k >= 0 && k < 64) inp1 |= ((uint64_t)words[ri]) << k;
            ri++;
            shift1 += 32;
        }
        uint64_t neg = inp1 >> 63;
        int32_t shift2 = shift1 - 1;
        uint64_t inp2 = inp1 << 1;
        int32_t test = len2mul8 - (32 * ri - (shift1 - 1));
        uint64_t idx;
        if (test > 15) {
            if (shift1 <= 16) {
                int32_t k = 33 - shift1;
                if (k >= 0 && k < 64) inp2 |= ((uint64_t)words[ri]) << k;
                ri++;
                shift2 = shift1 + 31;
            }
            idx = inp2 >> 48;
        } else {
            if (shift1 <= test) {
                int32_t k = 33 - shift1;
                if (k >= 0 && k < 64) inp2 |= ((uint64_t)words[ri]) << k;
                ri++;
                shift2 = shift1 + 31;
            }
            int32_t k1 = (64 - (test & 0xFF)) & 0xFF;
            idx = (k1 < 64) ? (inp2 >> k1) : 0ULL;
            idx = shl64(idx, 16 - test);
        }

        int32_t fval = (int32_t)(int8_t)(fl[idx] & 0xFF);
        int32_t val;
        if (fval <= 0) {
            int32_t fneg = -fval;
            int32_t tidx = fv[idx];
            if (shift2 <= 15) {
                int32_t k = 32 - shift2;
                if (k >= 0 && k < 64) inp2 |= ((uint64_t)words[ri]) << k;
                shift2 += 32;
                ri++;
            }
            int32_t shift3 = shift2 - 16;
            uint64_t inp3 = inp2 << 16;
            if (shift2 - 16 < fneg) {
                int32_t k = 48 - shift2;
                if (k >= 0 && k < 64) inp3 |= ((uint64_t)words[ri]) << k;
                ri++;
                shift3 = shift2 + 16;
            }
            uint64_t oidx = shr64(inp3, 64 - fneg);
            int32_t base = offs[tidx];
            int32_t oneg = flat_lens[base + oidx] - 16;
            if (shift3 < oneg) {
                int32_t k2 = 32 - shift3;
                if (k2 >= 0 && k2 < 64) inp3 |= ((uint64_t)words[ri]) << k2;
                shift3 += 32;
                ri++;
            }
            shift1 = shift3 - oneg;
            inp1 = shl64(inp3, oneg);
            int32_t ov = flat_vals[base + oidx];
            val = (neg == 0) ? ov : -ov;
        } else {
            if (shift2 < fval) {
                int32_t k = 32 - shift2;
                if (k >= 0 && k < 64) inp2 |= ((uint64_t)words[ri]) << k;
                shift2 += 32;
                ri++;
            }
            inp1 = (fval < 64) ? (inp2 << fval) : 0ULL;
            int32_t v0 = fv[idx];
            val = (neg == 0) ? v0 : -v0;
            shift1 = shift2 - fval;
        }
        out[w] = (uint16_t)(val & 0xFFFF);
    }
}

/* ---------------- 2. R3D Bitstream & Replay ---------------- */
__attribute__((export_name("r3d_k_body_wasm")))
int32_t r3d_k_body_wasm(
    const uint8_t *by,
    int32_t nb,
    int32_t nbits,
    int32_t p,
    const double *syms,
    const int32_t *lns,
    const double *codes,
    int32_t n_syms,
    int32_t count,
    int32_t strict,
    double *sym_tab,
    uint8_t *len_tab,
    int32_t mx,
    double *out
) {
    if (count == 0) return 0;
    if (n_syms == 1 && lns[0] == 0) {
        double s0 = syms[0];
        for (int32_t i = 0; i < count; i++) out[i] = s0;
        return 0;
    }
    if (mx > 22) return 1;
    if (p >= nbits) return 2;

    uint32_t tsize = 1u << mx;
    for (uint32_t i = 0; i < tsize; i++) {
        sym_tab[i] = 0.0;
        len_tab[i] = 0;
    }
    for (int32_t i = 0; i < n_syms; i++) {
        int32_t ln = lns[i];
        int32_t shift = mx - ln;
        uint32_t lo = ((uint32_t)(uint64_t)codes[i]) << shift;
        uint32_t hi = lo + (1u << shift);
        double sv = syms[i];
        uint8_t lv = (uint8_t)ln;
        for (uint32_t k = lo; k < hi; k++) {
            sym_tab[k] = sv;
            len_tab[k] = lv;
        }
    }

    uint64_t mask = (1ULL << mx) - 1ULL;
    int32_t q = (p >> 3) + 1;
    int32_t cnt = 8 - (p & 7);
    uint64_t buf = (uint64_t)by[p >> 3] & ((1ULL << cnt) - 1ULL);

    for (int32_t i = 0; i < count; i++) {
        if (p >= nbits) return 2;
        while (cnt < mx) {
            buf = (buf << 8) | (q < nb ? (uint64_t)by[q] : 0ULL);
            cnt += 8;
            q++;
        }
        uint32_t v = (uint32_t)((buf >> (cnt - mx)) & mask);
        uint8_t L = len_tab[v];
        if (L == 0) return 2;
        out[i] = sym_tab[v];
        p += L;
        cnt -= L;
        buf &= (cnt >= 64) ? ~0ULL : ((1ULL << cnt) - 1ULL);
    }

    if (strict) {
        if (nbits - p >= 32) return 3;
        for (int32_t i = p; i < nbits; i++) {
            if ((by[i >> 3] >> (7 - (i & 7))) & 1) return 3;
        }
    }
    return 0;
}

__attribute__((export_name("r3d_k_fill_wasm")))
int32_t r3d_k_fill_wasm(
    const uint8_t *bits,
    const double *vals,
    int32_t m,
    int32_t n,
    int32_t table,
    double *tab,
    int32_t tab_size,
    double *out,
    int32_t *bad_out
) {
    for (int32_t k = 0; k < tab_size; k++) tab[k] = -1.0;
    int32_t bad = 0;
    out[0] = vals[0];
    int32_t j = 1;
    if (table) {
        for (int32_t i = 1; i < n; i++) {
            int32_t p = (int32_t)out[i - 1];
            if (bits[i - 1]) {
                if (j >= m) { *bad_out = bad; return 0; }
                double x = vals[j++];
                double pred = (tab[p] >= 0.0) ? tab[p] : 0.0;
                if (x == pred) bad++;
                tab[p] = x;
                out[i] = x;
            } else {
                out[i] = (tab[p] >= 0.0) ? tab[p] : 0.0;
            }
        }
    } else {
        for (int32_t i = 1; i < n; i++) {
            int32_t p = (int32_t)out[i - 1];
            if (bits[i - 1]) {
                if (j >= m) { *bad_out = bad; return 0; }
                double x = vals[j++];
                if (x == (double)p) bad++;
                tab[p] = x;
                out[i] = x;
            } else {
                out[i] = (double)p;
            }
        }
    }
    *bad_out = bad;
    return 1;
}

__attribute__((export_name("r3d_k_replay_wasm")))
void r3d_k_replay_wasm(
    const int32_t *prog,
    int32_t m,
    const double *D,
    int32_t n,
    double *out
) {
    for (int32_t i = 0; i < n; i++) out[i] = 0.0;
    double last = 0.0;
    for (int32_t i = 0; i < m; i++) {
        int32_t base = i * 5;
        int32_t k = prog[base];
        int32_t v = prog[base + 1];
        if (k == 0) {
            out[v] = last + D[v];
        } else if (k == 1) {
            out[v] = out[prog[base + 2]] + D[v];
        } else if (k == 2) {
            int64_t t = (int64_t)(out[prog[base + 2]] + out[prog[base + 3]] + 1.0);
            double mid = (double)(t / 2);
            last = mid;
            out[v] = mid + D[v];
        } else {
            last = out[prog[base + 2]] + out[prog[base + 3]] - out[prog[base + 4]];
            out[v] = last + D[v];
        }
    }
}

/* ---------------- 3. Edgebreaker (decodeClers + processClers) ---------------- */
static inline int32_t wrap_i(int32_t i, int32_t n) {
    return (i < 0) ? (i + n) : i;
}

static inline int32_t align3_i(int32_t x) {
    return 3 * (x / 3);
}

static inline int32_t nxt_i(int32_t i) {
    if (i >= 0) {
        int32_t r = i % 3;
        return i - r + (r == 0 ? 1 : (r == 1 ? 2 : 0));
    }
    return align3_i(i) + i + 1 - align3_i(i + 1);
}

static inline int32_t prv_i(int32_t i) {
    if (i >= 0) {
        int32_t r = i % 3;
        return i - r + (r == 0 ? 2 : (r == 1 ? 0 : 1));
    }
    return align3_i(i) + i + 2 - align3_i(i + 2);
}

static inline uint32_t bits_read(const uint8_t *b2, int32_t b2_len, uint32_t *pos, uint32_t n) {
    uint32_t p = *pos;
    uint32_t v = 0;
    for (uint32_t i = 0; i < n; i++) {
        uint32_t byte_i = p >> 3;
        uint32_t bit = (byte_i < (uint32_t)b2_len) ? ((uint32_t)b2[byte_i] >> (7u - (p & 7u))) & 1u : 0u;
        v = (v << 1) | bit;
        p++;
    }
    *pos = p;
    return v;
}

#define EB_C 67
#define EB_L 76
#define EB_E 69
#define EB_R 82
#define EB_S 83
#define EB_P 80

/* Returns 0 on success, -1 on "no decoding of data2". Outputs metaCtr & wbo via out_pair[2]. */
__attribute__((export_name("edgebreaker_decode_clers_wasm")))
int32_t edgebreaker_decode_clers_wasm(
    const uint8_t *b2,
    int32_t b2_len,
    int32_t res9,
    int32_t b5unkn32,
    const int32_t *opp,
    int32_t opp_len,
    int32_t *meta,
    uint8_t *clers,
    int32_t *out_pair
) {
    for (int32_t i = 0; i < res9; i++) meta[i] = 0;
    int32_t clers_len = res9 * 3;
    for (int32_t i = 0; i < clers_len; i++) clers[i] = 0;

    int32_t wbo = 0;
    if (b5unkn32 == 0 && res9 > 0) {
        wbo = 1;
        clers[0] = EB_P;
    }
    if (wbo >= res9) return -1;

    uint32_t bit_pos = 0;
    int32_t updown = 0;
    int32_t metaCtr = 0;

    for (;;) {
        int32_t tri = 3 * wbo;
        int32_t wboTmp = wbo;
        int32_t oth = 0;
        int32_t restart = 0;
        for (;;) {
            uint8_t out = EB_C;
            if (bits_read(b2, b2_len, &bit_pos, 1)) {
                uint32_t code = bits_read(b2, b2_len, &bit_pos, 2);
                if (code == 0) break;
                if (code == 3) {
                    wbo += oth + 1;
                    clers[wboTmp + oth] = EB_E;
                    if (updown > 0) {
                        updown--;
                        if (wbo < res9) { restart = 1; break; }
                        out_pair[0] = metaCtr;
                        out_pair[1] = wbo;
                        return 0;
                    }
                    int32_t bmc = metaCtr + 1;
                    if (wbo < res9) {
                        if (bmc >= b5unkn32) {
                            clers[wboTmp + 1 + oth] = EB_P;
                            wbo = wboTmp + oth + 2;
                        } else {
                            meta[metaCtr + 1] = wbo;
                        }
                    }
                    if (wbo >= res9) {
                        out_pair[0] = metaCtr + 1;
                        out_pair[1] = wbo;
                        return 0;
                    }
                    metaCtr = bmc;
                    restart = 1;
                    break;
                }
                out = (code == 1) ? EB_R : EB_L;
            }
            clers[wbo + oth] = out;
            oth++;
            tri += 3;
            if (oth + wbo >= res9) {
                out_pair[0] = metaCtr;
                out_pair[1] = wbo + oth;
                return 0;
            }
        }
        if (restart) continue;
        clers[wbo + oth] = EB_S;
        if (opp[wrap_i(prv_i(tri), opp_len)] == -1) updown++;
        wbo += oth + 1;
        if (wbo < res9) continue;
        out_pair[0] = metaCtr;
        out_pair[1] = wbo;
        return 0;
    }
}

static int32_t close_star_w(int32_t *a, int32_t *b, int32_t n, int32_t c, int32_t t2) {
    int32_t t1 = align3_i(c);
    int32_t t2i = prv_i(c);
    int32_t t3 = t2i;
    int32_t t4 = a[wrap_i(t2i, n)];
    int32_t t5 = c;
    int32_t t6 = 0;
    int32_t has_t6 = 0;
    int32_t i = 0;
    for (; i <= n; i++) {
        t6 = t5 + 1;
        has_t6 = 1;
        if (t4 < 0) break;
        b[wrap_i(t1 + t6 - align3_i(t6), n)] = t2;
        if (t4 == c) { has_t6 = 0; break; }
        t5 = a[wrap_i(t3, n)];
        t1 = align3_i(t5);
        t2i = prv_i(t5);
        t3 = t2i;
        t4 = a[wrap_i(t2i, n)];
    }
    if (i > n) return -3; /* closeStar infinite */
    if (has_t6) b[wrap_i(t1 + t6 - align3_i(t6), n)] = t2;
    if (t2i >= 0) a[wrap_i(t3, n)] = c;
    if (c >= 0) a[c] = t2i;
    return 0;
}

static int32_t read_boundary_w(const int32_t *a, int32_t *b, int32_t n, int32_t some, int32_t *vert) {
    int32_t t1 = nxt_i(some);
    int32_t result = 0;
    int32_t i = 0;
    for (; i <= n; i++) {
        result = nxt_i(t1);
        t1 = a[wrap_i(result, n)];
        if (t1 < 0) break;
    }
    if (i > n) return -4; /* readBoundary infinite */
    for (i = 0; i <= n; i++) {
        b[wrap_i(nxt_i(result), n)] = *vert;
        result = prv_i(result);
        int32_t t4 = a[wrap_i(result, n)];
        int32_t v = *vert;
        int32_t k = 0;
        while (t4 >= 0) {
            b[wrap_i(nxt_i(t4), n)] = v;
            result = prv_i(t4);
            t4 = a[wrap_i(result, n)];
            v = *vert;
            if (++k > n) return -4;
        }
        *vert = v - 1;
        if (b[wrap_i(nxt_i(result), n)] != -1) break;
    }
    if (i > n) return -4;
    return 0;
}

/* Error codes:
 *   0: OK
 *  -1: bufMetaCtr <= 0
 *  -2: writeBufOff <= 0
 *  -3: closeStar infinite
 *  -4: readBoundary infinite
 *  -5: S boundary infinite
 *  -6: unknown CLERS symbol
 *  -7: res1v_min1ag not -1
 */
__attribute__((export_name("edgebreaker_process_clers_wasm")))
int32_t edgebreaker_process_clers_wasm(
    const int32_t *meta,
    int32_t nm,
    int32_t metaCtr,
    const uint8_t *clers,
    int32_t nc,
    int32_t wbo,
    int32_t b5unkn32,
    int32_t res1,
    int32_t *a,
    int32_t *b,
    int32_t n,
    int32_t *tmp_stack
) {
    if (metaCtr <= 0) return -1;
    if (wbo <= 0) return -2;
    int32_t nt = 3 * wbo;
    int32_t stackN = 0;
    int32_t vert = res1 - 1;
    wbo--;

    for (;;) {
        int32_t keep = b5unkn32;
        metaCtr--;
        int32_t t1 = -1;
        while (b5unkn32 <= metaCtr || (metaCtr >= 0 && wbo >= meta[metaCtr])) {
            uint8_t s = clers[wrap_i(wbo, nc)];
            int32_t w3 = 3 * wbo;
            if (s == EB_C) {
                if (t1 >= 0) a[t1] = w3 + 1;
                if (w3 >= -1) a[w3 + 1] = t1;
                int32_t t2 = vert--;
                int32_t err = close_star_w(a, b, n, w3 + 2, t2);
                if (err) return err;
                b5unkn32 = keep;
            } else if (s == EB_L) {
                if (t1 >= 0) a[t1] = w3 + 1;
                if (w3 >= -1) a[w3 + 1] = t1;
            } else if (s == EB_E) {
                if (t1 > 0) tmp_stack[stackN++] = t1;
            } else if (s == EB_R) {
                int32_t t3 = w3 + 2;
                if (t1 >= 0) a[t1] = t3;
                if (t3 >= 0) a[w3 + 2] = t1;
            } else if (s == EB_S) {
                if (t1 >= 0) a[t1] = w3 + 1;
                if (w3 >= -1) a[w3 + 1] = t1;
                int32_t t4 = w3 + 2;
                int32_t t5 = a[wrap_i(w3 + 2, n)];
                if (t5 == -1) {
                    int32_t t6 = tmp_stack[wrap_i(stackN - 1, nt)];
                    if (t4 >= 0) a[w3 + 2] = t6;
                    stackN--;
                    if (t6 >= 0) a[t6] = t4;
                } else if (t5 <= -2) {
                    int32_t t7 = -t5;
                    if (t4 >= 0) a[w3 + 2] = t7;
                    a[t7] = t4;
                    int32_t t8 = 0, i = 0;
                    for (; i <= n; i++) {
                        t8 = nxt_i(t4);
                        t4 = a[wrap_i(t8, n)];
                        if (!(t4 >= 0)) break;
                    }
                    if (i > n) return -5;
                    int32_t err = read_boundary_w(a, b, n, t8, &vert);
                    if (err) return err;
                }
            } else if (s == EB_P) {
                if (t1 >= 0) a[t1] = w3;
                if (wbo >= 0) a[w3] = t1;
                int32_t err = close_star_w(a, b, n, w3 + 1, vert - 2);
                if (err) return err;
                err = close_star_w(a, b, n, w3 + 2, vert - 1);
                if (err) return err;
                err = close_star_w(a, b, n, w3, vert);
                if (err) return err;
                vert -= 3;
                metaCtr--;
                b5unkn32 = keep;
            } else {
                return -6;
            }
            t1 = w3;
            wbo--;
        }
        int32_t t9 = 0;
        if (b5unkn32 != 0) {
            int32_t err = read_boundary_w(a, b, n, 3 * meta[wrap_i(metaCtr, nm)] + 1, &vert);
            if (err) return err;
            t9 = b5unkn32 - 1;
        }
        b5unkn32 = t9;
        if (metaCtr <= 0) break;
    }
    if (vert != -1) return -7;
    return 0;
}

/* Fused decodeClers -> processClers inside WASM memory (zero intermediate JS copy) */
__attribute__((export_name("edgebreaker_clers_fused_wasm")))
int32_t edgebreaker_clers_fused_wasm(
    const uint8_t *b2,
    int32_t b2_len,
    int32_t F,
    int32_t nb,
    int32_t V,
    int32_t *a,
    int32_t *b,
    int32_t *meta,
    uint8_t *clers,
    int32_t *tmp_stack
) {
    int32_t pair[2] = {0, 0};
    int32_t err = edgebreaker_decode_clers_wasm(b2, b2_len, F, nb, a, 3 * F, meta, clers, pair);
    if (err) return -10;
    for (int32_t i = 0; i < 3 * F; i++) b[i] = -1;
    return edgebreaker_process_clers_wasm(meta, F, pair[0], clers, 3 * F, pair[1], nb, V, a, b, 3 * F, tmp_stack);
}

/* ---------------- 4. R3D Topology & Program Builders ---------------- */
__attribute__((export_name("r3d_position_prog_wasm")))
int32_t r3d_position_prog_wasm(
    const int32_t *cor,
    const int32_t *a,
    int32_t F,
    int32_t V,
    uint8_t *seen,
    uint8_t *done,
    int32_t *queue,
    int32_t *prog
) {
    for (int32_t i = 0; i < V; i++) seen[i] = 0;
    for (int32_t i = 0; i < F; i++) done[i] = 0;
    int32_t m = 0;

    for (int32_t st = 0; st < F; st++) {
        if (done[st]) continue;
        int32_t c3 = 3 * st;
        int32_t s0 = cor[c3], s1 = cor[c3 + 1], s2 = cor[c3 + 2];
        if (!seen[s0]) {
            int32_t o = 5 * m++;
            prog[o] = 0; prog[o + 1] = s0; prog[o + 2] = 0; prog[o + 3] = 0; prog[o + 4] = 0;
            seen[s0] = 1;
        }
        if (!seen[s1]) {
            int32_t o = 5 * m++;
            prog[o] = 1; prog[o + 1] = s1; prog[o + 2] = s0; prog[o + 3] = 0; prog[o + 4] = 0;
            seen[s1] = 1;
        }
        if (!seen[s2]) {
            int32_t o = 5 * m++;
            prog[o] = 2; prog[o + 1] = s2; prog[o + 2] = s0; prog[o + 3] = s1; prog[o + 4] = 0;
            seen[s2] = 1;
        }
        done[st] = 1;
        int32_t hd = 0, tail = 1;
        queue[0] = c3;
        while (hd < tail) {
            int32_t b0 = (queue[hd++] / 3) * 3;
            for (int32_t ii = b0; ii < b0 + 3; ii++) {
                int32_t av = a[ii];
                if (av >= 0) {
                    int32_t tri = av / 3;
                    if (!done[tri]) {
                        done[tri] = 1;
                        queue[tail++] = av;
                        int32_t v = cor[av];
                        if (!seen[v]) {
                            seen[v] = 1;
                            int32_t o = 5 * m++;
                            prog[o] = 3;
                            prog[o + 1] = v;
                            prog[o + 2] = cor[b0 + (ii + 1) % 3];
                            prog[o + 3] = cor[b0 + (ii + 2) % 3];
                            prog[o + 4] = cor[ii];
                        }
                    }
                }
            }
        }
    }
    return m;
}

static inline int32_t is_seam_w(const int32_t *a, const uint8_t *nib, int32_t c) {
    if ((nib[c / 3] >> (c % 3)) & 1) return 1;
    int32_t o = a[c];
    return (o >= 0 && (((nib[o / 3] >> (o % 3)) & 1) == 1));
}

__attribute__((export_name("r3d_uv_indices_wasm")))
int32_t r3d_uv_indices_wasm(
    const int32_t *cor,
    const int32_t *a,
    const uint8_t *nib,
    int32_t F,
    int32_t V,
    uint8_t *done,
    int32_t *triChart,
    int32_t *res,
    int32_t *uvof,
    int32_t *stamp,
    int32_t *kidII,
    int32_t *kidAV,
    int32_t *kidN,
    int32_t *kidI
) {
    for (int32_t i = 0; i < F; i++) { done[i] = 0; triChart[i] = 0; }
    for (int32_t i = 0; i < 3 * F; i++) res[i] = -1;
    for (int32_t i = 0; i < V; i++) { uvof[i] = 0; stamp[i] = 0; }

    int32_t n = 0, chart = 0;
    for (int32_t st = 0; st < F; st++) {
        if (done[st]) continue;
        chart++;
        triChart[st] = chart - 1;
        for (int32_t c = 3 * st; c < 3 * st + 3; c++) {
            res[c] = n;
            uvof[cor[c]] = n;
            stamp[cor[c]] = chart;
            n++;
        }
        done[st] = 1;
        int32_t depth = 0, cur = 3 * st;
        while (cur >= 0) {
            int32_t b0 = (cur / 3) * 3;
            int32_t k = 0;
            for (int32_t j = 0; j < 3; j++) {
                int32_t ii = b0 + 2 - j;
                int32_t av = a[ii];
                if (av < 0 || done[av / 3] || is_seam_w(a, nib, ii)) continue;
                int32_t bad = 0;
                int32_t ab = (av / 3) * 3;
                int32_t q0 = ab + (av + 1) % 3;
                int32_t o0 = a[q0];
                if (o0 >= 0 && done[o0 / 3] && !is_seam_w(a, nib, q0)) bad = 1;
                if (!bad) {
                    int32_t q1 = ab + (av + 2) % 3;
                    int32_t o1 = a[q1];
                    if (o1 >= 0 && done[o1 / 3] && !is_seam_w(a, nib, q1)) bad = 1;
                }
                if (!bad) {
                    kidII[depth * 3 + k] = ii;
                    kidAV[depth * 3 + k] = av;
                    k++;
                }
            }
            kidN[depth] = k;
            kidI[depth] = 0;
            depth++;
            cur = -1;
            while (depth > 0 && cur < 0) {
                int32_t d = depth - 1;
                if (kidI[d] == kidN[d]) { depth--; continue; }
                int32_t ii = kidII[d * 3 + kidI[d]];
                int32_t av = kidAV[d * 3 + kidI[d]];
                kidI[d]++;
                int32_t tri = av / 3;
                if (done[tri]) continue;
                done[tri] = 1;
                triChart[tri] = chart - 1;
                int32_t ab = tri * 3, ib = (ii / 3) * 3;
                res[ab + (av + 2) % 3] = res[ib + (ii + 1) % 3];
                res[ab + (av + 1) % 3] = res[ib + (ii + 2) % 3];
                int32_t v = cor[av];
                if (stamp[v] != chart) { stamp[v] = chart; uvof[v] = n; n++; }
                res[av] = uvof[v];
                cur = av;
            }
        }
    }
    return n;
}

__attribute__((export_name("r3d_uv_prog_wasm")))
int32_t r3d_uv_prog_wasm(
    const int32_t *res,
    const int32_t *a,
    int32_t F,
    int32_t U,
    uint8_t *known,
    uint8_t *done,
    int32_t *queue,
    int32_t *prog
) {
    for (int32_t i = 0; i < U; i++) known[i] = 0;
    for (int32_t i = 0; i < F; i++) done[i] = 0;
    int32_t m = 0;

    for (int32_t st = 0; st < F; st++) {
        if (done[st]) continue;
        int32_t c3 = 3 * st;
        int32_t u0 = res[c3], u1 = res[c3 + 1], u2 = res[c3 + 2];
        int32_t o0 = 5 * m++; prog[o0] = 0; prog[o0 + 1] = u0; prog[o0 + 2] = 0; prog[o0 + 3] = 0; prog[o0 + 4] = 0;
        int32_t o1 = 5 * m++; prog[o1] = 1; prog[o1 + 1] = u1; prog[o1 + 2] = u0; prog[o1 + 3] = 0; prog[o1 + 4] = 0;
        int32_t o2 = 5 * m++; prog[o2] = 2; prog[o2 + 1] = u2; prog[o2 + 2] = u0; prog[o2 + 3] = u1; prog[o2 + 4] = 0;
        known[u0] = 1; known[u1] = 1; known[u2] = 1;
        done[st] = 1;
        int32_t hd = 0, tail = 1;
        queue[0] = c3;
        while (hd < tail) {
            int32_t b0 = (queue[hd++] / 3) * 3;
            for (int32_t ii = b0; ii < b0 + 3; ii++) {
                int32_t av = a[ii];
                if (av < 0) continue;
                int32_t tri = av / 3;
                if (done[tri]) continue;
                int32_t ab = tri * 3;
                if (res[b0 + (ii + 1) % 3] == res[ab + (av + 2) % 3] &&
                    res[b0 + (ii + 2) % 3] == res[ab + (av + 1) % 3]) {
                    done[tri] = 1;
                    queue[tail++] = av;
                    int32_t u = res[av];
                    if (!known[u]) {
                        known[u] = 1;
                        int32_t o = 5 * m++;
                        prog[o] = 3;
                        prog[o + 1] = u;
                        prog[o + 2] = res[b0 + (ii + 1) % 3];
                        prog[o + 3] = res[b0 + (ii + 2) % 3];
                        prog[o + 4] = res[ii];
                    }
                }
            }
        }
    }
    return m;
}

/* ---------------- 5. C3M Traverse & Assemble ---------------- */
static inline int32_t i16_wrap(int32_t x) {
    return (int32_t)(int16_t)(x & 0xFFFF);
}

static inline void unpack_vtx_w(
    const int32_t *a, const int32_t *res4, int32_t n4,
    const int32_t *vtd, int32_t *vtx, int32_t nv,
    uint8_t *seen, int32_t res1, int32_t av
) {
    int32_t idx3 = a[av];
    int32_t h  = 3 * res4[wrap_i(nxt_i(idx3), n4)];
    int32_t i_ = 3 * res4[wrap_i(prv_i(idx3), n4)];
    int32_t j  = 3 * res4[wrap_i(idx3, n4)];
    int32_t k  = 3 * res4[av];
    for (int32_t c = 0; c < 3; c++) {
        vtx[wrap_i(k + c, nv)] = i16_wrap(
            vtx[wrap_i(h + c, nv)] + vtx[wrap_i(i_ + c, nv)]
            - vtx[wrap_i(j + c, nv)] - vtd[wrap_i(k + c, nv)]
        );
    }
    int32_t kv = (k >= 0) ? (k / 3) : -((-k + 2) / 3);
    seen[wrap_i(kv, res1)] = 1;
}

__attribute__((export_name("c3m_traverse_wasm")))
int32_t c3m_traverse_wasm(
    const int32_t *a,
    const int32_t *res4, int32_t n4,
    const int32_t *res6,
    const uint8_t *d8,
    const uint8_t *d1,
    const int32_t *vtd,
    const int32_t *uvd,
    int32_t res1,
    int32_t res9,
    int32_t res3Total,
    int32_t *vtx,
    int32_t *uv,
    int32_t *res5,
    int32_t *group,
    uint8_t *seen,
    int32_t *uvof,
    uint8_t *done,
    int32_t *stack,
    int32_t *later
) {
    int32_t nv = res1 * 3;
    int32_t n5 = res9 * 3;
    for (int32_t i = 0; i < res1; i++) { seen[i] = 0; uvof[i] = -1; }
    for (int32_t i = 0; i < res9; i++) { done[i] = 0; group[i] = 0; }
    for (int32_t i = 0; i < nv; i++) vtx[i] = 0;
    for (int32_t i = 0; i < res3Total * 2; i++) uv[i] = 0;
    for (int32_t i = 0; i < n5; i++) res5[i] = 0;

    int32_t nUv = 0;
    int32_t ctrA = 0, ctrC = 0, ctrB = 0, ctrD = 0, ctd = 0, x = 0, v = 0;

    for (;;) {
        while (ctrC < res9 && done[ctrC] != 0) ctrC++;
        if (ctrC == res9) break;
        int32_t c3 = 3 * ctrC;
        stack[ctrA++] = c3;
        int32_t tri3[3] = { prv_i(c3), c3, nxt_i(c3) };
        for (int32_t q = 0; q < 3; q++) {
            int32_t e = res4[tri3[q]];
            int32_t ew = wrap_i(e, res1);
            for (int32_t c = 0; c < 3; c++) vtx[3 * ew + c] = vtd[wrap_i(3 * e + c, nv)];
            seen[ew] = 1;
        }
        /* unpackUv(c3) */
        {
            int32_t r = nUv;
            for (int32_t q = 0; q < 3; q++) {
                int32_t idx = tri3[q];
                uv[2 * r] = uvd[2 * r];
                uv[2 * r + 1] = uvd[2 * r + 1];
                res5[idx] = r;
                uvof[wrap_i(res4[idx], res1)] = r;
                r++;
            }
            nUv = r;
        }
        done[ctrC] = 1;
        group[ctrC] = res6[ctrB++];
        if ((ctd | ctrA) == 0) continue;
        int32_t nb = ctrB;
        int32_t restart = 0;
        for (;;) {
            int32_t nb01;
            if (ctrA != 0) {
                nb01 = nb;
            } else {
                int32_t cnt = ctd - 1;
                for (;;) {
                    v = later[cnt];
                    x = done[v / 3];
                    ctd--;
                    if (ctd == 0) break;
                    cnt--;
                    if (x == 0) break;
                }
                if (x != 0) { ctrA = 0; ctrB = nb; restart = 1; break; }
                for (int32_t i = 0; i < res1; i++) uvof[i] = -1;
                if (seen[wrap_i(res4[v], res1)] == 0) {
                    unpack_vtx_w(a, res4, n4, vtd, vtx, nv, seen, res1, v);
                }
                {
                    int32_t r = nUv;
                    int32_t tv3[3] = { prv_i(v), v, nxt_i(v) };
                    for (int32_t q = 0; q < 3; q++) {
                        int32_t idx = tv3[q];
                        uv[2 * r] = uvd[2 * r];
                        uv[2 * r + 1] = uvd[2 * r + 1];
                        res5[idx] = r;
                        uvof[wrap_i(res4[idx], res1)] = r;
                        r++;
                    }
                    nUv = r;
                }
                ctrA = 1;
                done[v / 3] = 1;
                nb01 = nb + 1;
                group[v / 3] = res6[nb];
                stack[0] = v;
            }
            nb = nb01;
            int32_t am1 = ctrA - 1;
            int32_t cond = stack[ctrA - 1];
            int32_t g6 = res6[nb01 - 1];
            int32_t ii = cond;
            for (;;) {
                int32_t av = a[ii];
                if (av >= 0 && done[av / 3] == 0) {
                    int32_t i1 = prv_i(ii), i2 = nxt_i(ii);
                    int32_t other = 1;
                    if (d8[wrap_i(res4[i1], res1)] != 0 && d8[wrap_i(res4[i2], res1)] != 0) {
                        ctrD++;
                        if (d1[ctrD - 1] != 0) { later[ctd++] = av; other = 0; }
                    }
                    if (other) {
                        int32_t t = wrap_i(res4[av], res1);
                        if (seen[t] == 0) {
                            unpack_vtx_w(a, res4, n4, vtd, vtx, nv, seen, res1, av);
                        }
                        int32_t r = uvof[t];
                        if (r == -1) {
                            int32_t an = a[av];
                            int32_t n1 = res5[wrap_i(nxt_i(an), n5)];
                            int32_t n2 = res5[wrap_i(prv_i(an), n5)];
                            int32_t n3 = res5[wrap_i(an, n5)];
                            r = nUv;
                            int32_t nu  = i16_wrap(uv[2 * n1] + uv[2 * n2] - uv[2 * n3]);
                            int32_t nvv = i16_wrap(uv[2 * n1 + 1] + uv[2 * n2 + 1] - uv[2 * n3 + 1]);
                            uv[2 * r] = i16_wrap(nu - uvd[2 * r]);
                            uv[2 * r + 1] = i16_wrap(nvv - uvd[2 * r + 1]);
                            nUv = r + 1;
                            uvof[t] = r;
                        }
                        res5[av] = r;
                        res5[prv_i(av)] = res5[i2];
                        res5[nxt_i(av)] = res5[i1];
                        done[av / 3] = 1;
                        group[av / 3] = g6;
                        stack[am1++] = av;
                    }
                }
                ii = nxt_i(ii);
                if (ii == cond) break;
            }
            ctrA = am1;
            if ((ctd | am1) == 0) { ctrB = nb; restart = 1; break; }
        }
        if (restart) continue;
    }
    return nUv;
}

__attribute__((export_name("c3m_assemble_wasm")))
void c3m_assemble_wasm(
    const float *in_verts, int32_t n_verts,
    const float *in_uv,
    const int32_t *faces,
    const int32_t *res5,
    const uint8_t *res8, int32_t n_res8,
    int32_t nUv,
    int32_t nF,
    int32_t *fst,
    int32_t *snd,
    float *out_V,
    float *out_UV,
    int32_t *out_idx
) {
    for (int32_t i = 0; i < nUv; i++) fst[i] = 0;
    for (int32_t c = 0; c < 3 * nF; c++) fst[res5[c]] = faces[c];
    int32_t cb = 0, cf = 0;
    for (int32_t i = 0; i < nUv; i++) {
        if (res8[wrap_i(fst[i], n_res8)] != 0) snd[i] = nUv - (++cb);
        else snd[i] = cf++;
    }
    for (int32_t i = 0; i < nUv; i++) {
        int32_t s = snd[i];
        int32_t f = wrap_i(fst[i], n_verts);
        out_V[3 * s]     = in_verts[3 * f];
        out_V[3 * s + 1] = in_verts[3 * f + 1];
        out_V[3 * s + 2] = in_verts[3 * f + 2];
        out_UV[2 * s]     = in_uv[2 * i];
        out_UV[2 * s + 1] = in_uv[2 * i + 1];
    }
    for (int32_t c = 0; c < 3 * nF; c++) {
        out_idx[c] = snd[res5[c]];
    }
}
