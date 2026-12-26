// WebGPU 版のビューア（gpu.html）の夜景（?light=night・dusk）の、地面や建物に入れるシェーダーの部品（WGSL の文字列）。
// gpuNightWGSL の o: night（窓に明かりをともすか。?windows=0 でないとき）、hdrNight（浮動小数点の画面か）、duskK（明かりの
// つき具合。夜景は 1）、gain（明かり全体の強さ。文字列）、windowsOn（窓の明かりの割合）、hours（時刻ごとの明かりの量）。
// 返すのは sky（空に足す文）、tower（towerGlow）、grade（nightGrade）、landmark（塔のライトアップの文）、add（nightAdd ほか）。
// どの値を使うか（?time= などの読み取り）は gpu-render.js の「見た目の設定」で決める
'use strict';
// ライトアップする塔: [緯度, 経度, 地面の楕円体高 [m], 高さ [m], 根元の半分の幅 [m], 上の半分の幅 [m], 色]。
// 東京タワーは夜、下から橙の光で照らす（ランドマークライト）。塔の形（下が広く上が細い）に入る面を光らせる
// 地面の楕円体高は、メッシュの地面を拾って測った値（海の高さ 18 m + ジオイド高 38 m ほど。前は 20 m で、35 m 高く
// 見積もっていた。上ほど細くする幅がずれて、展望台より上が照らされなかった）
const LANDMARKS = [[35.658581, 139.745433, 56, 333, 48, 4, [1.0, 0.33, 0.06]]];
function gpuNightWGSL(o) {
  const { night: NIGHT, hdrNight: HDR_NIGHT, duskK: DUSK_K, gain: NIGHT_GAIN, windowsOn: WINDOWS_ON, hours: NIGHT_T } = o;
  const { RAD, ecef, norm } = GM;
  const f4 = x => x.toFixed(5);
  const v3w = a => `vec3f(${a.map(f4).join(', ')})`;
  // 夜の空とかすみ: 大気の表は、太陽の高さを -11.5° までしか持たないので、沈んだ太陽（-20°）でも薄明の暖かい色の光が
  // 残る（空が茶色っぽい灰色になった）。夜は 2 割に落とし、紺色の夜空を足す
  const NIGHT_SKY_WGSL = !NIGHT ? '' : /* wgsl */`
    L *= ${f4(1 + (0.2 - 1) * DUSK_K)};
    L += (nightHaze() * 0.4 * exp(-max(dot(v, normalize(fr.cam0.xyz)), 0.0) * 12.0) + vec3f(0.01, 0.02, 0.05)) * ${f4(DUSK_K)};`;   // 地平線の光と紺色の夜空
  // 塔の上のほう（メインデッキより上。Flyover のメッシュは細い鉄骨をほとんど拾えず、展望台のかけらしかない）は、塔の形を
  // 式で置いて光らせる: 視線（カメラから rel [m] の所まで）が塔の軸にいちばん近づく点が、その高さの塔の幅の中にあり、
  // rel より手前なら、橙の光を足す（線形の値）。鉄骨のすき間から向こうが透けるので、半分ほどの濃さに、10 m ごとの横の
  // 梁と、×の筋かいの模様をつける
  const TOWER_WGSL = !NIGHT ? 'fn towerGlow(rel: vec3f) -> vec3f { return vec3f(0.0); }' : /* wgsl */`
  fn towerGlow(rel: vec3f) -> vec3f {
    var o = vec3f(0.0);
    let D = normalize(rel);
    let maxT = length(rel);
  ${LANDMARKS.map(([lat, lon, h0, ht, w0, w1, col]) => {
    const base = ecef(lat * RAD, lon * RAD, h0), up = norm(base);
    return `  {
      let U = ${v3w(up)};
      let w = fr.camPos.xyz - ${v3w(base)};
      let b = dot(D, U);
      let den = max(1.0 - b * b, 1e-4);
      let dd = dot(D, w);
      let e = dot(U, w);
      let t = (b * e - dd) / den;
      let sh = (e - b * dd) / den;
      if (t > 0.0 && t < maxT - 4.0 && sh > 100.0 && sh < ${f4(ht)}) {
        let q = w + D * t - U * sh;
        let r = length(q);
        let hw = mix(${f4(w0)}, ${f4(w1)}, pow(sh / ${f4(ht)}, 0.55)) * 0.85;
        let core = 1.0 - smoothstep(hw * 0.6, hw, r);
        let beam = 0.6 + 0.4 * smoothstep(0.75, 0.9, fract(sh / 10.0));
        let brace = 0.7 + 0.3 * smoothstep(0.8, 0.95, abs(fract((sh + r * 2.0) / 10.0) * 2.0 - 1.0));
        let fade = smoothstep(110.0, 135.0, sh) * (1.0 - smoothstep(${f4(ht - 8)}, ${f4(ht)}, sh));
        o += ${v3w(col)} * core * beam * brace * fade * 0.18;
      }
    }`;
  }).join('\n')}
    return o;
  }
  `;
  // GTA6 のプレイ映像の夜景では、空と影は青みのある黒（画面の値で 3, 5, 7 / 255 ほど）。ここでは画面の値（sRGB）の暗い所に
  // 紺色を少し足す（0.1 より明るい所は変えない）
  const NIGHT_GRADE_WGSL = /* wgsl */`
  fn nightGrade(c: vec3f) -> vec3f {
    let y = dot(c, vec3f(0.2126, 0.7152, 0.0722));
    let k = 1.0 - smoothstep(0.02, 0.1, y);
    return c * mix(vec3f(1.0), vec3f(0.8, 0.95, 1.3), k) + vec3f(0.0, 0.006, 0.014) * k;
  }
  `;
  // 夜の明かり（線形の値で足す）。参考にしたのは、梅田の夜の写真の見え方:
  // - 遠くの光の粒: 窓が見分けられない遠さでは、壁や屋根にランダムな光の点（1〜2 画素）を散らす（sparkle）
  // - 窓: 壁（横向きの面）のうち、ガラスの地図が黒い所を光らせる。オフィスのように、階（高さ 3.8 m）ごとに壁に沿って
  //   8 m ずつ横一列でつく。ビル（30 m 角の区画）ごとに、つく割合と色（白い LED か、ホテルや住まいの暖かい白）を変える。
  //   1.6 m ごとに明るさのむらを付け、写真の窓の模様も少し残す
  // 道路の街灯の照り返しは足さない（道路と屋根・川・公園を見分けられず、川原や屋根まで橙色になる）
  // どれも地球の座標で決めるので、タイルやズームが変わっても同じ所は同じ
  const LANDMARK_WGSL = LANDMARKS.map(([lat, lon, h0, ht, w0, w1, col]) => {
    const base = ecef(lat * RAD, lon * RAD, h0), up = norm(base);
    return /* wgsl */`
    {
      let d = world - ${v3w(base)};
      let th = dot(d, ${v3w(up)});
      let tr = length(d - ${v3w(up)} * th);
      let hw = mix(${f4(w0)}, ${f4(w1)}, pow(clamp(th / ${f4(ht)}, 0.0, 1.0), 0.55)) + 3.0;
      let k = (1.0 - smoothstep(hw - 2.0, hw + 2.0, tr)) * smoothstep(15.0, 30.0, th) * (1.0 - smoothstep(${f4(ht - 3)}, ${f4(ht + 5)}, th));
      win += ${v3w(col)} * k * (0.25 + 0.25 * smoothstep(0.0, ${f4(ht * 0.45)}, th));
    }`;
  }).join('');
  const NIGHT_WGSL = !NIGHT ? 'fn nightAdd(c: vec3f, photo: vec3f, gloss: f32, n: vec3f, rel: vec3f, hg: f32, road: vec4f, area: vec4f, local: vec3f, hasRoad: bool) -> vec3f { return c; }' : /* wgsl */`
  // 区画ごとの乱数（0〜1）。整数の掛け算と xor で混ぜる（sin を使うものより軽い）
  fn nightHash(p: vec3f) -> f32 {
    var v = bitcast<vec3u>(vec3i(floor(p))) * 1664525u + 1013904223u;
    v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
    v ^= v >> vec3u(16u);
    v.x += v.y * v.z;
    return f32(v.x >> 8u) / 16777216.0;
  }
  // 遠くの光の粒の 1 段: 面の上の 2 次元の位置 q を c [m] 角の区画に分け、区画に 1 つまで光の点を置く。
  // jx・jy は画面で 1 画素右・下へ動いたときの q の変化。点の大きさは画面の上で決める（いつも 1 画素ほど）。遠くの斜めの面では
  // 1 画素が奥行きの向きに長く伸びるので、世界の長さで決めると横に大きな粒になる。点の数は 1 区画あたり c² / area。
  // 明かり 1 つの光の量は決まっているので、点の明るさは 1 画素の面積 px で割る（2.5 倍までに抑える。遠くで区画が大きくなっても
  // 点が明るくなりすぎず、遠くの明かりは弱く小さく見える）。明るさは少数の明るい点と多くの暗い点に散らし、
  // 40 m 角の区画（街区）ごとに明かりの多い所と少ない所を作る（均一に見えないように）。
  // street なら道路の街灯（ナトリウム灯の橙の割合が orange、残りは白い LED）、そうでなければ窓（暖かい白が多い）
  fn sparkle(q: vec2f, c: f32, jx: vec2f, jy: vec2f, px: f32, area: f32, mean: f32, street: bool, orange: f32) -> vec3f {
    let cell = floor(q / c);
    let r = nightHash(vec3f(cell, c));
    let blk = nightHash(vec3f(floor(q / 40.0), 3.0));
    let dens = 0.2 + 1.6 * blk * blk;                      // 街区ごとの明かりの多さ（平均 0.73）
    let k = c * c / area * dens;
    if (r >= k) { return vec3f(0.0); }
    let r2 = nightHash(vec3f(cell, c + 7.0));
    let r3 = nightHash(vec3f(cell, c + 13.0));
    let center = (cell + 0.25 + 0.5 * vec2f(r2, r3)) * c;
    let d = q - center;
    // 面の上のずれ d を画面の画素に直す（jx・jy の行列の逆）
    let det = jx.x * jy.y - jy.x * jx.y;
    let pix = vec2f(jy.y * d.x - jy.x * d.y, jx.x * d.y - jx.y * d.x) / select(det, 1e-6, abs(det) < 1e-6);
    let dotk = 1.0 - smoothstep(0.3, 0.85, length(pix));
    var col: vec3f;
    if (street) {
      col = select(mix(vec3f(0.95, 0.96, 1.0), vec3f(1.0, 0.86, 0.64), fract(r2 * 7.0)), vec3f(1.0, 0.55, 0.2), r2 < orange);   // 白は昼白色〜温白色
      if (orange < -2.5) { col = vec3f(1.0, 0.06, 0.03); }                                           // 車の尾灯（赤）
      else if (orange < -1.5) { col = vec3f(1.0, 0.95, 0.85); }                                      // 車の前照灯（白）
      else if (orange < 0.0) { col = select(vec3f(1.0, 0.95, 0.85), vec3f(1.0, 0.06, 0.03), r2 < 0.5); }   // どちらか
      else if (r3 > 0.97) { col = select(vec3f(0.3, 0.5, 1.0), vec3f(1.0, 0.25, 0.7), r2 > 0.5); }   // たまにネオンの青や赤紫
    } else {
      col = vec3f(1.0, 0.84, 0.6);                                                   // 暖かい白（多い）
      if (r2 > 0.45) { col = vec3f(1.0, 0.7, 0.4); }                                 // 琥珀
      if (r2 > 0.75) { col = vec3f(0.97, 0.95, 0.9); }                               // 白
      if (r2 > 0.92) { col = vec3f(1.0, 0.55, 0.25); }                               // 電球色
    }
    let flux = mean * area * max(k, 1.0) / dens * (0.5 + 0.5 * dens);
    let w = 0.2 + 3.2 * r3 * r3 * r3;                       // 明るさのばらつき（平均 1。たまに明るい点）
    return col * dotk * w * min(flux / px, 2.5);
  }
  // 2 つの大きさの段をなめらかに混ぜる（ズームで点が急に入れ替わらないように）。区画は 1 画素の 2.5 倍ほどの 2 のべき乗
  fn sparkles(q: vec2f, jx: vec2f, jy: vec2f, area: f32, mean: f32, street: bool, orange: f32) -> vec3f {
    let px = max(abs(jx.x * jy.y - jy.x * jx.y), 1e-4);    // 1 画素の面上の面積 [m²]
    let lv = log2(max(sqrt(px) * 2.5, 2.0));
    let l0 = floor(lv);
    return mix(sparkle(q, exp2(l0), jx, jy, px, area, mean, street, orange),
               sparkle(q, exp2(l0 + 1.0), jx, jy, px, area, mean, street, orange), lv - l0);
  }
  // ネオンの色（k の整数部で 7 色を選ぶ）と、ライトアップの淡い色
  fn neonColor(k: f32) -> vec3f {
    let i = u32(floor(k)) % 7u;
    var cols = array<vec3f, 7>(vec3f(1.0, 0.15, 0.35), vec3f(0.2, 0.45, 1.0), vec3f(0.2, 0.9, 1.0), vec3f(0.3, 1.0, 0.4),
                               vec3f(1.0, 0.85, 0.2), vec3f(0.7, 0.3, 1.0), vec3f(1.0, 0.95, 0.9));
    return cols[i];
  }
  fn neonColorSoft(k: f32) -> vec3f {
    let i = u32(floor(k * 5.0)) % 5u;
    var cols = array<vec3f, 5>(vec3f(1.0, 0.97, 0.92), vec3f(0.55, 0.75, 1.0), vec3f(0.8, 0.55, 1.0), vec3f(0.5, 1.0, 0.75), vec3f(1.0, 0.75, 0.45));
    return cols[i];
  }
  // ---- 街灯（osm.py の lamps。いちばん近い街灯までのずれの画像）。位置はサーバーが道路の線から決めるので、どのズームでも同じ所にある
  const LAMP_H = 6.5;            // 灯具の高さ [m]
  const LAMP_REACH = 16.0;       // 光が届く長さ [m]（osm.py と同じ）
  // local の真上から見ていちばん近い街灯までの、東と北へのずれ [m] と、種類（1 白・細い道、2 橙・細い道、3 白・太い道、
  // 4 橙・太い道、5 白・橋、6 橙・橋、0 なし）。deck は、その点が橋や高架の範囲か（0〜1）。橋の街灯は橋の上だけ、地上の街灯は
  // 地上だけを照らす（分けないと、橋の街灯の光が下の水面に落ちた）。画像は補間せず、画素の真ん中から測り直す（補間すると、街灯と街灯の境が街灯のある所に見える）
  fn lampAt(local: vec3f, deck: f32) -> vec3f {
    let d = local - u.off.xyz;
    let wide = u.p.z + 48.0;     // 画像はタイルより 24 m ずつ外まで（osm.py の LAMP_MARGIN）
    let uv = vec2f(0.5 + dot(d, u.east.xyz) / wide, 0.5 - dot(d, u.north.xyz) / wide);
    let size = f32(textureDimensions(lampTex).y);   // 右半分は建物（houseAt）
    let px = clamp(floor(uv * size), vec2f(0.0), vec2f(size - 1.0));
    let t = textureLoad(lampTex, vec2i(px), 0);
    let o = (t.xy * 2.0 - 1.0) * LAMP_REACH + ((px + 0.5) / size - uv) * wide;
    let kind = round(t.z * 255.0 / 40.0);
    return vec3f(o.x, -o.y, select(0.0, kind, (kind > 4.5) == (deck > 0.5)));
  }
  // その面のある建物（osm.py の houses の番号・種類・向き。0〜255 の値のまま。青が 0 なら建物なし）。壁は輪郭の線の上にあり、隣の
  // 建物を拾いやすいので、面の向き n の反対（建物の内側）へ into [m] 入った所を見る。青は、輪郭の内側なら 128 が足してある
  fn houseAt(local: vec3f, n: vec3f, into: f32) -> vec3f {
    let d = local - u.off.xyz;
    let ne = vec2f(dot(n, u.east.xyz), dot(n, u.north.xyz));
    let q = vec2f(dot(d, u.east.xyz), dot(d, u.north.xyz)) - ne / max(length(ne), 0.01) * into;
    let size = f32(textureDimensions(lampTex).y);
    let px = clamp(floor(vec2f(0.5 + q.x / (u.p.z + 48.0), 0.5 - q.y / (u.p.z + 48.0)) * size), vec2f(0.0), vec2f(size - 1.0));
    return round(textureLoad(lampTex, vec2i(px) + vec2i(i32(size), 0), 0).rgb * 255.0);
  }
  fn lampColor(kind: f32) -> vec3f {
    // 白い LED は、細い道の防犯灯が白、幹線は暖かい白（2023 年の東京の空撮から）
    return select(select(vec3f(1.0, 0.97, 0.9), vec3f(1.0, 0.87, 0.66), kind > 2.5), vec3f(1.0, 0.55, 0.2), kind > 0.5 && kind % 2.0 < 0.5);
  }
  // 街灯の下からの高さ。水平な面は、道路や歩道とみなして 0 にする（地面の高さは坂の街で 8 m ほどずれるので。高い屋根は除く）
  fn lampBase(hg: f32, upness: f32) -> f32 {
    return max(hg, 0.0) * mix(1.0, smoothstep(5.0, 11.0, hg), smoothstep(0.7, 0.9, upness));
  }
  // 街灯の光が面（向き n、反射の色 alb）に当たった色。下向きの灯具なので、灯具より上はほとんど照らさない。soft は、面の向きが
  // あてにならない木のスプラット（1 で向きによらない）
  fn lampLight(local: vec3f, n: vec3f, hb: f32, alb: vec3f, soft: f32, deck: f32) -> vec3f {
    let q = lampAt(local, deck);
    if (q.z < 0.5) { return vec3f(0.0); }
    let up = cross(u.east.xyz, u.north.xyz);
    let dh = LAMP_H - hb;
    let l = u.east.xyz * q.x + u.north.xyz * q.y + up * dh;
    let h2 = dot(q.xy, q.xy);
    let r2 = h2 + dh * dh + 0.5;
    let r = sqrt(r2);
    let e = mix(max(dot(n, l) / r, 0.0), 0.5, soft) * LAMP_H * LAMP_H / max(r2, 16.0);   // 灯具のすぐ近く（アーケードの屋根など）が白く飛ばないよう 4 m で頭打ち
    let edge = max(1.0 - h2 / (LAMP_REACH * LAMP_REACH), 0.0);
    return alb * lampColor(q.z) * e * edge * edge * mix(0.04, 1.0, smoothstep(-0.15, 0.35, dh / r)) * select(1.5, 2.2, q.z > 2.5);
  }
  // 灯具そのもの: 視線が灯具の高さの面を通る所で、いちばん近い街灯の灯具までの距離を測る。面の高さより低い所を見ている視線は、
  // 必ず灯具の高さを通ってから当たるので、建物との前後もこれで合う。pa は 1 画素の角度
  fn lampHead(local: vec3f, rel: vec3f, hb: f32, pa: f32, deck: f32) -> vec3f {
    let up = cross(u.east.xyz, u.north.xyz);
    let dist = length(rel);
    let v = rel / dist;
    let down = -dot(v, up);
    // 橋の上は路面のすぐ上（1 m）に描く（高さ 6.5 m では、橋の外の水面を見ている視線が灯具を通り、橋の上かどうか分からず欠ける）
    let dh = select(LAMP_H - hb, 1.0, deck > 0.5);
    if (down < 0.05 || dh <= 0.0) { return vec3f(0.0); }
    let t = dh / down;
    if (t >= dist - 1.0) { return vec3f(0.0); }
    let q = lampAt(local - v * t, deck);
    if (q.z < 0.5) { return vec3f(0.0); }
    let o = u.east.xyz * q.x + u.north.xyz * q.y;
    let d = length(o - v * dot(o, v));
    let r = max(0.17, 1.9 * pa * (dist - t));
    return lampColor(q.z) * (1.0 - smoothstep(0.6 * r, r, d)) * smoothstep(0.05, 0.12, down);
  }
  // 写真をぼかして引く（lod はミップマップの段。看板を見分けるため）
  fn photoLod(lod: f32) -> vec3f {
    if (shMode == 2u) {
      let y = textureSampleLevel(tex, samp, shUV, lod).r;
      let c = textureSampleLevel(uvTex, samp, shUV, max(lod - 1.0, 0.0)).rg - 128.0 / 255.0;
      return clamp(vec3f(y + 1.402 * c.y, y - 0.344136 * c.x - 0.714136 * c.y, y + 1.772 * c.x), vec3f(0.0), vec3f(1.0));
    }
    return textureSampleLevel(tex, samp, shUV, lod).rgb;
  }
  // まわりの明かりの照り返し（nightAdd を見よ）。alb は影を取り除いた反射の色（繁華街の道は、写真ではビルの影で真っ黒なことが多い）
  fn spillLight(local: vec3f, n: vec3f, hg: f32, photo: vec3f, alb: vec3f) -> vec3f {
    let rb = roadLod(local, 25.0);
    let ab = areaLod(local, 35.0);
    let spillCol = vec3f(1.0, 0.88, 0.72) * rb.x * 0.035 + vec3f(1.0, 0.72, 0.42) * (ab.y * 0.06 * ${f4(NIGHT_T.shop)}) + vec3f(1.0, 0.55, 0.2) * rb.z * 0.08
                 + vec3f(0.85, 0.9, 1.0) * (smoothstep(0.6, 1.0, ab.z) * 0.06 + smoothstep(0.5, 0.9, ab.w) * 0.12 * ${f4(NIGHT_T.stadium)});
    let shopCol = vec3f(1.0, 0.86, 0.68) * ab.y * ab.y * 0.32 * ${f4(NIGHT_T.shop)};
    // 屋上には、下の通りの光は届きにくい（同じに照らすと、街全体が灰色に見えて通りが目立たなかった）
    let roof = smoothstep(0.8, 0.95, dot(n, cross(u.east.xyz, u.north.xyz))) * smoothstep(4.0, 9.0, hg);
    return (1.0 - 0.75 * roof) * (pow(photo, vec3f(2.2)) * spillCol + alb * shopCol) * exp(-max(hg, 0.0) / 10.0) * 1.5;
  }
  // 看板らしい鮮やかな色か（0〜1）。れんがや茶色の壁（赤 > 緑 > 青で、鮮やかさが中くらい）、草木（緑 > 赤 > 青）は除き、
  // 空やガラスの色に近い青は、より鮮やかなときだけ
  fn signColor(c: vec3f) -> f32 {
    let mx = max(c.r, max(c.g, c.b));
    let sat = (mx - min(c.r, min(c.g, c.b))) / max(mx, 0.02);
    let brown = step(c.g, c.r) * step(c.b, c.g) * (1.0 - smoothstep(0.62, 0.8, sat))
              * (1.0 - smoothstep(0.68, 0.8, c.g / max(c.r, 0.02)) * smoothstep(0.45, 0.6, mx));   // 明るい黄色は看板
    let leaf = smoothstep(0.0, 0.04, c.g - c.r) * smoothstep(0.0, 0.04, c.r - c.b);
    let blue = smoothstep(0.0, 0.06, c.b - max(c.r, c.g));
    // 日なたの看板は白っぽく写って鮮やかさが下がるので、明るい色ほどゆるめる（渋谷の看板の緑は 0.34、黄色は 0.25 だった）
    let lo = mix(0.38, 0.19, smoothstep(0.75, 0.92, mx)) + 0.12 * blue;
    return smoothstep(lo, lo + 0.16, sat) * smoothstep(0.06, 0.14, mx) * (1.0 - brown) * (1.0 - leaf);
  }
  // 壁の明かりを分ける区画（乱数の種）: 階 fl と、壁に沿った幅 s [m] の区画。地図に建物がなければ、地球の座標の s [m] 角
  fn nightCell(house: bool, fl: f32, wx: f32, e: f32, nn: f32, s: f32, wallId: f32) -> vec3f {
    return select(vec3f(fl, floor(e / s), floor(nn / s)), vec3f(fl, floor(wx / s), wallId), house);
  }
  // c: 夜の光で描き直した色（線形）、photo: 写真の色（sRGB）、rel: カメラからの位置、hg: タイルの地面からの高さ [m]。
  // road・hasRoad: 道路の画像（roadAt）。線形の値で返す
  // 強い光源の芯だけを白へ寄せる（ハイライト脱彩）。周囲のブルームに彩度を残しつつ実写カメラらしい白飛びにする
  fn nightDesat(c: vec3f) -> vec3f {
    let y = dot(c, vec3f(0.2126, 0.7152, 0.0722));
    return mix(c, vec3f(y), smoothstep(1.2, 4.5, y) * 0.65);
  }
  fn nightAdd(c: vec3f, photo: vec3f, gloss: f32, n: vec3f, rel: vec3f, hg: f32, road: vec4f, area: vec4f, local: vec3f, hasRoad: bool) -> vec3f {
    // 位置は 20 km ごとの区切りの点から測り、その点の東・北・上に分ける（区切りの中では、地球の丸みで傾くのは 0.2° まで）
    let up = fr.nup.xyz;
    let p = rel + fr.ngrid.xyz;
    let upness = abs(dot(n, up));
    let east = normalize(cross(vec3f(0.0, 0.0, 1.0), up));
    let north = cross(up, east);
    let e = dot(p, east);
    let nn = dot(p, north);
    let hh = dot(p, up);
    let lum = dot(photo * photo, vec3f(0.2126, 0.7152, 0.0722));   // 線形の明るさのおおよそ
    // 窓の格子: 階の間の暗い帯（階の高さの 3 割）と、1.5 m ごとの窓枠。遠くで細かすぎるときは平均（0.55）に
    // （画面上の変化の量 fwidth は条件分岐の外で求める決まり）
    let side = normalize(cross(up, n));
    let dpx = dpdx(p);                // 1 画素右・下へ動いたときの位置の変化（光の粒の大きさを画面で決める）
    let dpy = dpdy(p);
    // 建物（地図の輪郭から）: 番号 hid、広さの段 hsize、壁に沿った軸 ax。面の向き side から位置を測ると、測る点が 20 km 先まで
    // 離れているので、三角形ごとの 0.1° の違いで窓の列が何 m もずれた。地図の輪郭の向きなら、1 棟の中で変わらない。
    // 輪郭と 32° より離れた壁（丸い建物など）と、地図に建物のない所は、今までどおり面の向きから
    let hs = houseAt(local, n, 2.5);
    let hang = (hs.z % 128.0 - 1.0) / 126.0 * 1.5707963;
    let axU = east * cos(hang) + north * sin(hang);
    let axV = north * cos(hang) - east * sin(hang);
    let alongU = abs(dot(side, axU)) >= abs(dot(side, axV));
    let house = hs.z > 0.5 && hasRoad && max(abs(dot(side, axU)), abs(dot(side, axV))) > 0.85;
    let ax = select(side, select(axV, axU, alongU), house);
    let hid = hs.x + 256.0 * floor(hs.y / 40.0);
    let hsize = floor(hs.y / 5.0) % 8.0;
    let wallId = hid + 2048.0 * (select(0.0, 1.0, alongU) + 2.0 * step(0.0, dot(n, select(axU, axV, alongU))));
    let wx = dot(p, ax);
    let gx = wx / 1.5;
    let gw = (abs(dot(dpx, ax)) + abs(dot(dpy, ax))) / 1.5;      // 1 画素で窓の列が何列進むか
    let gy = hh / 3.8;
    let blur = smoothstep(0.15, 0.5, max(gw, fwidth(gy)));
    let fp = length(fwidth(p));       // 1 画素が何 m か
    let pa = length(dpdx(normalize(rel)));          // 1 画素の角度
    let texW = shUV * vec2f(textureDimensions(tex));
    let texPx = max(length(dpdx(texW)), length(dpdy(texW)));   // 1 画素が写真の何画素か
    // 街の明るさ（道路の画像のアルファ。NASA の Black Marble、約 500 m 刻み）。0: 山・海・田畑、1: 街の中心。都市の中は
    // 衛星の画像が白く飽和しているので差は出ないが、郊外や山あいの明かりを減らせる
    let city = select(0.75, smoothstep(0.45, 0.98, road.w), hasRoad);
    let shop = smoothstep(0.3, 0.7, area.y);            // 商業地（店先とネオン）
    let jE = vec2f(dot(dpx, east), dot(dpx, north));    // 1 画素右・下へ動いたときの東・北の位置の変化
    let jN = vec2f(dot(dpy, east), dot(dpy, north));
    var add = vec3f(0.0);
    var win = vec3f(0.0);              // 窓の明かり（粒より目立たせるので、遠くでもあまり弱めない）
    // 遠くの光の粒（飛行機から見た夜景のように、窓が見分けられない遠さでは、街が細かい光の点の敷きつめに見える）。
    // 1 画素が 1.5〜5 m を超えると出てくる（近くでは窓の明かりだけ）。ガラスの地図で窓のある壁には置かない（窓の明かりを見せる）。面のいちばん向いている軸に沿って 2 次元の位置を取り、区画の大きさは
    // 1 画素の 2.5 倍ほどの 2 のべき乗（隣の段となめらかに混ぜて、ズームで点が急に入れ替わらないように）。草木（緑）と、
    // なめらかな水平の面（水面）には置かない
    let farK = smoothstep(1.5, 5.0, fp);
    // 窓（ガラスの地図が黒い所）。遠くではミップマップで窓と窓枠がならされて地図が明るめになるので、しきい値を上げる
    let glass = 1.0 - smoothstep(mix(0.1, 0.3, blur), mix(0.35, 0.6, blur), gloss);
    // 窓が少しでもある所には光の粒を置かない（窓の明かりを見せる）
    let noWin = 1.0 - smoothstep(0.02, 0.15, glass);
    let veg = smoothstep(0.02, 0.08, photo.g - max(photo.r, photo.b));
    if (farK > 0.0) {
      let ae = abs(dot(n, east));
      let an = abs(dot(n, north));
      // 壁: 窓の明かり（150 m² に 1 つ）。面の向いている水平の軸に沿って位置を取る
      let wallK = 1.0 - smoothstep(0.3, 0.6, upness);
      if (wallK > 0.0) {
        let ax = select(north, east, an >= ae);
        let q = vec2f(dot(p, ax), hh);
        add += sparkles(q, vec2f(dot(dpx, ax), dot(dpx, up)), vec2f(dot(dpy, ax), dot(dpy, up)), 450.0, 0.08 * mix(0.15, 1.2, city) * ${f4((NIGHT_T.office + NIGHT_T.home) / 2)}, false, 0.0)
               * wallK * farK * noWin;
      }
    }
    // 道路の街灯。街灯は近くからでも見えるので、1 画素が 0.2〜0.6 m より遠い所から出す。点（90 m² に 1 つ）と、路面の
    // ごく弱い橙の照り返し。屋根には置かない
    // - 道路の画像（OpenStreetMap。road.x が道路で、太い道ほど明るい。road.y が高架）があれば、上から見て道路の上にある
    //   平らな面。高架でなければ地面の高さ（タイルの地面から 8 m まで。遠くでは、粗いタイルの地面の高さのずれを見込んで、
  //   1 画素の大きさの 2〜3 倍だけゆるめる）に限る（道路に接した屋根の縁に漏れないよう）
    // - なければ見当で: 地面の高さ（5 m まで）の平らな所で、草木（緑）と水面（なめらか＝ガラスの地図が黒く、写真が青か
    //   緑がかっている所。舗装もなめらかに出ることがあるが、灰色）を除く
    // 点の列（sparkles）と車の光は近くでは画素ほどの点になってしまうので、近くでは出さない（farDots）。路面の光と街灯は残す
    // （前は全部消していて、渋谷の高度 100 m では道が真っ暗だった）
    let farDots = smoothstep(0.2, 0.6, fp);
    let flatK = smoothstep(0.85, 0.95, upness);
    // 橋の下の水面（OpenStreetMap の水面で、高架の範囲にあり、海抜（タイルの中心のジオイド高 u.rc.w から）が 6〜10 m より
    // 低い所）。高架の道路の画像は上から見た範囲なので、そのままだと橋の下の水面に街灯と車の光が乗った
    let tUp = normalize(cross(u.east.xyz, u.north.xyz));
    let seaH = dot(local - u.off.xyz, tUp) - u.rc.w;
    let underBridge = smoothstep(0.3, 0.7, area.x) * smoothstep(0.2, 0.5, road.y) * (1.0 - smoothstep(6.0, 10.0, seaH));
    var streetK: f32;
    var bright = 1.0;
    var major = 0.5;
    if (hasRoad) {
      streetK = flatK * smoothstep(0.05, 0.25, road.x) * max(1.0 - smoothstep(6.0 + 2.0 * fp, 10.0 + 3.0 * fp, hg), smoothstep(0.3, 0.6, road.y));
      bright = 0.5 + road.x;
      major = smoothstep(0.78, 0.86, road.x);
      // 街の明るさが低い所（郊外、山あい）の街灯は減らす。細い道はほとんど消し、幹線は半分ほど残す
      streetK *= mix(mix(0.05, 0.45, major), 1.0, city) * (1.0 - underBridge);
    } else {
      let tint = max(photo.g, photo.b) - photo.r;
      let water = (1.0 - smoothstep(0.15, 0.35, gloss)) * smoothstep(0.0, 0.04, tint);
      streetK = flatK * (1.0 - smoothstep(4.0, 8.0, hg)) * (1.0 - veg) * (1.0 - water);
    }
    // 道路の向き（osm.py の direction）。2 倍の角度から向き θ（画像の座標。下が南）に戻す。交差点などで向きが混ざって
    // 長さが短い所と、画像のない所（向きなし）は dirOk が 0。rightW は θ の向きに進んで右、latv は横切る位置（右の端が 1。
    // 車が左側を走る国は左右を逆にしてある）、hw は幅の半分 [m]（道路の画像の種類の明るさから。osm.py の ROADS の幅）
    let dv = textureSampleLevel(dirTex, samp, tileUV(local), blurLod(fp));   // 近くはいちばん細かい段（道路の端の位置がぼけないよう）
    let c2s2 = dv.xy * 2.0 - 1.0;
    let dirOk = smoothstep(0.35, 0.7, length(c2s2));
    var th = atan2(c2s2.y, c2s2.x) * 0.5;
    if (th <= -0.7854) { th += 3.14159265; }   // -45°〜135°（osm.py と同じ。切れ目を斜めに）
    let dW = east * cos(th) - north * sin(th);
    let rightW = cross(dW, up);
    let latv = dv.z * 2.0 - 1.0;
    let rx = road.x * 255.0;
    let hw = 0.5 * select(select(select(select(mix(4.0, 6.0, clamp((rx - 100.0) / 60.0, 0.0, 1.0)),
                                               mix(6.0, 9.0, (rx - 160.0) / 30.0), rx > 160.0),
                                        mix(9.0, 12.0, (rx - 190.0) / 25.0), rx > 190.0),
                                 mix(12.0, 16.0, (rx - 215.0) / 25.0), rx > 215.0),
                          mix(16.0, 21.0, (rx - 240.0) / 15.0), rx > 240.0);
    if (streetK > 0.0) {
      // 路面の照り返し（空撮では、幹線は点の連なりだけでなく、路面が照らされた帯にも見える）と、街灯の点
      let jxS = vec2f(dot(dpx, east), dot(dpx, north));
      let jyS = vec2f(dot(dpy, east), dot(dpy, north));
      // 色は、その道の街灯と同じ（橙は道路 1 本ずっと続く）
      let lk = lampAt(local, road.y).z;
      let lit = select(1.0 + 2.0 * step(0.5, major), lk, lk > 0.5);
      let orange = select(0.0, 1.0, lit % 2.0 < 0.5);
      // 街灯の 1 本ずつの光（lampLight）が見える近さでは弱く
      let glow = lampColor(lit) * mix(mix(0.004, 0.01, major), mix(0.03, 0.1, major), smoothstep(1.0, 5.0, fp));
      // 街灯の列（下の lampLight・lampHead）が見える近さでは、まばらな点（sparkles）を減らす
      let rowK = 1.0 - smoothstep(2.0, 6.0, fp);
      let roadGlowF = 1.0 + 0.8 * pow(1.0 - max(dot(-normalize(rel), n), 0.0), 3.0);
      add += (sparkles(vec2f(e, nn), jxS, jyS, mix(70.0, 50.0, major), mix(0.18, 0.3, major) * (1.0 + 0.8 * shop), true, orange) * (1.0 - 0.9 * rowK) * farDots
              + glow * roadGlowF) * streetK * bright;
      // 高速道路・国道（いちばん明るい道路）には車の光。道路の向きの画像があれば、横切る位置の右の側は θ の向き、左の側は
      // 逆向きに流れる（車が左側を走る国は画像で左右を逆にしてある）。なければ、ぼかした道路の画像の傾き（道路の真ん中に
      // 向かう）に直角（真ん中の両側で傾きが逆なので、左右で逆向き）。カメラから遠ざかる車は赤い尾灯、近づく車は白い前照灯
      let cars = smoothstep(0.93, 0.98, road.x) * streetK * farDots * ${f4(NIGHT_T.traffic)};
      if (cars > 0.0) {
        var ax = vec3f(0.0);
        var cx = vec3f(0.0);
        var sgn = 1.0;
        if (dirOk > 0.5) {
          sgn = select(-1.0, 1.0, latv >= 0.0);
          ax = dW;
          cx = rightW;
        } else {
          let g = roadGrad(local);
          if (length(g) > 1e-3) {
            let gn = normalize(g);
            ax = east * -gn.y + north * gn.x;
            cx = east * gn.x + north * gn.y;
          }
        }
        if (length(ax) > 0.5) {
          let q = vec2f(dot(p, cx), dot(p, ax) - sgn * 14.0 * fr.ngrid.w);   // 時速 50 km ほど
          let away = dot(ax * sgn, rel) > 0.0;
          add += sparkles(q, vec2f(dot(dpx, cx), dot(dpx, ax)), vec2f(dot(dpy, cx), dot(dpy, ax)), 50.0, 0.5, true, select(-2.0, -3.0, away)) * cars * mix(1.0, 0.4, smoothstep(1.0, 4.0, fp))${HDR_NIGHT ? ' * 1.35' : ''};
          // 近〜中景: 進行方向前方のヘッドライト路面照射帯と後方の赤い尾灯照り返し
          let beamK = (1.0 - smoothstep(1.5, 5.0, fp)) * cars;
          if (beamK > 0.0) {
            let cellS = 26.0;
            let cid = floor(vec2f(q.x / 3.5, q.y / cellS));
            let ch0 = nightHash(vec3f(cid, 127.0));
            if (ch0 < 0.38) {
              let cy = (cid.y + 0.2 + 0.6 * nightHash(vec3f(cid, 131.0))) * cellS;
              let cx0 = (cid.x + 0.5) * 3.5;
              let dy = (q.y - cy) * sgn;   // 正が車の進行方向前方
              let dx = q.x - cx0;
              let headPool = exp(-(dx * dx) / 3.2 - max(dy - 5.5, 0.0) * max(dy - 5.5, 0.0) / 48.0) * smoothstep(-0.5, 2.5, dy) * (1.0 - smoothstep(14.0, 22.0, dy));
              let tailPool = exp(-(dx * dx) / 2.6 - (dy + 2.2) * (dy + 2.2) / 10.0) * smoothstep(0.5, -1.0, dy);
              let carF = 1.0 + 1.0 * pow(1.0 - max(dot(-normalize(rel), n), 0.0), 3.0);
              add += (vec3f(1.0, 0.94, 0.82) * headPool * 0.22 + vec3f(1.0, 0.12, 0.05) * tailPool * 0.14) * beamK * carF;
            }
          }
        }
      }
    }
    let alb = clamp(c / max(fr.lsky.xyz * (0.65 + 0.35 * dot(n, up)), vec3f(1e-4)), vec3f(0.03), vec3f(0.6));   // 影を取り除いた反射の色
    // 街灯: 灯具と、その光が当たった路面・歩道・壁（1 画素が 2〜6 m より近い所）。反射の色は、影を取り除いた写真の色。街の明るさが
    // 低い所（郊外、山あい）では弱める
    let lampK = (1.0 - smoothstep(2.0, 6.0, fp)) * mix(0.3, 1.0, smoothstep(0.0, 0.35, city)) * select(0.0, 1.0, hasRoad) * (1.0 - underBridge)
              * (1.0 - smoothstep(0.3, 0.7, area.x) * (1.0 - smoothstep(0.2, 0.5, road.y)));      // 水面には当てない
    if (lampK > 0.0) {
      let deck = road.y;
      let hb = select(lampBase(hg, upness), 0.0, deck > 0.5);
      // 橋や高架は、路面（水平な面）だけ。橋脚や桁の横の面では、路面の高さが分からず、灯具が縦の筋に伸びた
      let deckK = select(1.0, 0.8 * smoothstep(0.8, 0.95, upness), deck > 0.5);
      add += (lampLight(local, n, hb, alb, 0.0, deck) + lampHead(local, rel, hb, pa, deck) * ${HDR_NIGHT ? '3.0' : '2.2'}) * lampK * deckK;
    }
    // 港の埠頭・工場の構内・空港のエプロン（道路の画像の青）: 高い柱の投光器（ナトリウム灯の橙が多い）。地面の高さの平らな所を
    // 照らし、900 m² に 1 つほどの明るい点を置く。上空から見ると橙の塊になる
    let yard = select(0.0, road.z, hasRoad);
    let floodK = smoothstep(0.85, 0.95, upness) * smoothstep(0.1, 0.4, yard)
               * (1.0 - smoothstep(6.0 + 2.0 * fp, 10.0 + 3.0 * fp, hg)) * (1.0 - underBridge);
    if (floodK > 0.0) {
      add += (sparkles(vec2f(e, nn), vec2f(dot(dpx, east), dot(dpx, north)), vec2f(dot(dpy, east), dot(dpy, north)), 900.0, 0.15, true, 0.8) * farDots + vec3f(1.0, 0.52, 0.18) * 0.07) * floodK * yard;
    }

    // ---- 水面（OpenStreetMap の水面。高架（橋）を除く）
    // 詳しさの違うタイルの境では水面の高さが少し違い、縁から水面の下へ垂れた面がある。昼（waterLin）と同じく、水面の画像の
    // 内側で海抜 -1〜-2 m より低い所は、垂直の面も水面とする（夜の水面から漏れて、水面を横切る暗い線と、映り込みの切れ目になった）
    let stepW = smoothstep(0.6, 0.9, area.x) * (1.0 - smoothstep(-2.0, -1.0, seaH));
    // 高架（橋）の範囲は、海抜 6〜10 m より高い所（橋の桁）だけを除く（前は範囲ごと除いて、橋の真下の水面が水面にならず、
    // 水面を横切る帯になって映り込みも切れた）
    let water = smoothstep(0.3, 0.7, area.x) * (1.0 - smoothstep(0.2, 0.5, road.y) * smoothstep(6.0, 10.0, seaH)) * max(smoothstep(0.85, 0.95, upness), stepW)
              * (1.0 - smoothstep(4.0 + fp, 8.0 + 2.0 * fp, hg)) * select(0.0, 1.0, hasRoad);
    // ---- まわりの明かりの照り返し: 道路・投光器・商業地・駅・競技場の画像をぼかしたもの（25〜35 m）を明かりの地図にして、
    // 近くの面（地面と、低い所の壁）を照らす。写真の色を反射の強さとみなす。高いほど弱い（10 m で 1/e）
    add += spillLight(local, n, hg, photo, alb) * select(0.0, 1.0, hasRoad) * (1.0 - water) * (1.0 - underBridge);
    // ---- 水面に映る明かり: 水面の割合をアルファに入れて、描いたあとに画面の上で探す（gpu-reflect.js）
    waterMask = water;
    let wallA = 1.0 - smoothstep(0.3, 0.6, upness);
    // ---- 繁華街の店先とネオン（OpenStreetMap の商業地の壁）。地上 1 階（0.5〜4.5 m）は 8 m ごとに明るさと色を変えた店の明かり
    // （1 割はネオンの色）。3〜30 m の壁には、3 m x 4 m の区画の 8% に色の看板
    if (wallA * shop > 0.0) {
      let sx = wx;
      let blk = floor(vec2f(e, nn) / 97.0);
      // 店 1 軒: 地球の座標の 8 m 角（壁に沿った位置で分けると、三角形ごとの向きのわずかな違いで、三角形 1 枚ずつ色が変わった）
      let h1 = nightHash(vec3f(floor(e / 8.0), floor(nn / 8.0), 61.0));
      let band = smoothstep(0.3, 0.8, hg) * (1.0 - smoothstep(4.0, 4.8, hg));
      let sc = select(vec3f(1.0, 0.9, 0.75), neonColor(h1 * 70.0), h1 > 0.9);
      // 近くでは、店先の写真の模様（入口・ガラス・のぼり）が見えるように
      let front = mix(vec3f(0.25) + 1.6 * pow(photo, vec3f(2.2)), vec3f(1.0), smoothstep(0.3, 1.2, fp));
      add += sc * front * band * (0.3 + 0.7 * h1) * step(0.15, h1) * 0.5;
      let cs = vec2f(floor(sx / 3.0), floor(hg / 4.0));
      let h2 = nightHash(vec3f(cs + blk * 13.0, 71.0));
      if (h2 < 0.08 && hg > 3.0 && hg < 30.0) {
        let fx = fract(sx / 3.0);
        let fy = fract(hg / 4.0);
        let inner = smoothstep(0.05, 0.15, fx) * smoothstep(0.05, 0.15, 1.0 - fx) * smoothstep(0.1, 0.2, fy) * smoothstep(0.1, 0.2, 1.0 - fy);
        add += neonColor(h2 * 90.0) * inner * 0.6 * smoothstep(0.5, 1.5, fp);   // 近くは、写真の本物の看板（下）だけ
      }
      add *= mix(1.0, ${f4(NIGHT_T.shop)}, shop);
    }
    // ---- 駅と線路（OpenStreetMap の線路。青が 0.35 で線路、0.55 で操車場、1 で駅のまわり）。高架の線路もあるので 18 m まで。
    // 線路沿いはまばらな白い明かり、駅のホームは白く明るく照らす
    let railK = smoothstep(0.85, 0.95, upness) * smoothstep(0.25, 0.4, area.z)
              * (1.0 - smoothstep(18.0 + 2.0 * fp, 25.0 + 3.0 * fp, hg)) * (1.0 - water) * (1.0 - underBridge);
    if (railK > 0.0) {
      let station = smoothstep(0.7, 0.95, area.z);
      add += (sparkles(vec2f(e, nn) + 3.0, jE, jN, mix(150.0, 40.0, station), mix(0.06, 0.3, station), true, 0.0) * farDots
              + vec3f(0.9, 0.95, 1.0) * 0.06 * station) * railK;
    }
    // ---- 競技場と運動場の夜間照明（OpenStreetMap。競技場は 7 割、運動場は 3.5 割が点いている。300 m の区画ごと）
    let sp = area.w;
    let litS = step(nightHash(vec3f(floor(e / 300.0), floor(nn / 300.0), 83.0)), mix(0.35, 0.7, smoothstep(0.7, 0.95, sp)));
    // 光そのものではなく、白い照明で写真の色（芝の緑、土の色）を照らす
    // 色は半分ほど灰色に寄せ、強さを 0.9 に（人工芝やコートの青緑が、夜景の中で鮮やかに光りすぎた）
    let pl = pow(photo, vec3f(2.2));
    add += mix(vec3f(dot(pl, vec3f(0.2126, 0.7152, 0.0722))), pl, 0.5) * vec3f(1.0, 0.98, 0.94) * 0.9 * ${f4(NIGHT_T.stadium)} * smoothstep(0.85, 0.95, upness) * smoothstep(0.5, 0.6, sp) * litS
         * (1.0 - smoothstep(10.0 + 2.0 * fp, 16.0 + 3.0 * fp, hg));
    // ---- 高いビル（タイルの地面から 90 m 以上）の頂のライトアップ: 4 割のビル（50 m の区画ごと）の屋上を色の光で照らし、
    // 80 m より上の壁を下から淡く照らす（粗いタイルは地面の高さがずれやすいので、幅 1.3 km より大きいタイルには付けない）
    let ch = nightHash(vec3f(floor(e / 50.0), floor(nn / 50.0), 89.0));
    if (ch < 0.4 && u.p.z <= 1300.0) {
      let ccol = neonColorSoft(ch * 2.5);
      win += ccol * 0.04 * smoothstep(0.9, 0.97, upness) * smoothstep(85.0, 100.0, hg);
      win += ccol * 0.05 * wallA * smoothstep(80.0, 160.0, hg);
    }
    // ---- 橋のライトアップ: 高架の道路（30 m ほどにぼかした道路の画像の緑）が水面（同じくぼかした範囲の画像）の上を通る所の、
    // 海抜 6〜12 m より上の面（橋の塔・ケーブル・桁）を、暖かい白の投光で照らす。立っている面（塔とケーブル）を強く、路面は
    // 弱く。写真の色を反射の強さとして、少しだけ光そのものも足す（前は 600 m の区画ごとに色を変えて、長い橋の途中で色が
    // 変わり、強さ 1 では日なたの白い塔が白く飛んだ）
    let bridgeL = smoothstep(0.15, 0.4, roadLod(local, 30.0).y) * smoothstep(0.3, 0.7, areaLod(local, 30.0).x)
                * smoothstep(6.0, 12.0, seaH) * select(0.0, 1.0, hasRoad);
    if (bridgeL > 0.0) {
      let bcol = vec3f(1.0, 0.93, 0.82);
      win += (pow(photo, vec3f(2.2)) * 0.45 + 0.006) * bcol * bridgeL * mix(1.0, 0.3, smoothstep(0.85, 0.95, upness));
    }
    // ---- 航空障害灯: タイルの地面から 60 m より高い屋根に、40 m の区画の 6 割に 1 つ（15 m の区画の半分では、1 棟に 5〜15 個も
    // 並んだ）、赤い光の点を置き（区画の中の乱数の
    // 位置。そこが高い屋根でなければ出ない）、1.5 秒ほどでゆっくり明滅させる（区画ごとに時をずらす）。点の大きさは画面で
    // 決める（2 画素ほど。近くでは 1.5 m）。粗いタイル（幅 1.3 km より大きい）は地面の高さがずれやすいので付けない
    if (u.p.z <= 1300.0 && hg > 60.0 && upness > 0.85) {
      let ac = floor(vec2f(e, nn) / 40.0);
      if (nightHash(vec3f(ac, 97.0)) < 0.6) {
        let ctr = (ac + 0.2 + 0.6 * vec2f(nightHash(vec3f(ac, 101.0)), nightHash(vec3f(ac, 103.0)))) * 40.0;
        let dd = vec2f(e, nn) - ctr;
        let det = jE.x * jN.y - jN.x * jE.y;
        let pix = vec2f(jN.y * dd.x - jN.x * dd.y, jE.x * dd.y - jE.y * dd.x) / select(det, 1e-6, abs(det) < 1e-6);
        let dotk = max(1.0 - smoothstep(1.2, 2.2, length(pix)), 1.0 - smoothstep(1.0, 1.5, length(dd)));   // 2 画素か 1.5 m の大きいほう
        let ph = nightHash(vec3f(ac, 107.0));
        let blink = 0.25 + 0.75 * pow(0.5 + 0.5 * sin((fr.ngrid.w / 1.6 + ph) * 6.2832), 3.0);
        win += vec3f(1.0, 0.04, 0.02) * dotk * blink * ${HDR_NIGHT ? '4.8' : '4.0'};
      }
    }
    let wall = wallA;
    if (wall * glass > 0.0) {
      let fl = floor(gy);
      // ビル（つく割合と色をそろえる単位）: 地球の座標の 45 m 角の区画（前は 30 m）。面の向きで分けると、45° 向きの壁では
      // 三角形ごとに向きの丸めが隣へ跳び、三角形 1 枚ずつ明るさの違うパッチになったので、向きは使わない。
      // 地図に建物があれば、その 1 棟（12,000 m² より広い駅や工場は、さらに 60 m 角に分ける）
      let bld = select(vec3f(floor(e / 45.0), floor(nn / 45.0), 0.0),
                       vec3f(hid, select(-1.0, floor(e / 60.0) * 7.0 + floor(nn / 60.0), hsize > 6.5), 5.0), house);
      let b1 = nightHash(bld + vec3f(0.0, 0.0, 11.0));
      let b2 = nightHash(bld + vec3f(0.0, 0.0, 23.0));
      // 住まいか（電球色の窓）: 小さい建物はほとんど住まい、広い建物と繁華街はオフィスや店が多い
      let home = b2 < select(0.7, mix(0.97, 0.3, smoothstep(1.5, 6.0, hsize)) * mix(1.0, 0.7, shop), house);
      let run = nightCell(house, fl, wx, e, nn, 8.0, wallId);
      let r = nightHash(run);
      let r2 = nightHash(run + vec3f(17.0, 31.0, 7.0));
      let fine = nightHash(nightCell(house, fl, wx, e, nn, 1.6, wallId));
      // 窓 1 枚ずつ（窓枠 2 つ分の 3 m ごと。地図に建物がなければ 2.2 m）に消したり明るさを変えたりして、同じ明るさの大きな四角に見えないようにする
      let paneH = nightHash(nightCell(house, fl, wx, e, nn, select(2.2, 3.0, house), wallId) + vec3f(0.0, 0.0, 59.0));
      let paneMul = mix(select(mix(0.45, 1.25, paneH), select(0.06, mix(0.3, 1.3, paneH), paneH > 0.25), home), 1.0, blur);
      // 高層ビルの暗い機械室階（12〜17 階おきに 1 階分をほぼ消灯）と、1〜2 階の暖かいロビー
      let mechPeriod = 12.0 + floor(b1 * 6.0);
      let mechFl = floor(fl - 2.0) - mechPeriod * floor((fl - 2.0) / mechPeriod);
      let isMech = select(1.0, 0.04, hg > 25.0 && fl > 6.0 && mechFl < 0.5 && b2 >= 0.45);
      let lobby = smoothstep(0.5, 1.2, hg) * (1.0 - smoothstep(6.0, 8.5, hg));
      // 遠くで窓の格子がならされる（blur）と、壁が一様な灰色に見えるので、つく割合を 3 分の 1 ほどに減らして明るさを 2.5 倍にし、
      // 窓の明かりが点々と見えるようにする（光の量はほぼ同じ）
      // オフィスビル（home でない）はフロア単位の点灯傾向を混ぜ、残業フロアの横帯点灯を再現
      let flBias = select(mix(0.35, 1.85, nightHash(vec3f(bld.x, bld.y, fl + 41.0))), 1.0, home);
      let frac = clamp(${WINDOWS_ON.toFixed(3)} * (0.2 + 1.7 * b1 * b1) * flBias, 0.0, 0.95) * mix(1.0, 0.35, blur) * max(mix(0.3, 1.15, city), select(0.0, 0.9, house && hsize < 3.0)) * (1.0 + 0.9 * shop)   // 繁華街は、店や事務所の窓が多くつく
                 * select(${f4(NIGHT_T.office)}, ${f4(NIGHT_T.home)}, home);   // 時刻: オフィス（白い LED）と住まい（暖かい白）
      let on = select(0.012, (0.35 + 1.3 * r2 * r2) * (0.75 + 0.5 * fine), r < frac);   // ビルごとにつく割合、列ごとに明るさをばらつかせる
      let ct = nightHash(run + vec3f(31.0, 11.0, 19.0));
      var col = mix(vec3f(0.84, 0.92, 1.0), vec3f(1.0, 0.95, 0.86), ct);                // オフィス（昼光色〜温白色）
      if (home) {
        col = mix(vec3f(1.0, 0.68, 0.36), vec3f(1.0, 0.88, 0.66), ct);                  // 住まい・ホテル（電球色〜暖白）
        if (paneH > 0.97) { col = vec3f(0.55, 0.72, 1.0) * 0.55; }                      // まれにテレビやパソコンの青い光
      }
      col = mix(col, vec3f(1.0, 0.85, 0.64), lobby * 0.75);
      let fx = fract(gx);
      let fy = fract(gy);
      // 窓の上のブラインドや左右のカーテンで、光をところどころさえぎる（近くだけ）
      let blindH = mix(0.35, 0.88, nightHash(nightCell(house, fl, wx, e, nn, 3.0, wallId) + vec3f(0.0, 0.0, 73.0)));
      let curt = select(1.0, select(1.0, 0.35, abs(fx - 0.5) > 0.32), home && paneH < 0.45);
      let blind = mix((1.0 - 0.55 * smoothstep(blindH, blindH + 0.14, fy)) * curt, 1.0, blur);
      // 窓枠は、1 画素より細くなったらぼかす（途切れて、明るい窓に黒い点々が見えた）
      let grid = mix(smoothstep(0.03 - 0.5 * gw, 0.08 + 0.5 * gw, min(fx, 1.0 - fx)) * smoothstep(0.26, 0.32, fy)
                     * smoothstep(0.02, 0.06, 1.0 - fy), 0.55, blur) * blind;
      // 窓の奥の部屋（インテリアマッピング。Joost van Dongen, 2008 の考え方）。窓の奥に幅 4.5 m・高さ 1 階・奥行き 5 m の
      // 箱の部屋が並んでいるとして、視線が天井・床・横の壁・奥の壁のどれに当たるかで明るさを変える（照明のある天井が明るく、
      // 床は暗く、奥ほど暗い）。近くだけ（遠くで窓の格子がならされる所では平らな明かり）
      let v = normalize(rel);
      let vx0 = dot(v, ax);
      let vy0 = dot(v, up);
      let vx = select(vx0, 1e-4, abs(vx0) < 1e-4);
      let vy = select(vy0, 1e-4, abs(vy0) < 1e-4);
      let vz = max(-dot(v, n), 0.05);
      let ux = fract(wx / 4.5) * 4.5;
      let uy = fract(gy) * 3.8;
      let tx = select(-ux / vx, (4.5 - ux) / vx, vx > 0.0);
      let ty = select(-uy / vy, (3.8 - uy) / vy, vy > 0.0);
      let tz = 5.0 / vz;
      let tm = min(min(tx, ty), tz);
      let txRoom = ux + vx * tm;
      let strip = 0.72 + 0.55 * smoothstep(0.55, 0.9, abs(sin(txRoom * 2.1)));
      var face = 0.55;                                          // 横の壁
      if (tz <= tm) { face = 0.75; }                            // 奥の壁
      else if (ty <= tm) { face = select(0.28, 1.25 * strip, vy > 0.0); }  // 天井（ライン照明）か床（暗い）
      let room = face * (1.2 - 0.6 * clamp(tm * vz / 5.0, 0.0, 1.0));
      let photoTex = mix(0.65 + 0.55 * lum, 0.5 + 0.9 * lum, blur);
      let glassDet = pow(glass, mix(1.4, 1.0, blur));
      win = col * on * paneMul * isMech * wall * glassDet * grid * photoTex * 1.2 * mix(room * 1.3, 2.5, blur);
    }
    // ---- 小さな家の窓: 家の窓は、ガラスの地図にほとんど入っていない（高岡の住宅地は、窓を全部つけても真っ暗だった）。地図の
    // 建物が 600 m² より小さければ、2 階までの壁に、幅 1.7 m・高さ 1.1 m の窓を 3.6 m おきに置き、3 割を電球色に光らせる
    // （写真で暗く写っている所を窓とみなすと、軒下の影まで光って、ちぎれた形になった）。カーテン越しなので、真ん中がやや明るい
    if (house && hsize < 3.5) {
      let hk = (1.0 - smoothstep(0.1, 0.25, upness)) * (1.0 - smoothstep(0.5, 1.2, fp)) * (1.0 - smoothstep(0.1, 0.4, glass)) * (1.0 - veg);
      let cell = vec3f(floor(hg / 2.8), floor(wx / 3.6), wallId);
      let hw = nightHash(cell + vec3f(0.0, 0.0, 131.0));
      if (hk > 0.0 && hw < 0.3 && hg > 0.0 && hg < 5.6) {
        let q = abs(vec2f((fract(wx / 3.6) - 0.5) * 3.6, fract(hg / 2.8) * 2.8 - 1.5));
        let aa = 0.03 + 0.5 * fp;
        let pane = (1.0 - smoothstep(0.85 - aa, 0.85 + aa, q.x)) * (1.0 - smoothstep(0.55 - aa, 0.55 + aa, q.y))
                 * mix(0.35, 1.0, smoothstep(0.02 - 0.5 * fp, 0.06 + 0.5 * fp, q.x));                       // 真ん中の窓枠
        win += mix(vec3f(1.0, 0.66, 0.34), vec3f(1.0, 0.88, 0.66), hw / 0.3) * pane * hk * (1.0 - 0.35 * dot(q, q)) * 0.55
             * (0.45 + nightHash(cell + vec3f(0.0, 0.0, 137.0))) * ${f4(NIGHT_T.home)};
      }
    }
    // ---- 写真に写っている本物の看板: 店の多い所の壁で、色の鮮やかな所（写真を 0.7 m ほどにぼかして見る。白い文字も一緒に光る）を、
    // その写真の色のまま光らせる。れんがや茶色の壁、窓ガラス、木は除く。明るさは、ぼかした色のいちばん明るい成分でそろえる
    // （日かげに写った看板も同じように光る）
    let signK = wallA * smoothstep(0.15, 0.55, area.y) * smoothstep(1.5, 3.0, hg) * (1.0 - smoothstep(45.0, 70.0, hg)) * (1.0 - smoothstep(1.5, 5.0, fp));
    if (signK > 0.0 && shMode > 0u) {
      let lod = clamp(log2(max(0.7 * texPx / max(fp, 0.01), 1.0)), 0.0, 4.0);
      // 日かげの写真は空の光で青いので、その分を戻してから色を見る（白い壁の日かげを、青い看板とみなさないよう）
      let tint = mix(vec3f(1.27, 1.06, 1.0), vec3f(1.0), textureSampleLevel(shadeTex, samp, shUV, lod).r);
      let b = photoLod(lod) * tint;
      let mx = max(b.r, max(b.g, b.b));
      // 看板の板もなめらかで、ガラスの地図では窓ガラスと同じに見えるので、色がとても鮮やかなら窓とはみなさない（窓の明かりも出さない）
      let sat = (mx - min(b.r, min(b.g, b.b))) / max(mx, 0.02);
      // 白い文字: まわり（3 m ほどの平均）が看板の色なら、一緒に光らせる
      let white = smoothstep(0.55, 0.75, min(photo.r, min(photo.g, photo.b)));
      let b2 = photoLod(min(lod + 2.0, 6.0)) * tint;
      let mx2 = max(b2.r, max(b2.g, b2.b));
      let text = smoothstep(0.13, 0.23, (mx2 - min(b2.r, min(b2.g, b2.b))) / max(mx2, 0.02)) * white;
      let sgn = max(max(signColor(b), 0.9 * signColor(photo * tint)) * (1.0 - 0.85 * glass * (1.0 - smoothstep(0.55, 0.75, sat))), text) * signK;
      win = win * (1.0 - sgn) + pow(photo / max(mx, 0.15), vec3f(2.2)) * sgn * 0.6 * ${f4(NIGHT_T.shop)};
    }
    // ---- マンションの外廊下: 各階の廊下の天井の照明が、横一列に連なる暖かい光の帯になる（上から見た日本の夜景で目立つ）。
    // 地図の建物のうち、細長い建物の長い壁の片側（osm.py の houses。北側が多い）に置く。地図に建物がなければ、30 m の区画の 25% の、
    // 区画ごとに決めた 1 つの向きの壁に。近くでは、手すりの上の開いた所（階の高さの 4〜9 割）に、3.5 m ごとの灯具と、
    // 灯具に照らされた奥の壁が見える（前は 1 本の線で、線だけが宙に浮いて見えた）。遠くでは平均。夜通し点いている
    if (wallA > 0.0 && hg > 5.0) {
      let bc = vec3f(floor(e / 30.0), floor(nn / 30.0), 0.0);
      let ang = atan2(dot(n, north), dot(n, east));
      let pick = u32(nightHash(bc + vec3f(0.0, 0.0, 37.0)) * 4.0) % 4u;
      let corr = hs.y % 5.0;
      let cdir = select(axV, axU, corr % 2.0 > 0.5) * select(1.0, -1.0, corr > 2.5);
      let isCorr = select((!hasRoad) || (hs.z < 0.5), (corr > 0.5) && (dot(n, cdir) > 0.8), house)
                && (house || (nightHash(bc + vec3f(0.0, 0.0, 31.0)) < 0.25 && u32(floor(ang / 1.5708 + 4.5)) % 4u == pick));
      // 廊下は建物の外側の壁だけ（壁の 3.5 m 外が、もうその建物の輪郭の外）。輪郭の中にある屋上の設備の横は除く
      let ho = houseAt(local, n, -3.5);
      if (isCorr && !(house && ho.z > 127.5 && all(ho.xy == hs.xy))) {
        let fyc = fract(gy);
        let ld = abs(fract(wx / 3.5) - 0.5) * 3.5;
        let open = smoothstep(0.36, 0.42, fyc) * (1.0 - smoothstep(0.88, 0.93, fyc));
        let glow = open * (0.10 + 0.34 * fyc * exp(-ld * ld / 1.3)) * (0.5 + 1.2 * lum);
        let tube = smoothstep(0.8, 0.83, fyc) * (1.0 - smoothstep(0.87, 0.9, fyc)) * (1.0 - smoothstep(0.3, 0.45, ld));
        win += vec3f(1.0, 0.8, 0.55) * mix(glow + 1.1 * tube, 0.12, blur) * 0.9 * wallA * (1.0 - 0.8 * glass) * mix(0.4, 1.0, city);
      }
    }
    // ---- 街明かりで照らされた建物: 街の空と地面からの弱い光で、明かりのない壁や屋根もうっすら見える（写真の色を反射の強さとして）
    let roofDark = mix(1.0, 0.62, smoothstep(0.65, 0.95, upness));
    add += pow(photo, vec3f(2.2)) * vec3f(0.55, 0.68, 1.0) * 0.009 * mix(0.3, 1.0, city) * mix(1.0, 0.5, smoothstep(0.65, 0.95, upness));   // 街の明かりに照らされた空気の淡い光（紺色寄り）
    // 遠くの明かりのない面は暗く（上空から見た夜景では、明かりの間はほぼ黒）。近景でも屋上や無灯火の壁が明るい灰色にならないよう引き締める
    // 塔のライトアップ（位置は地球の座標。f32 で 0.5 m 刻みだが、塔の大きさには足りる）
    let world = fr.camPos.xyz + rel;${LANDMARK_WGSL}
    // 遠くの明かりは弱く見える（かすみに加えて、1.5〜12 km で 80% まで）
    // 全体の明るさ（明かりは 2 倍、明かりのない面は近景 0.34・遠景 0.12 まで、屋上はさらに暗く）
    // 明かりのない面は、紺色寄りの暗さに（GTA6 のプレイ映像の夜景は、影や壁が青みのある黒。色のない灰色だと、くすんで見えた）
    // 夕暮れは、明かりのない面の暗さと明かりを、明かりのつき具合（DUSK_K）で弱める
    let emissive = (add * mix(1.0, 0.8, smoothstep(1500.0, 12000.0, length(rel)))
                  + win * mix(1.0, 0.85, smoothstep(1500.0, 12000.0, length(rel)))) * ${NIGHT_GAIN} + towerGlow(rel) * ${NIGHT_GAIN};
    let unlitDark = mix(0.34, 0.12, smoothstep(0.25, 3.0, fp)) * roofDark;
    return c * mix(vec3f(1.0), vec3f(0.5, 0.62, 0.95) * unlitDark, ${f4(DUSK_K)}) * (1.0 - 0.7 * water)
           + ${HDR_NIGHT ? 'emissive' : 'nightDesat(emissive)'} * ${f4(DUSK_K)};
  }`;
  return { sky: NIGHT_SKY_WGSL, tower: TOWER_WGSL, grade: NIGHT_GRADE_WGSL, landmark: LANDMARK_WGSL, add: NIGHT_WGSL };
}
