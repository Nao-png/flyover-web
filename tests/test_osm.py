"""夜景用の地図の画像（flyover/osm.py）のうち、街灯の位置と店の集まり具合のテスト。"""
import io
import math

import numpy as np
from PIL import Image

from flyover import osm

Z, X, Y = 14, 14551, 6451          # 東京のあたり


def _osm(tmp_path, monkeypatch, feats):
    monkeypatch.setattr(osm, "features", lambda data, layers: (4096, [f for f in feats if f[0] in layers]))
    o = osm.OSM(str(tmp_path))
    monkeypatch.setattr(o, "tile", lambda x, y: b"")
    return o


def _metre():
    """1 m がタイルの座標（0〜4096）でいくつか"""
    lat = math.atan(math.sinh(math.pi * (1 - 2 * (Y + 0.5) / (1 << Z))))
    return 4096 * (1 << Z) / (osm.CIRC * math.cos(lat))


def test_lamps_stand_beside_the_road_and_not_in_junctions(tmp_path, monkeypatch):
    road = lambda cls, *pts: ("transportation", {"class": cls}, 2, [list(pts)])
    o = _osm(tmp_path, monkeypatch, [road("primary", (0, 2000), (4096, 2000)), road("minor", (2000, 0), (2000, 4096)),
                                     road("service", (0, 1000), (4096, 1000))])
    _, pts = o._parsed("lamps", X, Y)
    m = _metre()
    big = pts[pts[:, 2] >= 3]
    # 広い道の街灯は、両側の端（幅 16 m の半分 + 0.5 m）に、片側 30 m おき
    assert np.allclose(np.abs(big[:, 1] - 2000) / m, 8.5, atol=0.01)
    assert abs(len(big) - 2 * 4096 / m / 30) <= 3
    # 細い道の街灯は、広い道の上（交差点の中）にない。私道（service）には置かない
    small = pts[pts[:, 2] < 3]
    assert len(small) and (np.abs(small[:, 1] - 2000) / m > 7.5).all()
    by_service = pts[np.abs(pts[:, 1] - 1000) / m < 5]
    assert (np.abs(by_service[:, 0] - 2000) / m < 4).all()
    # どの 2 つも 9 m より近くない
    d = np.hypot(*(pts[:, None, :2] - pts[None, :, :2]).transpose(2, 0, 1)) / m
    assert d[~np.eye(len(pts), dtype=bool)].min() >= 9 - 1e-6


def test_lamp_image_points_to_the_nearest_lamp_across_tiles(tmp_path, monkeypatch):
    o = _osm(tmp_path, monkeypatch, [("transportation", {"class": "primary"}, 2, [[(0, 2000), (4096, 2000)]])])
    _, pts = o._parsed("lamps", X, Y)
    z, k = 18, 16
    n = 1 << z
    lat = math.atan(math.sinh(math.pi * (1 - 2 * (Y * k + 7.5) / n)))
    width = osm.CIRC * math.cos(lat) / n                    # タイルの幅 [m]
    for tx in (X * k + 3, X * k + 4):                       # となり合う 2 枚
        im = np.asarray(Image.open(io.BytesIO(o.lamps(z, tx, Y * k + 7))))
        assert im.shape == (256, 512, 4) and (im[..., 3] == 255).all()      # 右半分は建物
        lamp = (pts[:, :2] / 4096 * k - [tx - X * k, 7]) * width      # タイルの北西の角から [m]
        step = (width + 2 * osm.LAMP_MARGIN) / 256
        for j, i in ((128, 128), (100, 5), (110, 250), (118, 60)):
            p = np.array([i + 0.5, j + 0.5]) * step - osm.LAMP_MARGIN
            d = lamp - p
            best = d[np.hypot(*d.T).argmin()]
            if np.hypot(*best) < osm.LAMP_REACH - 0.5:
                assert im[j, i, 2] > 0
                got = (im[j, i, :2] / 255 * 2 - 1) * osm.LAMP_REACH
                assert np.allclose(got, best, atol=0.15)
            elif np.hypot(*best) > osm.LAMP_REACH + 0.5:
                assert im[j, i, 2] == 0


def test_areas_light_up_where_shops_gather(tmp_path, monkeypatch):
    poi = lambda x, y, **t: ("poi", t, 1, [[(x, y)]])
    m = _metre()
    many = [poi(1000 + 6 * m * i, 1000 + 6 * m * j, **{"class": "restaurant"}) for i in range(5) for j in range(5)]
    o = _osm(tmp_path, monkeypatch, many + [poi(3000, 3000, **{"class": "shop"}), poi(3000, 1000, **{"class": "school"}),
                                            poi(1000, 3000, **{"class": "shop", "level": "-1"})])
    g = np.asarray(Image.open(io.BytesIO(o.areas(Z, X, Y))))[..., 1]
    at = lambda x, y: int(g[int(y / 16), int(x / 16)])
    assert at(1000 + 12 * m, 1000 + 12 * m) > 240           # 店が集まる所
    assert 100 < at(3000, 3000) < 200                       # 1 軒だけ
    assert at(3000, 1000) == 0 and at(1000, 3000) == 0      # 学校と、地下の店
    assert at(2000, 2000) == 0


