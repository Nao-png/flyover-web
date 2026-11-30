/*
 * flyover/_native.c — Zero-dependency C99 native accelerator for flyover-web
 * Compile: gcc -O3 -march=native -shared -fPIC -o flyover/_native.so flyover/_native.c
 *
 * Implements bit-exact native versions of the hottest Python loops:
 *  1. huffman_decode_c: Table.decode in flyover/huffman.py
 */
#include <stdint.h>
#include <stddef.h>

static inline uint64_t shl64(uint64_t x, int64_t n) {
    return (n >= 0 && n < 64) ? (x << n) : 0ULL;
}

static inline uint64_t shr64(uint64_t x, int64_t n) {
    return (n >= 0 && n < 64) ? (x >> n) : 0ULL;
}

void huffman_decode_c(
    const uint32_t *words,
    int64_t len2,
    int64_t n,
    const int32_t *flat_vals,
    const int32_t *flat_lens,
    const int64_t *offs,
    uint16_t *out
) {
    const int64_t len2mul8 = 8 * len2;
    const int32_t *fv = flat_vals;
    const int32_t *fl = flat_lens;
    int64_t shift1 = 0;
    uint64_t inp1 = 0;
    int64_t ri = 0;

    for (int64_t w = 0; w < n; w++) {
        if (shift1 <= 0) {
            int64_t k = 32 - shift1;
            if (k >= 0 && k < 64) {
                inp1 |= ((uint64_t)words[ri]) << k;
            }
            ri++;
            shift1 += 32;
        }
        uint64_t neg = inp1 >> 63;
        int64_t shift2 = shift1 - 1;
        uint64_t inp2 = inp1 << 1;
        int64_t test = len2mul8 - (32 * ri - (shift1 - 1));
        uint64_t idx;
        if (test > 15) {
            if (shift1 <= 16) {
                int64_t k = 33 - shift1;
                if (k >= 0 && k < 64) {
                    inp2 |= ((uint64_t)words[ri]) << k;
                }
                ri++;
                shift2 = shift1 + 31;
            }
            idx = inp2 >> 48;
        } else {
            if (shift1 <= test) {
                int64_t k = 33 - shift1;
                if (k >= 0 && k < 64) {
                    inp2 |= ((uint64_t)words[ri]) << k;
                }
                ri++;
                shift2 = shift1 + 31;
            }
            int64_t k1 = (64 - (test & 0xFF)) & 0xFF;
            idx = (k1 < 64) ? (inp2 >> k1) : 0ULL;
            int64_t k2 = 16 - test;
            idx = shl64(idx, k2);
        }

        int8_t fval_i8 = (int8_t)(fl[idx] & 0xFF);
        int64_t fval = (int64_t)fval_i8;
        int32_t val;

        if (fval <= 0) {
            int64_t fneg = -fval;
            int32_t tidx = fv[idx];
            if (shift2 <= 15) {
                int64_t k = 32 - shift2;
                if (k >= 0 && k < 64) {
                    inp2 |= ((uint64_t)words[ri]) << k;
                }
                shift2 += 32;
                ri++;
            }
            int64_t shift3 = shift2 - 16;
            uint64_t inp3 = inp2 << 16;
            if (shift2 - 16 < fneg) {
                int64_t k = 48 - shift2;
                if (k >= 0 && k < 64) {
                    inp3 |= ((uint64_t)words[ri]) << k;
                }
                ri++;
                shift3 = shift2 + 16;
            }
            int64_t k = 64 - fneg;
            uint64_t oidx = shr64(inp3, k);
            int64_t base = offs[tidx];
            int64_t oneg = (int64_t)flat_lens[base + oidx] - 16;
            if (shift3 < oneg) {
                int64_t k2 = 32 - shift3;
                if (k2 >= 0 && k2 < 64) {
                    inp3 |= ((uint64_t)words[ri]) << k2;
                }
                shift3 += 32;
                ri++;
            }
            shift1 = shift3 - oneg;
            inp1 = shl64(inp3, oneg);
            int32_t ov = flat_vals[base + oidx];
            val = (neg == 0) ? ov : -ov;
        } else {
            if (shift2 < fval) {
                int64_t k = 32 - shift2;
                if (k >= 0 && k < 64) {
                    inp2 |= ((uint64_t)words[ri]) << k;
                }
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

/* ============================================================================
 * R3D native kernels (flyover/r3d.py):
 *  2. r3d_k_body_c   : _k_body
 *  3. r3d_k_fill_c   : _k_fill
 *  4. r3d_k_replay_c : _k_replay
 * ============================================================================ */
#include <stdlib.h>
#include <string.h>

int r3d_k_body_c(
    const uint8_t *by,
    int64_t nb,
    int64_t nbits,
    int64_t p,
    const int64_t *syms,
    const int64_t *lns,
    const int64_t *codes,
    int64_t n_syms,
    int64_t count,
    int strict,
    int64_t *out
) {
    if (count == 0) return 0;
    if (n_syms == 1 && lns[0] == 0) {
        int64_t s0 = syms[0];
        for (int64_t i = 0; i < count; i++) out[i] = s0;
        return 0;
    }
    int64_t mx = 0;
    for (int64_t i = 0; i < n_syms; i++) {
        if (lns[i] > mx) mx = lns[i];
    }
    if (mx > 22) return 1;
    if (p >= nbits) return 2;

    size_t tsize = (size_t)1 << mx;
    int64_t *sym_tab = (int64_t *)calloc(tsize, sizeof(int64_t));
    uint8_t *len_tab = (uint8_t *)calloc(tsize, sizeof(uint8_t));
    if (!sym_tab || !len_tab) {
        free(sym_tab);
        free(len_tab);
        return 1;
    }

    for (int64_t i = 0; i < n_syms; i++) {
        int64_t ln = lns[i];
        int64_t shift = mx - ln;
        size_t lo = (size_t)codes[i] << shift;
        size_t hi = lo + ((size_t)1 << shift);
        int64_t sv = syms[i];
        uint8_t lv = (uint8_t)ln;
        for (size_t k = lo; k < hi; k++) {
            sym_tab[k] = sv;
            len_tab[k] = lv;
        }
    }

    uint64_t mask = ((uint64_t)1 << mx) - 1;
    int64_t q = (p >> 3) + 1;
    int64_t cnt = 8 - (p & 7);
    uint64_t buf = (uint64_t)by[p >> 3] & (((uint64_t)1 << cnt) - 1);

    int status = 0;
    for (int64_t i = 0; i < count; i++) {
        if (p >= nbits) { status = 2; goto done; }
        while (cnt < mx) {
            buf = (buf << 8) | (q < nb ? (uint64_t)by[q] : 0ULL);
            cnt += 8;
            q++;
        }
        uint64_t v = (buf >> (cnt - mx)) & mask;
        uint8_t L = len_tab[v];
        if (L == 0) { status = 2; goto done; }
        out[i] = sym_tab[v];
        p += L;
        cnt -= L;
        buf &= (cnt >= 64) ? ~0ULL : (((uint64_t)1 << cnt) - 1);
    }

    if (strict) {
        if (nbits - p >= 32) { status = 3; goto done; }
        for (int64_t i = p; i < nbits; i++) {
            if ((by[i >> 3] >> (7 - (i & 7))) & 1) {
                status = 3;
                goto done;
            }
        }
    }

done:
    free(sym_tab);
    free(len_tab);
    return status;
}

int r3d_k_fill_c(
    const uint8_t *bits,
    const int64_t *vals,
    int64_t m,
    int64_t n,
    int table,
    int64_t *out,
    int64_t *bad_out
) {
    int64_t bad = 0;
    int64_t size = 1;
    for (int64_t k = 0; k < m; k++) {
        if (vals[k] + 1 > size) size = vals[k] + 1;
    }
    int64_t *tab = (int64_t *)malloc((size_t)size * sizeof(int64_t));
    if (!tab) { *bad_out = 0; return 0; }
    for (int64_t k = 0; k < size; k++) tab[k] = -1;

    out[0] = vals[0];
    int64_t j = 1;
    if (table) {
        for (int64_t i = 1; i < n; i++) {
            int64_t p = out[i - 1];
            if (bits[i - 1]) {
                if (j >= m) { free(tab); *bad_out = bad; return 0; }
                int64_t x = vals[j++];
                int64_t pred = (tab[p] >= 0) ? tab[p] : 0;
                if (x == pred) bad++;
                tab[p] = x;
                out[i] = x;
            } else {
                out[i] = (tab[p] >= 0) ? tab[p] : 0;
            }
        }
    } else {
        for (int64_t i = 1; i < n; i++) {
            int64_t p = out[i - 1];
            if (bits[i - 1]) {
                if (j >= m) { free(tab); *bad_out = bad; return 0; }
                int64_t x = vals[j++];
                if (x == p) bad++;
                tab[p] = x;
                out[i] = x;
            } else {
                out[i] = p;
            }
        }
    }
    free(tab);
    *bad_out = bad;
    return 1;
}

void r3d_k_replay_c(
    const int64_t *prog,
    int64_t m,
    const int64_t *D,
    int64_t n,
    int64_t *out
) {
    memset(out, 0, (size_t)n * sizeof(int64_t));
    int64_t last = 0;
    for (int64_t i = 0; i < m; i++) {
        int64_t base = i * 5;
        int64_t k = prog[base];
        int64_t v = prog[base + 1];
        if (k == 0) {
            out[v] = last + D[v];
        } else if (k == 1) {
            out[v] = out[prog[base + 2]] + D[v];
        } else if (k == 2) {
            int64_t t = out[prog[base + 2]] + out[prog[base + 3]] + 1;
            int64_t mid = t / 2; /* C integer division truncates toward zero, matching Python branch */
            last = mid;
            out[v] = mid + D[v];
        } else {
            last = out[prog[base + 2]] + out[prog[base + 3]] - out[prog[base + 4]];
            out[v] = last + D[v];
        }
    }
}
