"""地球儀のビューア（earth）の部品のうち、Apple のデータなしで確かめられるもののテスト。"""
import io
import json
import os
import struct

import numpy as np
from PIL import Image

from flyover import client as cl
from flyover import earth, glb, terrain
from flyover.c3m import C3M, Material, Mesh
from test_basic import _offline_client, _pb


def test_manifest_keeps_newest_version_and_ranges():
    # 地形（style 17）は版 0 と 32 の 2 つが載っていて、0 は 410 を返す
    old = _pb(1, b"https://a.invalid/tile") + _pb(3, 17) + _pb(5, _pb(1, 0))
    rng = (_pb(1, 0) + _pb(2, 0) + _pb(3, 127) + _pb(4, 127) + _pb(5, 7) + _pb(6, 7))
    us = (_pb(1, 408) + _pb(2, 2760) + _pb(3, 2583) + _pb(4, 3659) + _pb(5, 13) + _pb(6, 13))
    new = (_pb(1, b"https://b.invalid/tile") + _pb(3, 17)
           + _pb(5, _pb(1, 32) + _pb(2, rng) + _pb(2, us)))
    m = cl.Manifest(_pb(2, old) + _pb(2, new))
    assert m.versions[17] == 32
    assert m.styles[17] == "https://b.invalid/tile"
    assert m.ranges[17] == [(0, 0, 127, 127, 7, 7), (408, 2760, 2583, 3659, 13, 13)]

    c = object.__new__(cl.Client)
    c.manifest = m
    assert c.dtm_zooms() == [7, 13]
    assert c.dtm_available(100, 50, 7)
    assert not c.dtm_available(100, 50, 8)
    assert c.dtm_available(1000, 3000, 13) and not c.dtm_available(3000, 3000, 13)


def test_strict_region_of_tile():
    r = {"name": "Reg_z9_454_201", "region": 2, "version": 1, "lat": 35.9, "lon": 139.4}
    c = _offline_client([r])
    assert c.region_of_tile(454 << 4, 201 << 4, 13, strict=True) is r
    assert c.region_of_tile(0, 0, 13, strict=True) is None
    assert c.region_of_tile(0, 0, 13) is r          # strict でなければいちばん近い地域
    assert c.covered() == [(454, 201)]


def _jpeg():
    out = io.BytesIO()
    Image.new("RGB", (4, 4), (200, 100, 50)).save(out, "JPEG")
    return out.getvalue()


def _read_glb(b):
    magic, version, length = struct.unpack_from("<4sII", b, 0)
    assert (magic, version, length) == (b"glTF", 2, len(b))
    jl, jt = struct.unpack_from("<I4s", b, 12)
    assert jt == b"JSON"
    g = json.loads(b[20:20 + jl])
    bl, bt = struct.unpack_from("<I4s", b, 20 + jl)
    assert bt == b"BIN\0" and len(b) == 28 + jl + bl
    return g, b[28 + jl:]


def _accessor(g, bin_, i, dtype, width):
    a = g["accessors"][i]
    v = g["bufferViews"][a["bufferView"]]
    arr = np.frombuffer(bin_, dtype, a["count"] * width, v["byteOffset"])
    return arr.reshape(-1, width) if width > 1 else arr