def test_bridge_lamps_stand_on_the_deck(tmp_path, monkeypatch):
    o = _osm(tmp_path, monkeypatch, [("transportation", {"class": "motorway", "brunnel": "bridge"}, 2, [[(0, 2000), (4096, 2000)]])])
    _, pts = o._parsed("lamps", X, Y)
    assert len(pts) and set(pts[:, 2]) <= {5, 6}
    assert (np.abs(pts[:, 1] - 2000) / _metre() < osm.ROADS["motorway"][0] / 2).all()


def _block(x, y, w, h, m, deg=0):
    """真ん中が (x, y)、幅 w・奥行き h [m] の建物の輪（画面で時計回り）。deg だけ左へ回す"""
    c, s = math.cos(math.radians(deg)), math.sin(math.radians(deg))
    pts = [(-w / 2, -h / 2), (w / 2, -h / 2), (w / 2, h / 2), (-w / 2, h / 2)]
    r = [(round(x + (a * c + b * s) * m), round(y + (-a * s + b * c) * m)) for a, b in pts]
    return ("building", {}, 3, [r + r[:1]])


def test_houses_keep_their_number_across_tiles(monkeypatch):
    m = _metre()
    at = lambda x: lambda data, layers: (4096, [_block(x, 2000, 20, 12, m)])
    monkeypatch.setattr(osm, "features", at(4096 + 10))          # 右どなりのタイルにある建物が、左のタイルにも入っている
    left = osm.houses(b"", 1 << Z, X, Y)[1]
    monkeypatch.setattr(osm, "features", at(10))
    right = osm.houses(b"", 1 << Z, X + 1, Y)[1]
    assert left[0][3] == right[0][3]


def test_houses_know_direction_and_size(monkeypatch):
    m = _metre()
    feats = [_block(1000, 1000, 60, 60, m, 30), _block(2000, 1000, 8, 7, m)]
    monkeypatch.setattr(osm, "features", lambda data, layers: (4096, feats))
    (_, _, _, big), (_, _, _, small) = osm.houses(b"", 1 << Z, X, Y)[1]      # 広い建物から順
    assert abs((big[2] - 1) / 126 * 90 - 30) < 1
    assert big[1] // 5 % 8 == 5 and small[1] // 5 % 8 == 0                   # 3,600 m² と 56 m²
    assert big[1] % 5 == small[1] % 5 == 0                                   # 正方形の建物に外廊下はない
    # 東西に長い建物の外廊下は、あれば北の壁（東から左回りに 90°）
    feats[:] = [_block(300 * i, 1000, 50, 12, m) for i in range(1, 12)]
    faces = set()
    for *_, (_, kind, ang) in osm.houses(b"", 1 << Z, X, Y)[1]:
        if kind % 5:
            faces.add(round((ang - 1) / 126 * 90 + 90 * (kind % 5 - 1)) % 360)
    assert faces == {90}


def test_house_image_covers_the_walls(tmp_path, monkeypatch):
    m = _metre()
    x0, y0 = 2048 + 128, 2048 + 128                                          # ズーム 18 のタイルの真ん中
    o = _osm(tmp_path, monkeypatch, [_block(x0, y0, 30, 20, m)])
    im = np.asarray(Image.open(io.BytesIO(o.lamps(18, X * 16 + 8, Y * 16 + 8))))[:, 256:]
    mpp = (4096 / 16 / m + 2 * osm.LAMP_MARGIN) / 256
    at = lambda east, north: tuple(im[int(128 - north / mpp), int(128 + east / mpp), :3])
    r, g, b = at(0, 0)
    assert b > 128                                                           # 輪郭の内側
    assert at(15 + 6, 0) == at(0, 10 + 6) == (r, g, b - 128)                  # 輪郭の 8 m 外まで同じ建物
    assert at(15 + 10, 0) == (0, 0, 0)
    coarse = np.asarray(Image.open(io.BytesIO(o.lamps(14, X, Y))))[:, 256:]
    assert not coarse[..., :3].any()                                         # 粗いタイルには入れない


def test_one_road_has_one_lamp_color(monkeypatch):
    """番号の同じ道は、線が分かれていても、となりのタイルでも、街灯の色が同じ"""
    def data(k):
        ys = range(300, 4000, 400)
        roads = [("transportation", {"class": "primary"}, 2, [[(a, y), (a + 2048, y)]]) for y in ys for a in (0, 2048)]
        return roads + [("transportation_name", {"class": "primary", "ref": str(y)}, 2, [[(0, y), (4096, y)]]) for y in ys]
    monkeypatch.setattr(osm, "features", lambda d, layers: (4096, [f for f in data(0) if f[0] in layers]))
    colors = []
    for tx in (X // 8 * 8, X // 8 * 8 + 1):
        pts = osm.lamps(b"", 1 << Z, tx, Y)[1]
        by_road = [set(pts[np.abs(pts[:, 1] - y) < 100][:, 2]) for y in range(300, 4000, 400)]
        assert all(len(c) == 1 for c in by_road)
        colors.append(by_road)
    assert colors[0] == colors[1] and len({min(c) for c in colors[0]}) == 2      # 白い道と橙の道がある
