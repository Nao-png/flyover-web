"""夜景の街灯用の道路データ（OpenStreetMap）。

OpenFreeMap（https://openfreemap.org）の無料のベクタータイル（OpenMapTiles の形、ズーム 14 まで）から、
transportation 層の道路と、landuse・aeroway 層の投光器で照らされる範囲（水面・商業地・線路・競技場は areas）を読み、Flyover のタイルの範囲を上から見た道路の画像（256 px 四方）にする。
データは © OpenStreetMap contributors（ODbL）、タイルは OpenMapTiles。取ったタイルは cache/osm/ に置く。

ベクタータイル（Mapbox Vector Tile）は protobuf で、ここでは必要な所だけを読む:
  Tile { 3: Layer }、Layer { 1: name, 2: Feature, 3: keys, 4: values, 5: extent }、
  Feature { 2: tags（キーと値の番号の組）, 3: type（2 が線）, 4: geometry }、Value { 1: string, 4: int, 5: uint, 6: sint, 7: bool }。
geometry は (命令 | 回数 << 3) と、ジグザグにした座標の差の並び（1 MoveTo、2 LineTo、7 ClosePath）。
"""
import io
import math
import os
import struct
import threading
import time
import zlib

import httpx

from . import cache

TILEJSON = "https://tiles.openfreemap.org/planet"
# 夜の明るさ: NASA の Black Marble（2016 年、衛星 Suomi NPP の VIIRS。GIBS の地図タイル、ズーム 8 まで。登録は要らない）
BLACK_MARBLE = ("https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/VIIRS_Black_Marble/default/2016-01-01/"
                "GoogleMapsCompatible_Level8/{z}/{y}/{x}.png")
BM_ZOOM = 8
ZOOM = 14                     # ベクタータイルの一番細かいズーム
SIZE = 256                    # 道路の画像の大きさ [px]（夜景で建物のタイルごとに GPU に載せるので小さめ）
CIRC = 40075016.686           # 赤道の長さ [m]

# 道路の種類 -> (幅 [m], 明るさ 0〜255)。歩道・線路・航路などは入れない
ROADS = {
    "motorway": (22, 255), "trunk": (20, 255), "primary": (16, 240), "secondary": (12, 215),
    "tertiary": (9, 190), "minor": (6, 160), "service": (4, 100), "raceway": (8, 120),
    "busway": (6, 160), "bus_guideway": (6, 160),
}
# 夜に投光器で照らされる範囲（層, 種類） -> 明るさ 0〜255。港の埠頭や工場の構内（landuse の industrial）と、空港の
# エプロン（aeroway の apron）。上空から見た夜景では、橙の塊に見える
AREAS = {("landuse", "industrial"): 160, ("aeroway", "apron"): 255}
# 夜に店先が明るい店（poi 層の class） -> 重み。地図の商業地（landuse）は塗られていない街が多い（渋谷駅のまわりのズーム 14 の
# タイル 1 枚で 3 か所だけ。店は 2,000 か所以上ある）ので、店の集まり具合でも店先とネオンの明るさを決める（OSM.areas）
SHOPS = {**dict.fromkeys(("shop", "grocery", "fast_food", "clothing_store", "bar", "beer", "restaurant", "cafe", "alcohol_shop",
                          "bakery", "ice_cream", "music", "cinema", "theatre", "pharmacy", "fuel"), 1.0),
         **dict.fromkeys(("hairdresser", "laundry", "butcher", "lodging", "car", "bank"), 0.5)}
SHOP_SIGMA = 14               # 1 つの店が明るくする広がり [m]
# 街灯（OSM.lamps）: 道路の種類 -> (間隔 [m], 両側か)。私道や駐車場の通路（service）には置かない
LAMPS = {"motorway": (40, True), "trunk": (30, True), "primary": (30, True), "secondary": (32, True), "tertiary": (34, True),
         "minor": (34, False), "busway": (34, False), "bus_guideway": (34, False)}
# 橙のナトリウム灯が残っている割合。道路照明の LED 化率は、2023 年度に高速道路会社で 45%、自治体で 56%（国土交通省「道路分野の
# 脱炭素化政策集 ver.2.0」）で、2030 年度までに国と高速は 100% が目標。2026 年の残りを見積もった値（細い道の防犯灯はほとんど白い LED）
SODIUM = {"motorway": 0.4, "trunk": 0.35, "primary": 0.3, "secondary": 0.25, "tertiary": 0.2}
LAMP_REACH = 16               # 街灯の光が届く長さ [m]。画像に入れるずれの範囲でもある（gpu-night.js の LAMP_REACH と同じ）
LAMP_MARGIN = 24              # 街灯の画像を、タイルの外側へ広げる幅 [m]（gpu-night.js の LAMP_MARGIN と同じ）
HOUSE_REACH = 8               # 建物の輪郭から、この長さ [m] まで外側も、その建物とみなす（Flyover の壁は地図の輪郭と数 m ずれる）
HOUSE_AREAS = (60, 120, 250, 600, 1500, 4000, 12000)     # 建物の広さの区切り [m²]（0〜7 の 8 段）
# 車が左側を走る国と地域のおおよその範囲（緯度の南端, 北端, 経度の西端, 東端）。Flyover のある所を中心に、四角で大まかに
# （国境の近くは外れることがある）。日本、英国とアイルランド、オーストラリア、ニュージーランド、インドのあたり、タイ、
# マレーシア・シンガポール・インドネシア、香港、南アフリカのあたり
LEFT_HAND = [(24, 46, 122, 146), (49.8, 61, -11, 2), (-44, -10, 112, 154), (-48, -34, 166, 179),
             (6, 30, 68, 92), (5.6, 20.5, 97.3, 105.6), (-11, 7, 95, 141), (22.1, 22.6, 113.8, 114.5),
             (-35, -22, 16, 33)]


def left_hand(lat, lon):
    """(lat, lon) [°] で車が左側を走るか（LEFT_HAND のおおよその範囲）"""
    return any(a <= lat <= b and c <= lon <= d for a, b, c, d in LEFT_HAND)