def test_tile_glb_layout():
    # 三角形 2 つ（材質 0 と 1 に 1 つずつ）、局所座標を 90 度回して地心座標へ
    V = np.array([[0, 0, 0], [10, 0, 0], [0, 10, 0], [10, 10, 5]], np.float32)
    UV = np.array([[0, 0], [1, 0], [0, 1], [1, 1]], np.float32)
    mesh = Mesh(V, UV, {0: np.array([[0, 1, 2]], np.int32), 1: np.array([[1, 3, 2]], np.int32)})
    rot = np.array([[0, -1, 0], [1, 0, 0], [0, 0, 1]], float)
    trans = np.array([-3730288.4, 3519283.2, 3779547.7])
    c = C3M(rot, trans, [Material(_jpeg(), "jpeg"), Material(_jpeg(), "jpeg")], [mesh])

    g, bin_ = _read_glb(glb.tile_glb([c]))
    assert g["extensionsRequired"] == ["KHR_mesh_quantization"]
    node = g["nodes"][0]
    origin, scale = np.array(node["translation"]), np.array(node["scale"])
    prims = g["meshes"][0]["primitives"]
    assert len(prims) == 2 and len(g["images"]) == 2 and len(g["materials"]) == 2
    for p, F in zip(prims, ([0, 1, 2], [1, 3, 2])):
        a = g["accessors"][p["attributes"]["POSITION"]]
        assert a["componentType"] == glb.INT16 and g["bufferViews"][a["bufferView"]]["byteStride"] == 8
        P = _accessor(g, bin_, p["attributes"]["POSITION"], "<i2", 4)[:, :3]   # 1 頂点 8 バイト
        assert (P.min(0) == a["min"]).all() and (P.max(0) == a["max"]).all()
        uv = _accessor(g, bin_, p["attributes"]["TEXCOORD_0"], "<u2", 2) / 65535
        idx = _accessor(g, bin_, p["indices"], "<u2", 1)
        assert g["accessors"][p["indices"]]["count"] == 3        # 三角形 1 つ = 3 つの番号
        want = c.to_ecef(V[F])
        assert np.allclose(P[idx] * scale + origin, want, atol=scale[0])
        assert np.allclose(uv[idx], np.c_[UV[F][:, 0], 1 - UV[F][:, 1]], atol=1e-4)   # glTF は v が下向き
    assert glb.tile_glb([C3M(rot, trans, [], [])]) is None


def test_tile_glb_shrinks_images_to_power_of_two():
    # Cesium は 2 のべき乗でない画像を広げるので、縦横それぞれ 1 つ下の 2 のべき乗に縮めておく
    out = io.BytesIO()
    Image.new("RGB", (100, 60), (200, 100, 50)).save(out, "JPEG")
    mesh = Mesh(np.array([[0, 0, 0], [10, 0, 0], [0, 10, 0]], np.float32),
                np.array([[0, 0], [1, 0], [0, 1]], np.float32), {0: np.array([[0, 1, 2]], np.int32)})
    c = C3M(np.eye(3), np.array([-3730288.4, 3519283.2, 3779547.7]),
            [Material(out.getvalue(), "jpeg"), Material(_jpeg(), "jpeg")], [mesh])
    g, bin_ = _read_glb(glb.tile_glb([c]))
    v = g["bufferViews"][g["images"][0]["bufferView"]]
    img = Image.open(io.BytesIO(bin_[v["byteOffset"]:v["byteOffset"] + v["byteLength"]]))
    assert img.size == (64, 32)
    assert glb._jpeg_pot(c.materials[1], 85) == c.materials[1].image     # 4 x 4 はそのまま


def _heic(config, data, w, h):
    """HEVC の 1 コマだけの HEIC（新しい Flyover の画像と同じ並び）。"""
    def box(t, body):
        return struct.pack(">I4s", 8 + len(body), t) + body

    def full(t, body, v=0):
        return box(t, bytes([v, 0, 0, 0]) + body)

    def build(off):
        infe = full(b"infe", struct.pack(">HH4s", 1, 0, b"hvc1"), 2)
        ipco = box(b"ipco", box(b"hvcC", config) + full(b"ispe", struct.pack(">II", w, h)))
        iprp = box(b"iprp", ipco + full(b"ipma", struct.pack(">IHB", 1, 1, 2) + b"\x81\x02"))
        iloc = full(b"iloc", b"\x44\x00" + struct.pack(">HHHHII", 1, 1, 0, 1, off, len(data)))
        meta = full(b"meta", full(b"hdlr", b"\0" * 4 + b"pict" + b"\0" * 13) + full(b"pitm", b"\0\1")
                    + full(b"iinf", struct.pack(">H", 1) + infe) + iprp + iloc)
        return box(b"ftyp", b"heic\0\0\0\0mif1heic") + meta
    head = build(0)
    return build(len(head) + 8) + box(b"mdat", data)


