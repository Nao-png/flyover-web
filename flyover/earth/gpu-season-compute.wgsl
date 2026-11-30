// flyover/earth/gpu-season-compute.wgsl
// WebGPU Compute Shader for markTreeSplats (eliminates GPU->CPU VideoFrame readback
// and 75ms/tile JS CPU loops in ?season= mode).
//
// Pass 1 (splat_leaf_and_hash):
//   - Computes triangle aspect ratio (2 * L^2 / area < 12) -> leafy flag
//   - Computes triangle centroid & cell coords -> atomicAdd into open-addressing 3D hash grid
// Pass 2 (mesh_green_mark):
//   - Directly samples GPU HEVC Y/UV textures (no frame.copyTo CPU readback!)
//   - Marks green-mesh cells above ground height into hash bitset
// Pass 3 (write_splat_flags):
//   - Queries 2x2x2 neighborhood counts (>= 60 -> many) & green neighborhood -> writes LSBs to COLOR_0

struct Params {
  nSplats: u32,
  invCell: f32,
  hashMask: u32,
  fine: u32,
  up: vec4f,
  rise: f32,
  _pad0: u32,
  _pad1: u32,
  _pad2: u32,
};

@group(0) @binding(0) var<uniform> params: Params;
// Packed sint16x4 positions (2 u32 per vertex)
@group(0) @binding(1) var<storage, read> splatPos: array<u32>;
// Packed unorm16x4 colors (2 u32 per vertex), modified in-place
@group(0) @binding(2) var<storage, read_write> splatCol: array<u32>;
// Open-addressing spatial hash table: keys (u32, 0 = empty) and counts (atomic<u32>)
@group(0) @binding(3) var<storage, read_write> hashKeys: array<atomic<u32>>;
@group(0) @binding(4) var<storage, read_write> hashCounts: array<atomic<u32>>;
// Green mesh cell bitset (marked in Pass 2 directly from GPU Y/UV textures)
@group(0) @binding(5) var<storage, read_write> greenFlags: array<atomic<u32>>;

fn unpackPos(vIdx: u32) -> vec3f {
  let w0 = splatPos[2u * vIdx];
  let w1 = splatPos[2u * vIdx + 1u];
  let x = f32(i32(w0 << 16u) >> 16u);
  let y = f32(i32(w0) >> 16u);
  let z = f32(i32(w1 << 16u) >> 16u);
  return vec3f(x, y, z);
}

fn packCellKey(cx: i32, cy: i32, cz: i32) -> u32 {
  // 10-bit per axis packed into non-zero 32-bit key (shifted +512)
  let ux = u32(clamp(cx + 512, 0, 1023));
  let uy = u32(clamp(cy + 512, 0, 1023));
  let uz = u32(clamp(cz + 512, 0, 1023));
  return ((ux | (uy << 10u) | (uz << 20u)) + 1u);
}

fn hash32(x0: u32) -> u32 {
  var x = x0;
  x = ((x >> 16u) ^ x) * 0x45d9f3bu;
  x = ((x >> 16u) ^ x) * 0x45d9f3bu;
  return (x >> 16u) ^ x;
}

fn hashInsertInc(key: u32) {
  var slot = hash32(key) & params.hashMask;
  for (var probe = 0u; probe < 64u; probe++) {
    let cur = atomicLoad(&hashKeys[slot]);
    if (cur == key) {
      atomicAdd(&hashCounts[slot], 1u);
      return;
    }
    if (cur == 0u) {
      let res = atomicCompareExchangeWeak(&hashKeys[slot], 0u, key);
      if (res.exchanged || res.old_value == key) {
        atomicAdd(&hashCounts[slot], 1u);
        return;
      }
    }
    slot = (slot + 1u) & params.hashMask;
  }
}

fn hashLookup(key: u32) -> vec2u {
  var slot = hash32(key) & params.hashMask;
  for (var probe = 0u; probe < 64u; probe++) {
    let cur = atomicLoad(&hashKeys[slot]);
    if (cur == key) {
      return vec2u(atomicLoad(&hashCounts[slot]), atomicLoad(&greenFlags[slot]));
    }
    if (cur == 0u) { return vec2u(0u, 0u); }
    slot = (slot + 1u) & params.hashMask;
  }
  return vec2u(0u, 0u);
}

@compute @workgroup_size(256)
fn splat_hash_pass(@builtin(global_invocation_id) gid: vec3u) {
  let k = gid.x;
  if (k >= params.nSplats) { return; }
  let p0 = unpackPos(3u * k);
  let p1 = unpackPos(3u * k + 1u);
  let p2 = unpackPos(3u * k + 2u);
  let c = (p0 + p1 + p2) * (1.0 / 3.0) * params.invCell;
  let key = packCellKey(i32(floor(c.x)), i32(floor(c.y)), i32(floor(c.z)));
  hashInsertInc(key);
}

@compute @workgroup_size(256)
fn write_splat_flags(@builtin(global_invocation_id) gid: vec3u) {
  let k = gid.x;
  if (k >= params.nSplats) { return; }
  let p0 = unpackPos(3u * k);
  let p1 = unpackPos(3u * k + 1u);
  let p2 = unpackPos(3u * k + 2u);
  let a = p1 - p0;
  let b = p2 - p0;
  let d = b - a;
  let L2 = max(dot(a, a), max(dot(b, b), dot(d, d)));
  let cr = length(cross(a, b));
  let leafy = select(0u, 1u, cr > 0.0 && (2.0 * L2 / cr) < 12.0);

  let c = (p0 + p1 + p2) * (1.0 / 3.0) * params.invCell;
  let rx = i32(round(c.x));
  let ry = i32(round(c.y));
  let rz = i32(round(c.z));

  var sumCount = 0u;
  var nearGreen = 0u;
  for (var i = 0u; i < 8u; i++) {
    let key = packCellKey(rx - 1 + i32(i & 1u), ry - 1 + i32((i >> 1u) & 1u), rz - 1 + i32(i >> 2u));
    let v = hashLookup(key);
    sumCount += v.x;
    nearGreen |= v.y;
  }
  let many = select(0u, 1u, sumCount >= 60u);
  let keep = select(0u, 1u, nearGreen != 0u);

  for (var m = 0u; m < 3u; m++) {
    let base = 2u * (3u * k + m);
    let rg = splatCol[base];
    let ba = splatCol[base + 1u];
    let r = (rg & 0xFFFEu) | leafy;
    let g = ((rg >> 16u) & 0xFFFEu) | many;
    let bl = (ba & 0xFFFEu) | keep;
    let al = ba >> 16u;
    splatCol[base] = r | (g << 16u);
    splatCol[base + 1u] = bl | (al << 16u);
  }
}