def _varint(b, i):
    v = s = 0
    while True:
        c = b[i]
        i += 1
        v |= (c & 0x7F) << s
        if c < 0x80:
            return v, i
        s += 7


def _fields(b, start=0, end=None):
    """protobuf の (番号, 形, 値) を順に。形 2（長さ付き）の値は (始め, 終わり)。"""
    i, end = start, len(b) if end is None else end
    while i < end:
        key, i = _varint(b, i)
        f, t = key >> 3, key & 7
        if t == 0:
            v, i = _varint(b, i)
        elif t == 2:
            n, i = _varint(b, i)
            v, i = (i, i + n), i + n
        elif t == 1:
            v, i = b[i:i + 8], i + 8
        elif t == 5:
            v, i = b[i:i + 4], i + 4
        else:
            raise ValueError(f"protobuf の形 {t} は読めない")
        yield f, t, v


def _packed(b, se):
    out, i = [], se[0]
    while i < se[1]:
        v, i = _varint(b, i)
        out.append(v)
    return out


def _value(b, se):
    for f, t, v in _fields(b, *se):
        if f == 1:
            return bytes(b[v[0]:v[1]]).decode("utf-8", "replace")
        if f in (4, 5):
            return v
        if f == 6:
            return (v >> 1) ^ -(v & 1)
        if f == 7:
            return bool(v)
    return None


def _lines(geom):
    """線の geometry -> 線の並び（点はタイルの中の整数の座標）。"""
    lines, cur, x, y, i = [], None, 0, 0, 0
    while i < len(geom):
        cmd, n = geom[i] & 7, geom[i] >> 3
        i += 1
        if cmd in (1, 2):
            for _ in range(n):
                dx, dy = geom[i], geom[i + 1]
                i += 2
                x += (dx >> 1) ^ -(dx & 1)
                y += (dy >> 1) ^ -(dy & 1)
                if cmd == 1:
                    cur = [(x, y)]
                    lines.append(cur)
                else:
                    cur.append((x, y))
        elif cmd == 7 and cur:
            cur.append(cur[0])
    return lines


def _signed_area(ring):
    return sum(x0 * y1 - x1 * y0 for (x0, y0), (x1, y1) in zip(ring, ring[1:]))


def features(data, layers):
    """ベクタータイルのバイト列 -> (extent, [(層, タグ, 形, 線の並び), ...])。layers の層だけ。形は 1 点、2 線、3 面。"""
    out, extent = [], 4096
    for f, t, se in _fields(data):
        if f != 3:
            continue
        name, feats, keys, vals = None, [], [], []
        for lf, lt, lv in _fields(data, *se):
            if lf == 1:
                name = bytes(data[lv[0]:lv[1]]).decode()
            elif lf == 2:
                feats.append(lv)
            elif lf == 3:
                keys.append(bytes(data[lv[0]:lv[1]]).decode())
            elif lf == 4:
                vals.append(lv)
            elif lf == 5:
                extent = lv
        if name not in layers:
            continue
        for fs in feats:
            tags, typ, geom = {}, 0, []
            for ff, ft, fv in _fields(data, *fs):
                if ff == 2:
                    p = _packed(data, fv)
                    for k in range(0, len(p) - 1, 2):
                        tags[keys[p[k]]] = _value(data, vals[p[k + 1]])
                elif ff == 3:
                    typ = fv
                elif ff == 4:
                    geom = _packed(data, fv)
            out.append((name, tags, typ, _lines(geom)))
    return extent, out


def _rings(lines):
    """面の輪 -> [(外側か, 輪), ...]（外側は画面の座標で時計回り、面積が正）"""
    return [(_signed_area(r) > 0, r) for r in lines if len(r) >= 4]


def roads(data):
    """ベクタータイルのバイト列 -> (extent, [(種類, 橋か, 線), ...], [(明るさ, [(外側か, 輪), ...]), ...])。
    道路にトンネルは入れない。範囲は AREAS のもの"""
    extent, fs = features(data, ("transportation", "landuse", "aeroway"))
    out, areas = [], []
    for name, tags, typ, lines in fs:
        cls = tags.get("class")
        if name != "transportation":
            v = AREAS.get((name, cls))
            if typ == 3 and v:
                areas.append((v, _rings(lines)))
        elif typ == 2 and cls in ROADS and tags.get("brunnel") != "tunnel":
            out.append((cls, tags.get("brunnel") == "bridge", lines))
    return extent, out, areas