def test_tile_glb_hevc():
    # hevc なら、HEIC の画像は JPEG にせず、HEVC の設定とコマを extras.hevc に入れる
    config, data = bytes(range(1, 24)), b"\0\0\0\5" + b"frame"
    heic = _heic(config, data, 96, 64)
    assert glb.heif_hevc(heic) == (config, data, 96, 64)
    assert glb.heif_hevc(heic[:40]) is None
    mesh = Mesh(np.array([[0, 0, 0], [10, 0, 0], [0, 10, 0]], np.float32),
                np.array([[0, 0], [1, 0], [0, 1]], np.float32), {0: np.array([[0, 1, 2]], np.int32)})
    c = C3M(np.eye(3), np.array([-3730288.4, 3519283.2, 3779547.7]), [Material(heic, "heic")], [mesh])
    g, bin_ = _read_glb(glb.tile_glb([c], hevc=True))
    assert "images" not in g and "textures" not in g
    h = g["materials"][0]["extras"]["hevc"]
    part = lambda i: bin_[g["bufferViews"][i]["byteOffset"]:][:g["bufferViews"][i]["byteLength"]]
    assert (part(h["config"]), part(h["data"]), h["width"], h["height"], h["slab"]) == (config, data, 96, 64, 0)
    p = g["meshes"][0]["primitives"][0]
    slab = g["accessors"][p["attributes"]["_SLAB"]]
    pos = g["accessors"][p["attributes"]["POSITION"]]
    assert slab["bufferView"] == pos["bufferView"] and slab["byteOffset"] == 6
    assert (_accessor(g, bin_, p["attributes"]["POSITION"], "<i2", 4)[:, 3] == 0).all()


def test_mercator_px_and_grid():
    # ズーム 0 の 256 px の中心は (0, 0) 度。画素の中心が整数
    fx, fy = terrain.mercator_px(0.0, 0.0, 0)
    assert np.isclose(fx, 127.5) and np.isclose(fy, 127.5)
    lat, lon = terrain.tile_grid(1, 3, 0)          # 東の端、北半分
    assert lat.shape == (terrain.SIZE, terrain.SIZE)
    assert lat[0, 0] == 90 and lat[-1, 0] == 0
    assert lon[0, 0] == 90 and lon[0, -1] == 180


def _dtm_png(value, base):
    """Apple の地形の PNG と同じ形: 16 bit の値（高さ - 基準）× 4 と、IEND の後ろに基準と倍率。"""
    png = io.BytesIO()
    Image.fromarray(np.full((256, 256), (value - base) * 4, np.uint16)).save(png, "PNG")
    return png.getvalue() + struct.pack("<2f", base, 0.25) + bytes([16, 1, 12, 0])


def test_decode_dtm_uses_base_after_iend():
    assert np.allclose(terrain.decode_dtm(_dtm_png(318.5, 292.15)), 318.5, atol=0.25)   # 0.25 m 刻み
    assert np.allclose(terrain.decode_dtm(_dtm_png(-10, -37.2)), -10, atol=0.25)


class _FakeClient:
    def __init__(self, value):
        self.png, self.calls = _dtm_png(value, 60.0), []

    def dtm_zooms(self):
        return [7, 11]

    def dtm_available(self, x, y, z):
        return z in (7, 11)

    def dtm(self, x, y, z):
        self.calls.append((x, y, z))
        return self.png


def _flat_geoid(h):
    g = object.__new__(terrain.Geoid)
    g.grid = np.full((721, 1441), h, np.float32)
    return g


