/*
 * flyover/_native_wasm.c — Standalone zero-libc WebAssembly accelerator for ?raw=1 mode
 * Build:
 *   clang --target=wasm32 -O3 -nostdlib -Wl,--no-entry -Wl,--export-all \
 *         -Wl,--initial-memory=4194304 -Wl,--max-memory=268435456 \
 *         -o flyover/earth/native.wasm flyover/_native_wasm.c
 */
#include <stdint.h>

extern unsigned char __heap_base;
static uint32_t heap_ptr = 0;

__attribute__((export_name("wasm_reset")))
void wasm_reset(void) {
    heap_ptr = ((uint32_t)(uintptr_t)&__heap_base + 15u) & ~15u;
}

__attribute__((export_name("wasm_alloc")))
uint32_t wasm_alloc(uint32_t bytes) {
    if (heap_ptr == 0) wasm_reset();
    uint32_t ptr = (heap_ptr + 7u) & ~7u;
    uint32_t end = ptr + bytes;
    uint32_t cur_pages = (uint32_t)__builtin_wasm_memory_size(0);
    uint32_t cur_bytes = cur_pages << 16;
    if (end > cur_bytes) {
        uint32_t need_pages = ((end - cur_bytes) + 65535u) >> 16;
        if (__builtin_wasm_memory_grow(0, need_pages) == (__SIZE_TYPE__)-1) {
            return 0;
        }
    }
    heap_ptr = end;
    return ptr;
}

static inline uint64_t shl64(uint64_t x, int32_t n) {
    return (n >= 0 && n < 64) ? (x << n) : 0ULL;
}

static inline uint64_t shr64(uint64_t x, int32_t n) {
    return (n >= 0 && n < 64) ? (x >> n) : 0ULL;
}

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