def road_names(data):
    """ベクタータイルのバイト列 -> 関数(種類, 線) -> その道路の番号か名前（なければ None）。道路の層には名前がないので、名前の層
    （transportation_name）の線の近く（15 m ほど）を通る点の多数決で決める"""
    near = {}
    for _, tags, typ, lines in features(data, ("transportation_name",))[1]:
        key = tags.get("ref") or tags.get("name")
        if typ != 2 or not key or tags.get("subclass") == "junction":
            continue
        for ln in lines:
            for x, y in _along(ln, 16):
                near.setdefault((tags.get("class"), int(x // 24), int(y // 24)), key)

    def find(cls, ln):
        votes = {}
        for x, y in _along(ln, 48):
            for i, j in ((0, 0), (1, 0), (-1, 0), (0, 1), (0, -1)):
                key = near.get((cls, int(x // 24) + i, int(y // 24) + j))
                if key:
                    votes[key] = votes.get(key, 0) + 1
                    break
        return max(votes, key=lambda k: (votes[k], k)) if votes else None
    return find


def _along(ln, step):
    """線の上の点を step おきに"""
    for (x0, y0), (x1, y1) in zip(ln, ln[1:]):
        k = max(1, int(math.hypot(x1 - x0, y1 - y0) / step))
        for i in range(k):
            yield x0 + (x1 - x0) * i / k, y0 + (y1 - y0) * i / k


def lamps(data, n, tx, ty):
    """ベクタータイルのバイト列 -> (extent, 街灯の配列（1 行に x, y（タイルの座標）と種類）)。n はそのズームのタイルの数、
    tx と ty はタイルの番号。街灯は道路の端の 0.5 m 外（歩道）に、LAMPS の間隔で並べる（両側なら半分ずらす）。
    ほかの道路の上（交差点）と、ほかの街灯から 9 m より近い所には置かない。種類: 1 白・細い道、2 橙・細い道、3 白・太い道、
    4 橙・太い道（橙はナトリウム灯。割合は SODIUM。東京の夜の空撮（2023 年）では、橙は国道や高速の 1 本にずっと続き、
    まわりの道は白かったので、番号か名前が同じ道は 16 km 四方の中で同じ色にする）、5 白・橋、6 橙・橋（橋と高架は路面の内側に置く。外側では下の水面や
    地面の上になる）"""
    import numpy as np
    from PIL import Image, ImageDraw

    extent, rs, _ = roads(data)
    m = extent * n / (CIRC * math.cos(math.atan(math.sinh(math.pi * (1 - 2 * (ty + 0.5) / n)))))     # 1 m が座標でいくつか
    # 道路の上かどうかの画像（1 画素 0.5 m ほど）。線はタイルの外へも少しはみ出しているので、その分も描く
    pad, k = 80 * extent // 4096, 4096 / extent
    size = int((extent + 2 * pad) * k)
    mask = Image.new("L", (size, size), 0)
    d = ImageDraw.Draw(mask)
    for cls, _, lines in rs:
        for ln in lines:
            if cls in LAMPS and len(ln) >= 2:
                d.line([((x + pad) * k, (y + pad) * k) for x, y in ln], fill=1, width=max(1, round(ROADS[cls][0] * m * k)), joint="curve")
    mask = np.asarray(mask)
    out, near = [], {}
    cell = 9 * m
    name = road_names(data)
    for cls, bridge, lines in sorted((r for r in rs if r[0] in LAMPS), key=lambda r: -ROADS[r[0]][1]):     # 太い道から
        gap, both = LAMPS[cls]
        major = ROADS[cls][1] >= 215
        off = (ROADS[cls][0] / 2 + (-0.8 if bridge else 0.5)) * m
        for ln in lines:
            seed = (int(ln[0][0]) * 73856093 ^ int(ln[0][1]) * 19349663) % 1000 / 1000
            key = name(cls, ln)
            if key:
                seed = zlib.crc32(f"{key} {tx >> 3} {ty >> 3}".encode()) % 1000 / 1000
            kind = 1 + (seed < SODIUM.get(cls, 0.1)) + (4 if bridge else 2 * major)
            at = gap * m * 0.5
            i = 0
            for (x0, y0), (x1, y1) in zip(ln, ln[1:]):
                L = math.hypot(x1 - x0, y1 - y0)
                while L > 0 and at <= L:
                    ux, uy = (x1 - x0) / L, (y1 - y0) / L
                    side = -1 if both and i % 2 else 1
                    x, y = x0 + ux * at - uy * off * side, y0 + uy * at + ux * off * side
                    i += 1
                    at += gap * m / (2 if both else 1)
                    px, py = int((x + pad) * k), int((y + pad) * k)
                    if not (0 <= px < size and 0 <= py < size) or (mask[py, px] and not bridge):
                        continue
                    cx, cy = int(x // cell), int(y // cell)
                    if any(math.hypot(a - x, b - y) < cell for i1 in (-1, 0, 1) for j1 in (-1, 0, 1)
                           for a, b in near.get((cx + i1, cy + j1), ())):
                        continue
                    near.setdefault((cx, cy), []).append((x, y))
                    out.append((x, y, kind))
                at -= L
    return extent, np.array(out, np.float64).reshape(-1, 3)


def houses(data, n, tx, ty):
    """ベクタータイルのバイト列 -> (extent, [(外側の輪, [穴の輪], 範囲, (番号, 種類, 向き)), ...])。広い建物から順（重なれば小さい
    ほうを上に描く）。夜の窓を建物ごとにそろえるためのもの（gpu-night.js）。
    番号: 0〜255。輪郭の範囲の世界の座標から決めるので、どのズームの Flyover のタイルでも、となりのズーム 14 のタイルから見ても
    同じ（タイルの境で切られた大きな建物だけは違う。地図の ID は、何棟もまとめて 1 つなので使えない）。
    種類: (番号の続き 0〜5 * 8 + 広さの段) * 5 + 外廊下の向き（0 なし、1 向きの方向、2 そこから左へ 90°、3 と 4 はその反対側）。
    外廊下は、細長い建物の長い壁のうち北側（南北に長ければ東か西）に、半分の建物だけ。
    向き: 1〜127 で、壁の向き（東から北へ 0〜90°）。輪郭の辺の向きを長さで重み付けして平均する。
    高さは、日本の地図ではほとんどが仮の値（5 m）なので使わない"""
    extent, fs = features(data, ("building",))
    m = extent * n / (CIRC * math.cos(math.atan(math.sinh(math.pi * (1 - 2 * (ty + 0.5) / n)))))
    out = []
    for _, _, typ, lines in fs:
        if typ != 3:
            continue
        for outer, r in _rings(lines):
            if not outer:
                if out:
                    out[-1][1].append(r)
                continue
            box = _box(r)
            h = zlib.crc32(struct.pack("<4q", box[0] + tx * extent, box[1] + ty * extent, box[2] + tx * extent, box[3] + ty * extent))
            c = s = 0.0
            for (x0, y0), (x1, y1) in zip(r, r[1:]):
                L, a = math.hypot(x1 - x0, y1 - y0), 4 * math.atan2(y0 - y1, x1 - x0)      # 90° ごとに同じになるよう 4 倍の角度で
                c, s = c + L * math.cos(a), s + L * math.sin(a)
            th = math.atan2(s, c) / 4 % (math.pi / 2)
            ux, uy = math.cos(th), math.sin(th)
            us, vs = [x * ux - y * uy for x, y in r], [-x * uy - y * ux for x, y in r]     # y は南向き
            du, dv = max(us) - min(us), max(vs) - min(vs)
            area = _signed_area(r) / 2 / m / m
            corr = 0
            if 150 <= area <= 2500 and max(du, dv) > 1.7 * min(du, dv) and h >> 16 & 1:
                k, north = (1, ux) if du > dv else (0, uy)           # 長い辺に直角な向きと、その北向きの成分
                corr = 1 + k + 2 * (north < 0 if abs(north) > 0.4 else h >> 17 & 1)
            size = sum(area >= a for a in HOUSE_AREAS)
            out.append((r, [], box, (h & 255, ((h >> 8 & 255) % 6 * 8 + size) * 5 + corr, 1 + round(th / (math.pi / 2) * 126)), area))
    out.sort(key=lambda b: -b[4])
    return extent, [b[:4] for b in out]


def _spread(img, reach):
    """0 でない画素の値を、まわりの 0 の画素へ reach [px] まで広げる（いちばん近いものの値。jump flooding。Rong, Tan, 2006）"""
    import numpy as np

    if not img.any() or img.all() or reach < 1:
        return img
    H, W = img.shape
    yy, xx = np.mgrid[0:H, 0:W].astype(np.int32)
    sy, sx = np.where(img > 0, yy, -10000), np.where(img > 0, xx, -10000)
    best = np.where(img > 0, 0, 1 << 30)
    step = 1 << max(0, math.ceil(math.log2(reach)))
    while step:
        for dy in (-step, 0, step):
            for dx in (-step, 0, step):
                if not dy and not dx or abs(dy) >= H or abs(dx) >= W:
                    continue
                a = (slice(max(0, -dy), H - max(0, dy)), slice(max(0, -dx), W - max(0, dx)))       # 書く側
                b = (slice(max(0, dy), H + min(0, dy)), slice(max(0, dx), W + min(0, dx)))         # 読む側
                ny, nx = sy[b], sx[b]
                d = (ny - yy[a]) ** 2 + (nx - xx[a]) ** 2
                w = d < best[a]
                best[a][w], sy[a][w], sx[a][w] = d[w], ny[w], nx[w]
        step >>= 1
    ok = best <= reach * reach
    return np.where(ok, img[np.where(ok, sy, 0), np.where(ok, sx, 0)], 0)


def _box(line):
    """線の範囲（左, 上, 右, 下）"""
    xs, ys = [p[0] for p in line], [p[1] for p in line]
    return min(xs), min(ys), max(xs), max(ys)


def _seen(px, box, m):
    """範囲 box の線が、太さなどのはみ出し m [px] を入れて画像に写るか（写らない線は描かずに飛ばす）"""
    (x0, y0), (x1, y1) = px(((box[0], box[1]), (box[2], box[3])))
    return x1 >= -m and y1 >= -m and x0 <= SIZE + m and y0 <= SIZE + m


class OSM:
    """OpenFreeMap のタイルを取って cache/osm/ に置き、Flyover のタイルの道路の画像を作る。"""

    KEEP = 24       # 読み解いたタイルを覚えておく数

    def __init__(self, cache_dir):
        self.dir = os.path.join(cache_dir, "osm")
        self.http = httpx.Client(timeout=30, headers={"User-Agent": "flyover-web"}, follow_redirects=True)
        self._url = None
        self._url_at = 0
        self._locks = {}
        self._lock = threading.Lock()
        self._read, self._read_lock = {}, threading.Lock()       # 読み解いたタイル（新しく使った順。_parsed）

    def _parsed(self, kind, tx, ty):
        """読み解いたズーム 14 のタイル。画像 1 枚ごとに読み解き直さないよう、KEEP 個まで覚えておく（大きな街では 1 回
        0.2〜0.5 秒かかり、1 つのタイルから細かい画像を何十枚も作る）。線ごとに範囲（_box）を付ける。
        kind が roads なら roads の返すもの、lamps と houses なら同じ名前の関数の返すもの、areas なら areas に使う層の features の返すもの。"""
        key = (kind, tx, ty)
        with self._read_lock:
            r = self._read.pop(key, None)
            if r is None:
                data = self.tile(tx, ty)
                if kind == "lamps":
                    r = lamps(data, 1 << ZOOM, tx, ty)
                elif kind == "houses":
                    r = houses(data, 1 << ZOOM, tx, ty)
                elif kind == "roads":
                    extent, rs, areas = roads(data)
                    r = (extent, [(cls, br, [(ln, _box(ln)) for ln in lines]) for cls, br, lines in rs],
                         [(v, [(outer, ring, _box(ring)) for outer, ring in rings]) for v, rings in areas])
                else:
                    extent, fs = features(data, ("water", "waterway", "landuse", "transportation", "poi"))
                    r = (extent, [(name, tags, typ, [(ln, _box(ln)) for ln in lines]) for name, tags, typ, lines in fs])
            self._read[key] = r
            while len(self._read) > self.KEEP:
                del self._read[next(iter(self._read))]
        return r

    def fetch(self, kind, z, x, y):
        """画像（kind は earth.night_image と同じ）を作るのに要るものを、先に cache/ に取っておく（作るのは別のプロセスで
        するので、取るのを並べられるように）。夜の明るさが取れなければ False（道路の画像は、なしで作る）。"""
        if kind != "lights":
            for t in self._cover(z, x, y)[0]:
                self.tile(*t)
            if kind != "roads":
                return True
        try:
            if kind == "lights" and z <= BM_ZOOM:
                self._marble(z, x, y)
            else:
                self._marble(BM_ZOOM, x >> (z - BM_ZOOM), y >> (z - BM_ZOOM))
        except (httpx.HTTPError, OSError):
            if kind == "lights":
                raise
            return False
        return True

    def _marble(self, z, x, y):
        """Black Marble のタイルのバイト列（cache/blackmarble/z/x_y.png）。"""
        path = os.path.join(os.path.dirname(self.dir), "blackmarble", str(z), f"{x}_{y}.png")
        return self._fetch(path, BLACK_MARBLE.format(z=z, x=x, y=y))

    def warm(self):
        """タイルの URL を先に調べ、接続も作っておく（最初の地図が早く届くように）。失敗しても何もしない（使うときに調べ直す）。"""
        try:
            self._template()
        except (httpx.HTTPError, OSError, ValueError, KeyError):
            pass

    def _template(self):
        # タイルの URL には版（日付）が入るので、TileJSON から 1 日ごとに取り直す
        if self._url is None or time.time() - self._url_at > 86400:
            j = self.http.get(TILEJSON).json()
            self._url, self._url_at = j["tiles"][0], time.time()
        return self._url

    def tile(self, x, y):
        """ズーム 14 のタイルのバイト列（cache/osm/14/x_y.pbf）。"""
        path = os.path.join(self.dir, str(ZOOM), f"{x}_{y}.pbf")
        return self._fetch(path, self._template().format(z=ZOOM, x=x, y=y))

    def _fetch(self, path, url):
        with self._lock:
            lock = self._locks.setdefault(path, threading.Lock())
        with lock:
            b = cache.read(path)
            if b is None:
                r = self.http.get(url)
                r.raise_for_status()
                b = r.content
                os.makedirs(os.path.dirname(path), exist_ok=True)
                tmp = f"{path}.{threading.get_ident()}.tmp"
                with open(tmp, "wb") as fh:
                    fh.write(b)
                os.replace(tmp, path)
            return b

    def night_light(self, z, x, y):
        """Flyover のタイル（z/x/y）の範囲の夜の明るさ（Black Marble）を SIZE px 四方の白黒の画像（0〜255）にする。
        Black Marble のタイル（ズーム 8、1 画素 約 500 m）は cache/blackmarble/8/x_y.png に置き、なめらかに引き伸ばす。"""
        from PIL import Image

        k = 1 << (z - BM_ZOOM)
        bx, by = x // k, y // k
        im = Image.open(io.BytesIO(self._marble(BM_ZOOM, bx, by))).convert("L")
        n = im.width / k                                  # Flyover のタイル 1 枚が Black Marble の何画素か
        x0, y0 = (x % k) * n, (y % k) * n
        # 1 画素ぶん広く切り出して引き伸ばし、真ん中を使う（タイルの縁でつながるよう、画素の中心で合わせる）
        return im.transform((SIZE, SIZE), Image.Transform.EXTENT, (x0, y0, x0 + n, y0 + n), Image.Resampling.BILINEAR)

    def _cover(self, z, x, y):
        """Flyover のタイル（z/x/y）にかかるズーム 14 のタイルと、1 px が何 m か"""
        if z >= ZOOM:
            k = 1 << (z - ZOOM)
            cover = [(x // k, y // k)]
        else:
            k = 1 << (ZOOM - z)
            cover = [(x * k + i, y * k + j) for i in range(k) for j in range(k)]
        n = 1 << z
        lat = math.atan(math.sinh(math.pi * (1 - 2 * (y + 0.5) / n)))
        return cover, CIRC * math.cos(lat) / n / SIZE

    def _to_px(self, z, x, y, tx, ty, extent):
        n = 1 << z
        s = SIZE * n / (1 << ZOOM)                         # ベクタータイル 1 枚が何 px か
        ox, oy = (tx * n / (1 << ZOOM) - x) * SIZE, (ty * n / (1 << ZOOM) - y) * SIZE
        return lambda ln: [(ox + px / extent * s, oy + py / extent * s) for px, py in ln]

    def areas(self, z, x, y):
        """夜景の範囲の PNG（SIZE px 四方、北が上）。赤: 水面（water 層の面と、waterway 層の川・運河）、
        緑: 商業地（landuse の commercial・retail）と店（SHOPS）の集まり具合（店先とネオン）、青: 線路（線 90、操車場など 140、駅のまわり 255）、
        アルファ: 255 から競技場（stadium 255、運動場 pitch 170。夜間照明）を引いたもの（アルファが 0 の画素は、ブラウザーが
        画像を開くときに色を消すことがあるので、ふだんは 255 にしておく）。トンネルは入れない。ズーム 13〜20。"""
        from PIL import Image, ImageChops, ImageDraw

        import numpy as np

        cover, mpp = self._cover(z, x, y)
        shops = []                                         # 店の位置 [px] と重み
        bands = [Image.new("L", (SIZE, SIZE), 0) for _ in range(4)]
        dw, dc, dr, ds = (ImageDraw.Draw(b) for b in bands)

        def width(m):
            return max(1, round(m / mpp))

        def disc(d, pt, m, v):
            r = m / mpp
            d.ellipse([pt[0] - r, pt[1] - r, pt[0] + r, pt[1] + r], fill=v)

        kinds = {"commercial": (dc, 200), "retail": (dc, 255), "railway": (dr, 140), "stadium": (ds, 255), "pitch": (ds, 170)}
        for tx, ty in cover:
            extent, fs = self._parsed("areas", tx, ty)
            px = self._to_px(z, x, y, tx, ty, extent)
            for name, tags, typ, boxed in fs:
                lines = [ln for ln, box in boxed if _seen(px, box, 90 / mpp + 4)]     # 90 m: いちばん大きい丸（下の disc）より広く
                if not lines:
                    continue
                cls, tunnel = tags.get("class"), tags.get("brunnel") == "tunnel"
                if name == "water" and typ == 3 and cls != "swimming_pool":
                    for outer, r in _rings(lines):
                        dw.polygon(px(r), fill=255 if outer else 0)
                elif name == "waterway" and typ == 2 and cls in ("river", "canal") and not tunnel:
                    for ln in lines:
                        if len(ln) >= 2:
                            dw.line(px(ln), fill=255, width=width(25 if cls == "river" else 12))
                elif name == "landuse" and typ == 3 and cls in kinds:
                    d, v = kinds[cls]
                    for outer, r in _rings(lines):
                        d.polygon(px(r), fill=v if outer else 0)
                elif name == "transportation" and typ == 2 and cls in ("rail", "transit") and not tunnel:
                    for ln in lines:
                        if len(ln) >= 2:
                            dr.line(px(ln), fill=90, width=width(8))
                elif name == "poi" and typ == 1:
                    sub = tags.get("subclass")
                    for ln in lines:
                        if cls == "railway" and sub in ("station", "halt"):
                            disc(dr, px(ln)[0], 70, 255)
                        elif cls == "stadium":
                            disc(ds, px(ln)[0], 80, 255)
                        elif cls in SHOPS and not str(tags.get("level", "0")).startswith("-"):      # 地下の店は入れない
                            shops.append((*px(ln)[0], SHOPS[cls]))
        if shops:
            # 店ごとのなだらかな山を足し合わせ、1 で頭打ちにする（1 軒だけでも、その店先は明るい）。山は縦と横の積なので、行列の積で足せる
            p = np.array(shops, np.float32)
            sg = max(SHOP_SIGMA / mpp, 0.8)
            c = np.arange(SIZE, dtype=np.float32) + 0.5
            wx, wy = (np.exp(-((c[None] - p[:, i, None]) / sg) ** 2 / 2) for i in (0, 1))
            dens = (wy * (p[:, 2, None] * (SHOP_SIGMA / mpp / sg) ** 2)).T @ wx
            glow = Image.fromarray(np.round(255 * (1 - np.exp(-1.2 * dens))).astype(np.uint8))
            bands[1] = ImageChops.lighter(bands[1], glow)
        bands[3] = bands[3].point(lambda v: 255 - v)
        img = Image.merge("RGBA", bands)
        out = io.BytesIO()
        img.save(out, "PNG", optimize=False, compress_level=1)
        return out.getvalue()

    def night_tile(self, z, x, y):
        """遠くの地面（Flyover のない所）用の夜の明るさの PNG（白黒、256 px 四方）。ズーム 8 までは Black Marble の
        タイルそのもの、9 より細かいときはズーム 8 のタイルから切り出して引き伸ばす。"""
        from PIL import Image

        if z <= BM_ZOOM:
            im = Image.open(io.BytesIO(self._marble(z, x, y))).convert("L")
        else:
            im = self.night_light(z, x, y)
        out = io.BytesIO()
        im.save(out, "PNG", optimize=False, compress_level=1)
        return out.getvalue()

    def direction(self, z, x, y):
        """Flyover のタイル（z/x/y）の範囲を上から見た道路の向きの PNG（SIZE px 四方、北が上。夜景の車と街灯の列用）。
        赤と緑: 道路の向き θ（画像の座標。右が東、下が南）を 2 倍の角度で cos 2θ・sin 2θ にして 0〜255 に（向きの逆は同じ
        値になるので、ぼかしても混ざって消えない）。θ は -45°〜135° に決める（向きの基準の切れ目は避けられないので、
        碁盤の目の街に多い南北・東西の道路ではなく、斜めに置く。ビューアも同じように戻す）。
        青: 道路を横切る位置（-1〜1 を 0〜255 に。中心線が 0.5、θ の向きに進んで右の端が 1）。車が左側を走る国（left_hand）
        では左右を逆にして入れる（ビューアは、いつも「右の側の車は θ の向きに進む」とすればよい）。
        道路のない所は赤と緑が 128（向きなし）。太い道で細い道を上書きする。アルファはいつも 255（ブラウザが GPU に
        載せるときに、色にアルファを掛けることがあるので、意味を持たせない。道路の幅はビューアが道路の画像の種類から
        決める）。ズーム 13〜20。"""
        import numpy as np
        from PIL import Image

        cover, mpp = self._cover(z, x, y)
        items = []
        for tx, ty in cover:
            extent, rs, _ = self._parsed("roads", tx, ty)
            px = self._to_px(z, x, y, tx, ty, extent)
            for cls, br, lines in rs:
                for ln, box in lines:
                    if _seen(px, box, ROADS[cls][0] / mpp / 2 + 4):
                        items.append((ROADS[cls][1], cls, px(ln)))
        items.sort(key=lambda it: it[0])                   # 細い道から描いて、太い道で上書きする
        n = 1 << z
        lat = math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * (y + 0.5) / n))))
        lon = (x + 0.5) / n * 360 - 180
        flip = -1.0 if left_hand(lat, lon) else 1.0
        c2 = np.zeros((SIZE, SIZE), np.float32)
        s2 = np.zeros((SIZE, SIZE), np.float32)
        cross = np.zeros((SIZE, SIZE), np.float32)
        for v, cls, pts in items:
            hw = max(0.75, ROADS[cls][0] / mpp / 2)        # 幅の半分 [px]
            for (x0, y0), (x1, y1) in zip(pts, pts[1:]):
                dx, dy = x1 - x0, y1 - y0
                L2 = dx * dx + dy * dy
                if L2 < 1e-9:
                    continue
                L = math.sqrt(L2)
                # 2 倍の角度を 8 ビットにしてから戻した向きを、左右の基準にする（ビューアが読む向きと同じ。南北の道路では
                # θ が ±90° の境にあり、そのまま決めると、丸めで読む向きだけが逆になって左右が入れ替わった）
                th2 = 2 * math.atan2(dy, dx)
                cq, sq = (round((math.cos(th2) * 0.5 + 0.5) * 255) / 255 * 2 - 1,
                          round((math.sin(th2) * 0.5 + 0.5) * 255) / 255 * 2 - 1)
                thq = math.atan2(sq, cq) / 2
                if thq <= -math.pi / 4:          # 向きは -45°〜135° にとる（切れ目を、南北や東西の道路でなく斜めに）
                    thq += math.pi
                ux, uy = math.cos(thq), math.sin(thq)
                # 端の外側 1.5 px まで描く（横切る位置は ±1 で止める）。ビューアが補間しても道路の端の値が外の値と
                # 混ざって縮まないよう（道路の外はビューアが道路の画像で除く）
                R = hw + 1.5
                i0, i1 = max(0, int(math.floor(min(x0, x1) - R))), min(SIZE, int(math.ceil(max(x0, x1) + R)) + 1)
                j0, j1 = max(0, int(math.floor(min(y0, y1) - R))), min(SIZE, int(math.ceil(max(y0, y1) + R)) + 1)
                if i0 >= i1 or j0 >= j1:
                    continue
                X, Y = np.meshgrid(np.arange(i0, i1) + 0.5, np.arange(j0, j1) + 0.5)
                rx, ry = X - x0, Y - y0
                t = np.clip((rx * dx + ry * dy) / L2, 0, 1)
                m = np.hypot(rx - t * dx, ry - t * dy) <= R
                if not m.any():
                    continue
                c2[j0:j1, i0:i1][m] = cq
                s2[j0:j1, i0:i1][m] = sq
                cross[j0:j1, i0:i1][m] = np.clip((ux * ry - uy * rx)[m] / hw, -1, 1) * flip
        to8 = lambda a: np.clip(np.round((a * 0.5 + 0.5) * 255), 0, 255).astype(np.uint8)
        img = np.stack([to8(c2), to8(s2), to8(cross), np.full((SIZE, SIZE), 255, np.uint8)], -1)
        out = io.BytesIO()
        Image.fromarray(img, "RGBA").save(out, "PNG", optimize=False, compress_level=1)
        return out.getvalue()

    def lamps(self, z, x, y):
        """左半分がいちばん近い街灯までのずれ、右半分が建物の PNG（それぞれ SIZE px 四方、北が上。タイルより LAMP_MARGIN [m] ずつ
        外まで。夜景の街灯と窓用。テクスチャと通信を増やさないよう 1 枚に並べる）。街灯は、
        赤と緑: 画素の真ん中から街灯までの東と南へのずれ（-LAMP_REACH〜LAMP_REACH [m] を 0〜255 に）、青: 街灯の種類
        （lamps の 1〜6 の 40 倍。LAMP_REACH の中になければ 0）。補間すると、街灯と街灯の境で 2 つのずれが混ざって街灯のない所が
        0 になるので、ビューアは補間せずに引く。建物は、赤・緑・青に houses の（番号、種類、向き）。輪郭の HOUSE_REACH [m] 外まで
        広げ、建物がなければ 0。輪郭の内側は、向きに 128 を足す。ズーム 14 までは
        入れない。ズーム 13〜20。"""
        import numpy as np
        from PIL import Image, ImageDraw

        cover, mpp0 = self._cover(z, x, y)
        wide = SIZE * mpp0 + 2 * LAMP_MARGIN               # 画像の幅 [m]
        mpp = wide / SIZE
        off = np.zeros((SIZE, SIZE, 2), np.float32)
        far = max(LAMP_REACH, 1.2 * mpp)                   # 粗い画像でも、道に沿って種類が途切れないように
        best = np.full((SIZE, SIZE), far, np.float32)
        kind = np.zeros((SIZE, SIZE), np.uint8)
        R = far / mpp
        for tx, ty in cover:
            extent, pts = self._parsed("lamps", tx, ty)
            if not len(pts):
                continue
            px = self._to_px(z, x, y, tx, ty, extent)
            (ax, ay), (bx, by) = px([(0, 0), (1, 1)])
            q = (np.array([ax, ay]) + pts[:, :2] * [bx - ax, by - ay]) * (mpp0 / mpp) + LAMP_MARGIN / mpp
            for (qx, qy), kd in zip(q, pts[:, 2]):
                if not (-R < qx < SIZE + R and -R < qy < SIZE + R):
                    continue
                i0, i1 = max(0, int(qx - R)), min(SIZE, int(qx + R) + 2)
                j0, j1 = max(0, int(qy - R)), min(SIZE, int(qy + R) + 2)
                if i0 >= i1 or j0 >= j1:
                    continue
                dx = (qx - np.arange(i0, i1) - 0.5)[None] * mpp
                dy = (qy - np.arange(j0, j1) - 0.5)[:, None] * mpp
                dist = np.hypot(dx, dy)
                m = dist < best[j0:j1, i0:i1]
                best[j0:j1, i0:i1][m] = dist[m]
                off[j0:j1, i0:i1, 0][m] = np.broadcast_to(dx, m.shape)[m]
                off[j0:j1, i0:i1, 1][m] = np.broadcast_to(dy, m.shape)[m]
                kind[j0:j1, i0:i1][m] = int(kd) * 40
        rg = np.clip(np.round((off / LAMP_REACH * 0.5 + 0.5) * 255), 0, 255).astype(np.uint8)
        num = Image.new("I", (SIZE, SIZE), 0)
        d, codes = ImageDraw.Draw(num), [(0, 0, 0)]
        reach = HOUSE_REACH / mpp
        for tx, ty in cover if z > ZOOM else ():             # 粗いタイル（1 画素 8 m ほど）では見分けられず、1 枚に 1 秒かかる
            extent, hs = self._parsed("houses", tx, ty)
            px = self._to_px(z, x, y, tx, ty, extent)
            at = lambda ln: [(a * (mpp0 / mpp) + LAMP_MARGIN / mpp, b * (mpp0 / mpp) + LAMP_MARGIN / mpp) for a, b in px(ln)]
            for ring, holes, box, code in hs:
                if _seen(at, box, reach):
                    d.polygon(at(ring), fill=len(codes))
                    codes.append(code)
                    for hole in holes:
                        d.polygon(at(hole), fill=0)
        num = np.asarray(num)
        house = np.array(codes, np.uint8)[_spread(num, reach)]
        house[..., 2] += 128 * (num > 0).astype(np.uint8)
        img = np.dstack([np.hstack([np.dstack([rg, kind]), house]), np.full((SIZE, 2 * SIZE), 255, np.uint8)])
        out = io.BytesIO()
        Image.fromarray(img).save(out, "PNG", optimize=False, compress_level=1)
        return out.getvalue()

    def image(self, z, x, y, marble=True):
        """Flyover のタイル（z/x/y）の範囲を上から見た道路の PNG（SIZE px 四方、北が上）。赤: 道路（種類で明るさ）、
        緑: 高架（橋）、青: 投光器で照らされる範囲（AREAS）、アルファ: 夜の明るさ（Black Marble。取れなければ 160。
        marble が False なら取らない）。ズーム 13〜20。"""
        from PIL import Image, ImageDraw

        cover, mpp = self._cover(z, x, y)
        road = Image.new("L", (SIZE, SIZE), 0)
        bridge = Image.new("L", (SIZE, SIZE), 0)
        flood = Image.new("L", (SIZE, SIZE), 0)
        dr, db, df = ImageDraw.Draw(road), ImageDraw.Draw(bridge), ImageDraw.Draw(flood)
        items = []
        for tx, ty in cover:
            extent, rs, areas = self._parsed("roads", tx, ty)
            px = self._to_px(z, x, y, tx, ty, extent)
            for v, rings in areas:
                for outer, ring, box in rings:
                    if _seen(px, box, 4):
                        df.polygon(px(ring), fill=v if outer else 0)
            for cls, br, lines in rs:
                for ln, box in lines:
                    if _seen(px, box, ROADS[cls][0] / mpp + 4):
                        items.append((ROADS[cls][1], cls, br, px(ln)))
        items.sort(key=lambda it: it[0])                   # 細い道から描いて、太い道で上書きする
        for v, cls, br, pts in items:
            w = max(1, round(ROADS[cls][0] / mpp))
            if len(pts) >= 2:
                dr.line(pts, fill=v, width=w, joint="curve")
                if br:
                    db.line(pts, fill=255, width=w, joint="curve")
        try:
            light = self.night_light(z, x, y) if marble else Image.new("L", (SIZE, SIZE), 160)
        except (httpx.HTTPError, OSError):
            light = Image.new("L", (SIZE, SIZE), 160)
        # アルファが 0 の画素は、ブラウザーが画像を開くときに色を消すことがあるので 1 以上にする
        img = Image.merge("RGBA", (road, bridge, flood, light.point(lambda v: max(v, 1))))
        out = io.BytesIO()
        img.save(out, "PNG", optimize=False, compress_level=1)
        return out.getvalue()


# 車と電車を走らせる道（ways）: 車の走る道路の種類と、線路の種類（OpenMapTiles の transportation 層の class と subclass）
CAR_ROADS = ("motorway", "trunk", "primary", "secondary", "tertiary", "minor")
RAILS = ("rail", "light_rail", "narrow_gauge", "tram", "subway", "monorail")


def _clip(line, ext):
    """線をタイルの中（0〜ext の四角）で切る -> [(線, 始めを切ったか, 終わりを切ったか), ...]。ベクタータイルの線は
    となりのタイルへ少しはみ出しているので、ここで切り、となりのタイルの線と端で継げるようにする（継ぐのはビューア）"""
    out, cur = [], None
    for (x0, y0), (x1, y1) in zip(line, line[1:]):
        # Liang-Barsky
        t0, t1, dx, dy = 0.0, 1.0, x1 - x0, y1 - y0
        ok = True
        for p, q in ((-dx, x0), (dx, ext - x0), (-dy, y0), (dy, ext - y0)):
            if p == 0:
                if q < 0:
                    ok = False
                    break
            else:
                r = q / p
                if p < 0:
                    t0 = max(t0, r)
                else:
                    t1 = min(t1, r)
        if not ok or t0 > t1:
            if cur:
                out.append(cur)
                cur = None
            continue
        a = (x0 + dx * t0, y0 + dy * t0)
        b = (x0 + dx * t1, y0 + dy * t1)
        if cur is None:
            cur = [[a], t0 > 0, False]
        cur[0].append(b)
        if t1 < 1:
            cur[2] = True
            out.append(cur)
            cur = None
    if cur:
        out.append(cur)
    return [(pts, s, e) for pts, s, e in out if len(pts) >= 2]


def ways(data, x, y):
    """ズーム 14 のタイル（x, y）の、車の走る道路と線路（ビューアの gpu-traffic.js が車と電車を走らせる）。
    roads: [種類, 一方通行（1 は線の向き、-1 は逆、0 は両方）, 橋か, トンネルか, 始めを切ったか, 終わりを切ったか, [緯度, 経度, ...]]、
    rails: [種類, 側線などか（service）, 橋か, トンネルか, 始めを切ったか, 終わりを切ったか, [緯度, 経度, ...]]、
    stops: [種類（station・halt・tram_stop）, 名前, 緯度, 経度]（駅と停留場。poi 層）、left: 車が左側を走るか。緯度経度は度で 7 桁"""
    extent, fs = features(data, ("transportation", "poi"))
    n = 2 ** ZOOM

    def ll(p):
        lon = (x + p[0] / extent) / n * 360 - 180
        lat = math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * (y + p[1] / extent) / n))))
        return [round(lat, 7), round(lon, 7)]

    roads_out, rails_out, stops = [], [], []
    for name, tags, typ, lines in fs:
        if name == "poi":           # 駅と停留場（となりのタイルと重ならないよう、タイルの中の点だけ）
            if tags.get("class") == "railway" and tags.get("subclass") in ("station", "halt", "tram_stop") and lines:
                x0, y0 = lines[0][0]
                if 0 <= x0 < extent and 0 <= y0 < extent:
                    stops.append([tags["subclass"], tags.get("name") or ""] + ll((x0, y0)))
            continue
        if typ != 2:
            continue
        cls, sub = tags.get("class"), tags.get("subclass")
        br, tu = tags.get("brunnel") == "bridge", tags.get("brunnel") == "tunnel"
        if cls in CAR_ROADS:
            ow = tags.get("oneway") or 0
            kind = ("road", cls, int(ow))
        elif cls in ("rail", "transit") and sub in RAILS:
            kind = ("rail", sub, tags.get("service") or "")
        else:
            continue
        for ln in lines:
            for pts, s, e in _clip(ln, extent):
                coords = [c for p in pts for c in ll(p)]
                row = [kind[1], kind[2], br, tu, s, e, coords]
                (roads_out if kind[0] == "road" else rails_out).append(row)
    c = ll((extent / 2, extent / 2))
    return {"roads": roads_out, "rails": rails_out, "stops": stops, "left": left_hand(c[0], c[1])}