def test_terrain_heights():
    fake = _FakeClient(100)                  # どこも楕円体高 100 m（地形の高さは楕円体高）
    t = terrain.Terrain(fake, _flat_geoid(30), lambda fn, items: [fn(k) for k in items])
    # 金沢のあたり、レベル 10（ズーム 11 の地形を使う）
    size = 180 / 2 ** 10
    x, y = int((136.67 + 180) / size), int((90 - 36.57) / size)
    h, leaf = t.heights(10, x, y)
    assert h.dtype == np.float32 and h.shape == (65, 65)
    assert np.allclose(h, 100 - terrain.DROP)
    assert not leaf and {z for _, _, z in fake.calls} == {11}
    assert t.heights(12, x * 4, y * 4)[1]    # ズーム 11 より細かい地形はないので、ここで打ち止め
    # 遠いとき（レベル 3）は地形を取らずジオイドだけ
    fake.calls.clear()
    h, leaf = t.heights(3, 14, 3)
    assert np.allclose(h, 30 - terrain.DROP) and not fake.calls and not leaf


def test_fetch_heights_requests_only_needed_slabs():
    from flyover.earth import fetch_heights

    def fake(present):
        asked = []

        def get_many(hs):
            asked.extend(hs)
            return [b"x" if h in present else None for h in hs]
        return asked, get_many

    asked, get = fake({0})
    assert fetch_heights(14, get) == [b"x"] and asked == [0]            # ズーム 15 以下は h = 0 だけ
    asked, get = fake({0})
    assert fetch_heights(16, get) == [b"x", None] and asked == [0, 1]
    asked, get = fake({0, 1, 4})                                        # h = 1 があれば続きも見る
    assert len(fetch_heights(16, get)) == 6 and asked == [0, 1, 2, 3, 4, 5]
    asked, get = fake({0, 2})
    assert fetch_heights(18, get) == [b"x", None, b"x", None] and asked == [0, 1, 2, 3]
    asked, get = fake({0, 3, 5})                                        # 飛び飛びでも拾う
    assert fetch_heights(20, get)[5] == b"x" and asked == list(range(8))


def test_fetch_heights_r3d_looks_past_empty_4_to_7():
    from flyover.earth import fetch_heights

    def fake(present):
        asked = []

        def get_many(hs):
            asked.extend(hs)
            return [b"x" if h in present else None for h in hs]
        return asked, get_many

    # 麻布台の森 JP タワー（0〜3 の上は 4〜7 が空で、8〜14 に続く）
    tower = {0, 1, 2, 3, *range(8, 15)}
    asked, get = fake(tower)
    raws = fetch_heights(20, get, r3d=True)
    assert {h for h, b in enumerate(raws) if b} == tower and asked == list(range(16))
    asked, get = fake(tower)
    assert len(fetch_heights(20, get)) == 8 and asked == list(range(8))     # C3M は今までどおり 4〜7 で止める
    # 0〜3 がすべて空で、12・14・15 だけにある（東京タワーの上のほう）。15 にあるので 16〜19 も見る
    asked, get = fake({12, 14, 15})
    assert len(fetch_heights(20, get, r3d=True)) == 20 and asked == list(range(20))
    # 4〜7 に続くタイルも拾う
    asked, get = fake({0, 1, 2, 3, 4, 5})
    assert fetch_heights(20, get, r3d=True)[5] == b"x" and asked == list(range(16))
    # 3 が空なら 4 より上は見ない（今までどおり）
    asked, get = fake({0, 1})
    assert len(fetch_heights(20, get, r3d=True)) == 4 and asked == [0, 1, 2, 3]
    # ズーム 16 以下は今までどおり
    asked, get = fake(set())
    assert fetch_heights(15, get, r3d=True) == [None] and asked == [0]


def test_net_sends_a_second_request_when_slow(monkeypatch):
    import asyncio
    import time

    monkeypatch.setattr(cl, "HEDGE", 0.05)
    calls, cancelled = [], []

    class Http:
        async def request(self, method, url):
            calls.append(url)
            if len(calls) == 1:          # 1 本目はなかなか返ってこない
                try:
                    await asyncio.sleep(5)
                except asyncio.CancelledError:
                    cancelled.append(url)
                    raise
                return "slow"
            return "fast"

    net = cl.Net(Http())
    n = iter(range(10))
    t = time.time()
    assert net.get(lambda: f"https://example.invalid/tile?try={next(n)}") == "fast"
    assert calls == ["https://example.invalid/tile?try=0", "https://example.invalid/tile?try=1"]
    assert time.time() - t < 2
    time.sleep(0.1)
    assert cancelled == ["https://example.invalid/tile?try=0"]     # 遅いほうは取りやめる


def test_net_limits_streams_and_retries(monkeypatch):
    import asyncio

    import httpx

    monkeypatch.setattr(cl.Net, "STREAMS", 3)
    state = {"open": 0, "most": 0, "calls": 0}

    class Http:
        async def request(self, method, url):
            state["calls"] += 1
            if url.endswith("flaky") and state["calls"] == 1:
                raise httpx.RemoteProtocolError("connection lost")      # 1 回目だけ失敗
            state["open"] += 1
            state["most"] = max(state["most"], state["open"])
            await asyncio.sleep(0.02)
            state["open"] -= 1
            return url

    net = cl.Net(Http())
    assert net.get(lambda: "https://example.invalid/flaky") == "https://example.invalid/flaky"
    from concurrent.futures import ThreadPoolExecutor
    got = list(ThreadPoolExecutor(10).map(lambda i: net.get(lambda: f"u{i}"), range(10)))
    assert got == [f"u{i}" for i in range(10)] and state["most"] <= 3    # 同時に出すのは STREAMS まで


def test_tile_glb_skips_edge_transition_meshes():
    # Flyover の範囲の端にある、平らな地図につなぐための帯（種類 4）と面（種類 3）は入れない
    V = np.array([[0, 0, 0], [10, 0, 0], [0, 10, 0]], np.float32)
    UV = np.array([[0, 0], [1, 0], [0, 1]], np.float32)
    F = {0: np.array([[0, 1, 2]], np.int32)}
    rot, trans = np.eye(3), np.array([-3730288.4, 3519283.2, 3779547.7])
    mats = [Material(_jpeg(), "jpeg")]
    main, band, plane = Mesh(V, UV, F, kind=0), Mesh(V + 5, UV, F, kind=4), Mesh(V - 40, UV, F, kind=3)
    g, _ = _read_glb(glb.tile_glb([C3M(rot, trans, mats, [main, band, plane])]))
    assert len(g["meshes"][0]["primitives"]) == 1
    assert glb.tile_glb([C3M(rot, trans, mats, [band, plane])]) is None     # 帯だけのタイルは空


def test_net_gives_up_on_stuck_requests_and_reconnects(monkeypatch):
    import asyncio
    import time

    monkeypatch.setattr(cl, "HEDGE", 0.02)
    monkeypatch.setattr(cl.Net, "TIMEOUT", 0.2)
    calls, closed = [], []

    class Stuck:                          # 接続ごと止まっている: 何も返らない
        async def request(self, method, url):
            calls.append(url)
            await asyncio.sleep(30)

        async def aclose(self):
            closed.append(self)

    class Fresh:
        async def request(self, method, url):
            calls.append(url)
            return "ok"

    stuck = Stuck()
    net = cl.Net(stuck)
    net._make = Fresh                    # 張り直すとつながる
    t = time.time()
    assert net.get(lambda: "u") == "ok"
    assert time.time() - t < 2           # 60 秒待たない
    assert closed == [stuck] and isinstance(net.http[0], Fresh)


def test_net_holds_ground_requests_while_many_tiles_load(monkeypatch):
    import asyncio

    monkeypatch.setattr(cl.Net, "BUSY", 2)
    monkeypatch.setattr(cl.Net, "GROUND_BUSY", 1)
    order = []

    class Http:
        async def request(self, method, url):
            await asyncio.sleep(0.2 if url.startswith("tile") else 0.1)
            order.append(url)
            return url

    net = cl.Net(Http())
    from concurrent.futures import ThreadPoolExecutor
    pool = ThreadPoolExecutor(8)
    tiles = [pool.submit(net.get, (lambda i=i: f"tile{i}")) for i in range(3)]
    import time
    time.sleep(0.05)
    ground = [pool.submit(net.get, (lambda i=i: f"sat{i}"), "GET", "ground") for i in range(3)]
    for f in tiles + ground:
        f.result()
    # タイルを取っている間、地面の画像は 1 本ずつしか出ない（3 本目が届くのはタイルの後になる
    # こともあるが、3 本とも先に全部届くことはない）
    first_tile = order.index("tile0")
    assert sum(u.startswith("sat") for u in order[:first_tile]) < 3


def test_net_warm_opens_all_connections():
    import asyncio

    seen = []

    class Http:
        def __init__(self, idx, fail=False):
            self.idx, self.fail = idx, fail

        async def request(self, method, url):
            seen.append((self.idx, method, url))
            await asyncio.sleep(0.01)
            if self.fail:
                raise RuntimeError("boom")
            return "ok"

    net = cl.Net(Http(0))
    net.http = [Http(0), Http(1, fail=True), Http(2)]
    fut = net.warm("https://example.invalid/c3m")
    fut.result(timeout=5)
    assert sorted(seen) == [
        (0, "HEAD", "https://example.invalid/c3m"),
        (1, "HEAD", "https://example.invalid/c3m"),
        (2, "HEAD", "https://example.invalid/c3m"),
    ]
    assert net.stats["get"] == 0 and net.stats["sent"] == 0


def test_net_ground_lane_wakes_immediately_on_event(monkeypatch):
    import asyncio
    import time
    from concurrent.futures import ThreadPoolExecutor

    monkeypatch.setattr(cl.Net, "BUSY", 1)
    monkeypatch.setattr(cl.Net, "GROUND_BUSY", 0)
    released_at = {}
    started_ground = {}

    class Http:
        async def request(self, method, url):
            if url == "bulk":
                await asyncio.sleep(0.06)
                released_at["t"] = time.perf_counter()
                return "bulk"
            started_ground["t"] = time.perf_counter()
            return "ground"

    net = cl.Net(Http())
    with ThreadPoolExecutor(2) as pool:
        f_bulk = pool.submit(net.get, lambda: "bulk", "GET", "bulk")
        time.sleep(0.02)
        f_ground = pool.submit(net.get, lambda: "ground", "GET", "ground")
        assert f_bulk.result() == "bulk"
        assert f_ground.result() == "ground"
    # 50 ms ポーリングではなく Event で即時起床する（遅延は数 ms 以内）
    assert started_ground["t"] - released_at["t"] < 0.03


def test_client_tile_cached_and_r3d_single_flight(tmp_path):
    import threading
    import time
    from concurrent.futures import ThreadPoolExecutor

    c = object.__new__(cl.Client)
    c.cache_dir = str(tmp_path)
    c.nocache = False
    c._tile_locks, c._tile_locks_lock = {}, threading.Lock()
    c._r3d = ("https://example.invalid/r3d", 7)

    c3m_calls = []
    r3d_calls = []

    def fake_tile(region, x, y, z, h):
        c3m_calls.append((x, y, z, h))
        time.sleep(0.05)
        return b"C3M-DATA"

    def fake_r3d(region, x, y, z, h, lane):
        r3d_calls.append((x, y, z, h))
        time.sleep(0.05)
        return b"R3D-DATA"

    c.tile = fake_tile
    c.r3d_tile = fake_r3d
    region = {"region": 1, "version": 2}

    with ThreadPoolExecutor(8) as pool:
        res1 = list(pool.map(lambda _: c.tile_cached(region, 10, 20, 17, 0), range(8)))
        res2 = list(pool.map(lambda _: c.r3d_tile_cached(region, 10, 20, 17, 0), range(8)))
    assert res1 == [b"C3M-DATA"] * 8 and len(c3m_calls) == 1
    assert res2 == [b"R3D-DATA"] * 8 and len(r3d_calls) == 1
    assert c._tile_locks == {}          # 取り終えた鍵は残らない


def test_client_style_tile_single_flight(tmp_path):
    import threading
    import time
    from concurrent.futures import ThreadPoolExecutor
    from types import SimpleNamespace

    c = object.__new__(cl.Client)
    c.cache_dir = str(tmp_path)
    c._tile_locks, c._tile_locks_lock = {}, threading.Lock()
    c.manifest = SimpleNamespace(versions={17: 32}, styles={17: "https://example.invalid/dtm"})
    calls = []

    def fake_get(url, lane="bulk"):
        calls.append(url)
        time.sleep(0.05)
        return SimpleNamespace(status_code=200, content=b"PNG", raise_for_status=lambda: None)

    c._get = fake_get
    with ThreadPoolExecutor(8) as pool:
        res = list(pool.map(lambda _: c._style_tile(17, 1804, 807, 11, "png"), range(8)))
    assert res == [b"PNG"] * 8 and len(calls) == 1
    assert c._tile_locks == {}


def test_client_r3d_heights_prefetches_neighbor_indices(tmp_path):
    import contextlib
    import threading
    from types import SimpleNamespace

    c = object.__new__(cl.Client)
    c.cache_dir = str(tmp_path)
    c._r3d = ("https://example.invalid/r3d", 7)
    c._r3d_index = ("https://example.invalid/idx", 3)
    c._indexes, c._index_lock, c._index_locks = {}, threading.Lock(), {}
    c._prefetching = set()
    c._prefetch_pool = None

    loaded = []
    done_ev = threading.Event()

    def fake_load(iz, ix, iy, lane="bulk"):
        loaded.append((iz, ix, iy))
        if len(loaded) >= 5:
            done_ev.set()
        return {(17, 160, 320): [0, 1]} if (iz, ix, iy) == (13, 10, 20) else {}

    c._load_index = fake_load
    c._net = SimpleNamespace(turn=lambda alone: contextlib.nullcontext())
    assert c.r3d_heights(160, 320, 17) == [0, 1]
    assert done_ev.wait(timeout=3.0)
    if c._prefetch_pool is not None:
        c._prefetch_pool.shutdown(wait=True)
    assert set(loaded) == {(13, 10, 20), (13, 9, 20), (13, 11, 20), (13, 10, 19), (13, 10, 21)}
    assert len(loaded) == 5


def test_net_turn_waits_for_visible_tiles():
    """裏のもの（lane="back"）は、見えているタイルを取っている間は BACK_BUSY 本まで。alone なら 1 本も取らない"""
    import threading
    import time

    net = cl.Net(object())
    net.QUIET = 0.05
    net.active["bulk"] = 1
    now, most, count, lock = [0], [0], [0], threading.Lock()

    def back(alone):
        with net.turn(alone):
            with lock:
                now[0] += 1
                most[0] = max(most[0], now[0])
                count[0] += 1
            time.sleep(0.02)
            with lock:
                now[0] -= 1

    waiting = [threading.Thread(target=back, args=(True,)) for _ in range(3)]
    [t.start() for t in waiting]
    time.sleep(0.15)
    assert count[0] == 0
    ts = [threading.Thread(target=back, args=(False,)) for _ in range(6)]
    [t.start() for t in ts]
    [t.join(3) for t in ts]
    assert count[0] == 6 and most[0] <= net.BACK_BUSY
    net.active["bulk"] = 0              # 見えているタイルを取り終えたら動く
    [t.join(3) for t in waiting]
    assert count[0] == 9


def _die_once(path):
    """1 回目だけ、作業プロセスごと落ちる（印のファイルを残す）"""
    if not os.path.exists(path):
        open(path, "w").close()
        os._exit(3)
    return "ok"


def test_workers_restart_after_a_process_dies(tmp_path):
    w = earth.Workers(2, int)
    try:
        assert w.run(_die_once, str(tmp_path / "died")) == "ok"      # 落ちた仕事は、作り直してやり直す
        assert w.run(abs, -4) == 4                                   # そのあとの仕事も動く
    finally:
        w.pool.shutdown()
