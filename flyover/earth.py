"""地球儀のビューア（Google Earth のように、地球全体から寄っていくと Flyover が見える）の
サーバー。ビューアの一式（earth/）と、次の API を配る:

    /api/config                        Flyover のある地域（ズーム 9 のタイル）など
    /api/flyover/<z>/<x>/<y>.glb       Flyover のタイル（高さ区分をまとめた glb）。ないときは 204
    /api/c3m/<z>/<x>/<y>.bin           古い Flyover のタイルの C3M を、Apple から受け取ったまま（高さ区分を
                                       まとめたもの。形は Earth.c3m_raw を見よ）。ないときは 204
    /api/r3d/<z>/<x>/<y>.bin           新しい Flyover のタイルの R3D を、同じく受け取ったまま（--r3d のとき）。
                                       ないときは 204（ビューアは /api/c3m/ を使う）。?shade=1 なら、そのあとに材質
                                       ごとの日の当たり方の画像を付ける（&night=1 ならガラスの地図も。shade_block を見よ）
    /api/roads|areas|lights|roaddir|lamps/<z>/<x>/<y>.png
                                       夜景の画像（道路、範囲、夜の明るさ、道路の向き。Earth.night_image を見よ）
    /api/sat/<z>/<x>/<y>.jpg           衛星画像
    /api/terrain/<level>/<x>/<y>.bin   地形（地理座標のタイル、65 x 65 の float32 の楕円体高と、
                                       これより細かいタイルがないとき 1 になる float32 が 1 つ）
    /api/search?q=...                  地名の検索（OpenStreetMap の Nominatim に中継）

取得したものは cache/ に保存し、次からはそれを使う。r3d=True なら、Flyover のタイルに iOS 27 の
新しい Flyover（style 98、flyover/r3d.py）を使い、そのタイルがないか読めないときは C3M にする。
"""
import asyncio
import hashlib
import http.server
import json
import mimetypes
import multiprocessing
import os
import re
import socketserver
import struct
import sys
import threading
import time
import traceback
from concurrent.futures import ProcessPoolExecutor, ThreadPoolExecutor
from concurrent.futures.process import BrokenProcessPool
from urllib.parse import parse_qs, urlparse

import numpy as np

from . import c3m, cache, carve, glb, huffman, osm, r3d, rails
from .client import Client
from .terrain import DROP, Geoid, Terrain

STATIC = os.path.join(os.path.dirname(os.path.abspath(__file__)), "earth")
MIN_ZOOM, MAX_ZOOM = 13, 20     # Flyover のタイルのあるズーム
# 新しい Flyover（R3D）を使うズーム。ズームで新旧のデータが切り替わって景色が変わらないよう、全部の
# ズームで使う。z16 以下の R3D は 1 枚 1 MB 前後と大きく、Apple の配信サーバーにまだ溜まっていない
# ことが多いので、初めての場所では遠景の最初の応答に 1〜2 秒かかる
R3D_MIN_ZOOM = MIN_ZOOM
NOMINATIM = "https://nominatim.openstreetmap.org/search"
# 今のサーバーの C3M がどれも使っているハフマン符号の引数（表を作るのに 0.2 秒ほどかかる）
COMMON_HUFFMAN = [(62, 40000, 50000, 1024), (250, 6000, 25000, 1024)]


def first_heights(z):
    """まず要求する高さ区分の数。高さ区分はタイルの大きさに比べた高さの区切りで、ズーム 16 以下
    では東京スカイツリー（634 m）やデンバー（標高 1,600 m）でも h = 0 だけだった。ズーム 17 以上
    は h = 0〜3 を要求し、3 にあればさらに上を見る。"""
    return 1 if z <= 15 else 2 if z == 16 else 4


def fetch_heights(z, get_many, r3d=False):
    """タイルの高さ区分ごとの C3M（r3d なら R3D）の並び。get_many(区分の番号の並び) は、それぞれの
    バイト列か None（データなし）の並びを返す。高さ区分は飛び飛びにあることがある（h = 1 がなく 2 が
    ある）ので、最後に要求した区分にデータがあれば、次の 4 つも要求する。

    R3D では、h = 0〜3 の上が 4〜7 でなく 8〜15 に続くタイルがある（麻布台で、4〜7 が空のまま 8〜15 が
    約 300 m まで続く。0〜3 が空で 12・14・15 だけにあるタイルもある）。そのため、ズーム 17 以上の R3D は、
    3 にデータがあるか 0〜3 がすべて空なら、4〜15 をまとめて要求する（4〜7 にあるタイルも多いので、
    4〜7 も要求する。手元では 4〜7 と 8〜15 の両方にあるタイルはなかった）。"""
    raws, h, n = [], 0, first_heights(z)
    while True:
        got = get_many(range(h, h + n))
        raws += got
        h += n
        if r3d and h == n == 4 and (got[-1] or not any(got)):
            n = 12
        elif n == 1 or not got[-1]:
            return raws
        else:
            n = 4


async def _call(fn, **kw):
    """fn(**kw) をイベントループのスレッドで呼ぶ（/api/netconfig）。"""
    return fn(**kw)


def fetch_r3d(client, region, x, y, z, get_many):
    """タイルの高さ区分ごとの R3D の並び。目録（Client.r3d_heights）にある区分だけを要求する。目録が
    使えなければ、fetch_heights で探す。get_many(区分の番号の並び, 1 つ取る関数) は、取ったものの並びを返す。"""
    get = lambda h: client.r3d_tile_cached(region, x, y, z, h)
    hs = client.r3d_heights(x, y, z)
    if hs is None:
        return fetch_heights(z, lambda hs: get_many(hs, get), r3d=True)
    raws = [None] * (hs[-1] + 1 if hs else 0)
    for h, b in zip(hs, get_many(hs, get)):
        raws[h] = b
    return raws


def parse_heights(raws, parse=c3m.parse):
    """高さ区分ごとのバイト列を parse で読む（別のプロセスで動かす用）。([(区分, 読んだもの)], [(区分, 読めなかった理由)])。
    読めない区分は飛ばして理由を返す（プロセスの間の受け渡しの失敗と区別できるように、例外にしない）。"""
    ok, failed = [], []
    for h, b in enumerate(raws):
        if b:
            try:
                ok.append((h, parse(b)))
            except Exception as e:
                failed.append((h, str(e)))
    return ok, failed


def build_glb(raws, name, parse=c3m.parse, strict=False, hevc=False, night=False):
    """高さ区分ごとの C3M（parse が r3d.parse なら R3D）のバイト列から glb を作る（別のプロセスで動かす）。
    読めない区分は飛ばす。strict なら、1 つでも読めなければ None（ほかの形式で作り直せるように）。
    hevc なら、R3D の画像を HEVC のまま入れる。night なら、窓の位置（ガラスの地図）も入れる（glb.tile_glb を見よ）。"""
    tiles = []
    for k, b in enumerate(raws):
        if b:
            try:
                tiles.append(parse(b))
            except Exception as e:
                print(f"  {name} h={k}: {e}", flush=True)
                if strict:
                    return None
    return glb.tile_glb(tiles, hevc=hevc, night=night) if tiles else None


def _background():
    """作業プロセスに共通の準備: 優先度を少し下げ、サーバーが強制終了されたら一緒に終わる（残ると、1 つ 1 GB ほどの
    仮想メモリを抱え続ける）。"""
    parent = multiprocessing.parent_process()
    if parent is not None:
        threading.Thread(target=lambda: (parent.join(), os._exit(0)), daemon=True).start()
    if sys.platform == "win32":
        import ctypes

        k32 = ctypes.windll.kernel32
        k32.SetPriorityClass(k32.GetCurrentProcess(), 0x4000)     # BELOW_NORMAL_PRIORITY_CLASS
    else:
        os.nice(5)


_osm = None         # 地図の画像を作る作業プロセスの OSM（読み解いたタイルを覚えておくので、プロセスに 1 つ）


def _osm_worker(cache_dir):
    global _osm
    _background()
    _osm = osm.OSM(cache_dir)


def _osm_image(kind, z, x, y, marble):
    """道路などの画像（別のプロセスで動かす。Earth.night_image）。"""
    if kind == "roads":
        return _osm.image(z, x, y, marble)
    return {"areas": _osm.areas, "lights": _osm.night_tile, "roaddir": _osm.direction, "lamps": _osm.lamps}[kind](z, x, y)


def _osm_ways(x, y):
    """車と電車を走らせる道の JSON（別のプロセスで動かす。Earth.ways）。"""
    return json.dumps(osm.ways(_osm.tile(x, y), x, y), separators=(",", ":")).encode()


def _warm_worker():
    """作業プロセスの準備（最初のタイルを待たせないよう、起動時に済ませる）。ブラウザと CPU を
    取り合わないよう、優先度を少し下げ、HEIC の復号は 1 本のスレッドでする（既定ではコアの数だけ
    使い、作業プロセスの数とかけ合わさって取り合いになる）。"""
    import pillow_heif
    from pillow_heif import register_heif_opener

    _background()
    pillow_heif.options.DECODE_THREADS = 1
    register_heif_opener()
    for p in COMMON_HUFFMAN:
        huffman.make_table(*p)
    if huffman._fast is not None:
        huffman._fast.warm()
    r3d.warm()


def _warm_wait():
    time.sleep(0.5)      # 1 つのプロセスに片寄らず、全部のプロセスが立ち上がるように


class Workers:
    """作業プロセスの集まり。ProcessPoolExecutor は、プロセスが 1 つでも落ちると、そのあとの仕事が全部失敗する（建物が
    サーバーを立ち上げ直すまで出なくなった）ので、集まりを作り直してやり直す。3 回続けて落ちたら、あきらめて例外にする
    （その仕事自体がプロセスを落とすとき）。"""

    def __init__(self, n, initializer, initargs=()):
        self.n, self._args, self._lock = n, (initializer, initargs), threading.Lock()
        self.pool = self._new()

    def _new(self):
        return ProcessPoolExecutor(self.n, initializer=self._args[0], initargs=self._args[1])

    def warm(self):
        """全部のプロセスを裏で立ち上げる"""
        for _ in range(self.n):
            threading.Thread(target=self.run, args=(_warm_wait,), daemon=True).start()

    def run(self, fn, *args):
        """fn(*args) を作業プロセスで動かし、終わるまで待って結果を返す"""
        for last in (False, False, True):
            pool, procs = self.pool, []
            try:
                job = pool.submit(fn, *args)
                procs = list((getattr(pool, "_processes", None) or {}).values())
                return job.result()
            except BrokenProcessPool:
                with self._lock:
                    if self.pool is pool:
                        codes = [p.exitcode for p in procs]          # 落ちた理由の手がかり（ほかのプロセスは道連れで止められる）
                        print(f"  作業プロセスが落ちたので作り直す: {fn.__name__}、終了コード {codes}", flush=True)
                        self.pool = self._new()
                if last:
                    raise


def _pack_raw(raws):
    """高さ区分ごとのバイト列（None はデータなし）を 1 つに: uint32 の区分の数 n、uint32 の長さ x n（0 はデータなし）、
    つなげたバイト列（little endian）。どれにもデータがなければ None。"""
    if not any(raws):
        return None
    raws = [b or b"" for b in raws]
    return struct.pack(f"<{1 + len(raws)}I", len(raws), *map(len, raws)) + b"".join(raws)


def shade_block(raws, night=False):
    """R3D の高さ区分ごとのバイト列から、材質ごとの日の当たり方の画像（night ならガラスの地図も）を、glb と同じ JPEG
    にして並べる（別のプロセスで動かす。glb.tile_glb の occlusionTexture と同じ中身）。ビューアが R3D をそのまま読み解く
    ときに、白黒の HEVC（4:0:0）はブラウザで展開できないので、この 2 枚だけをここで変換する。くり返して貼る材質には
    付けない（glb と同じ）。形: uint32 の数 m、そのあと m 個の（uint32 区分、uint32 材質の番号、uint32 長さ、JPEG）。
    どれも little endian。"""
    out = []
    for h, b in enumerate(raws):
        if not b:
            continue
        try:
            sec = r3d.sections(b)
        except ValueError:
            continue
        for k in range(len(sec.get("atlases", []))):
            try:
                s = r3d.shade_image(b, sec, k)
                if not s or r3d.repeat_texture(b, sec, k):
                    continue
                j = glb._shade_jpeg(s, gloss=r3d.gloss_image(b, sec, k) if night else None)
            except Exception as e:
                print(f"  shade h={h} k={k}: {e}", flush=True)
                continue
            out.append(struct.pack("<3I", h, k, len(j)) + j)
    return struct.pack("<I", len(out)) + b"".join(out)


class Earth:
    def __init__(self, cache_dir="cache", jobs=192, r3d=False):
        self.client = Client(cache_dir=cache_dir)
        self.r3d = r3d and self.client.r3d_source() is not None
        self.cache_dir = cache_dir
        self.pool = ThreadPoolExecutor(jobs)
        # C3M の展開は重い（密な街で 1 枚 0.1 秒ほど、numba がなければ 0.3 秒ほど）ので、プロセスを
        # 分けて並べる。コアを多く使うとブラウザの描画と取り合い、1 つ 140 MB ほどメモリも使うので、
        # 4 分の 1（多くて 4 つ）にする（新しい Flyover を HEVC のまま渡せば、高さ区分 1 つ 50 ms ほど。
        # 待ちのほとんどは Apple からの取得）。全部の立ち上げに数秒かかるので、起動時に裏で立ち上げておく
        n = max(2, min(4, (os.cpu_count() or 4) // 4))
        self.cpu = Workers(n, _warm_worker)
        # 地図（OpenStreetMap）を読み解いて画像にするのは、別のプロセスでする。このプロセスのスレッドで計算すると、Python は
        # 計算を 1 つずつしか進めないので、その間 Apple から届くタイルを受け取れず、初めての場所の建物が 5 秒ほど遅れた
        self.osm = osm.OSM(cache_dir)
        self.osm_cpu = Workers(2, _osm_worker, (cache_dir,))
        self.cpu.warm()
        self.osm_cpu.warm()
        self.terrain = Terrain(self.client, Geoid(cache_dir, self.client.http), self.map)
        # 線路の高さを測るためのもの。見えている建物のタイルとスレッドや作業プロセスを取り合わないよう、分けて少なくする
        self.slow, self.slow_cpu = ThreadPoolExecutor(24), ThreadPoolExecutor(2)
        self._locks, self._locks_lock = {}, threading.Lock()
        self.tile_hosts = []            # タイルを受けるアドレス（serve が足す）

    def map(self, fn, items):
        return list(self.pool.map(fn, items))

    def _lock(self, key):
        """同じものを同時に何度も取りに行かないための鍵。"""
        with self._locks_lock:
            return self._locks.setdefault(key, threading.Lock())

    def config(self):
        # ジオイド高は 2 度ごとに丸めて渡す（ビューアで標高と高度を出す用）
        g = self.terrain.geoid.grid[::8, ::8]
        return {"coverage": self.client.covered(), "minZoom": MIN_ZOOM, "maxZoom": MAX_ZOOM,
                "geoid": {"step": 2, "rows": np.round(g).astype(int).tolist()},
                "terrainDrop": DROP, "tileHosts": self.tile_hosts, "r3d": self.r3d}

    def flyover(self, z, x, y, timing=None, hevc=False, night=False):
        """タイルの glb。データがなければ None。timing（dict）があれば、Apple から取るのと
        glb を作るのにかかった時間 [ms] を入れる。hevc なら、新しい Flyover の画像を HEVC のまま
        入れる（ビューアが GPU で展開できるとき）。night なら、夜景の窓の明かり用に窓の位置も入れる。"""
        timing = {} if timing is None else timing
        if not MIN_ZOOM <= z <= MAX_ZOOM:
            return None
        region = self.client.region_of_tile(x, y, z, strict=True)
        if region is None:
            return None
        hevc, night = hevc and self.r3d, night and self.r3d
        kind = ("glb98_20h" if hevc else "glb98_20") + ("n" if night else "") if self.r3d else "glb4"   # 作り方を変えたら番号を上げる
        d = os.path.join(self.cache_dir, kind, f"{region['region']}_{region['version']}", str(z))
        path = os.path.join(d, f"{x}_{y}.glb")
        t0 = time.perf_counter()
        with self._lock(("glb", z, x, y, hevc, night)):
            timing["wait"] = (time.perf_counter() - t0) * 1000
            b = None if self.client.nocache else cache.read(path)
            if b is not None:
                return b or None
            t0 = time.perf_counter()
            out = None
            if self.r3d and z >= R3D_MIN_ZOOM:
                raws = fetch_r3d(self.client, region, x, y, z, lambda hs, get: self.map(get, hs))
                t1 = time.perf_counter()
                # R3D があれば C3M は取らない。R3D の取得が時間切れなら、ここで例外になって
                # 保存せずに 502 を返し、ビューアがあとで取り直す
                if any(raws):
                    # 1 区分でも読めなければ、タイルごと C3M にする（区分が欠けて建物の上が消えないよう）
                    out = self.cpu.run(build_glb, raws, f"{z}/{x}/{y} r3d", r3d.parse, True, hevc, night)
            if out is None:
                raws = fetch_heights(z, lambda hs: self.map(
                    lambda k: self.client.tile_cached(region, x, y, z, k), hs))
                t1 = time.perf_counter()
                out = self.cpu.run(build_glb, raws, f"{z}/{x}/{y}")
            timing["fetch"], timing["build"] = (t1 - t0) * 1000, (time.perf_counter() - t1) * 1000
            os.makedirs(d, exist_ok=True)
            tmp = f"{path}.{threading.get_ident()}.tmp"
            open(tmp, "wb").write(out or b"")
            os.replace(tmp, path)
            return out

    def c3m_raw(self, z, x, y):
        """古い Flyover のタイルの、高さ区分ごとの C3M を、読み解かずにそのまま並べたもの（ビューアが
        earth/c3m.js で読み解く）。形: uint32 の区分の数 n、uint32 の長さ x n（0 はデータなし）、C3M の
        バイト列（つなげたもの）。どれも little endian。データがなければ None。"""
        if not MIN_ZOOM <= z <= MAX_ZOOM:
            return None
        region = self.client.region_of_tile(x, y, z, strict=True)
        if region is None:
            return None
        raws = fetch_heights(z, lambda hs: self.map(lambda k: self.client.tile_cached(region, x, y, z, k), hs))
        return _pack_raw(raws)

    def r3d_raw(self, z, x, y, shade=False, night=False, timing=None):
        """新しい Flyover（R3D）のタイルの、高さ区分ごとの R3D を、そのまま並べたもの（形は c3m_raw と同じ。ビューアが
        earth/r3d.js で読み解く）。データがないか、--r3d でなければ None。shade なら、そのあとに材質ごとの日の当たり方の
        画像（night ならガラスの地図も）を shade_block の形で付ける（?light= 用。cache/r3dshade1/ に残す）。"""
        timing = {} if timing is None else timing
        if not self.r3d or not R3D_MIN_ZOOM <= z <= MAX_ZOOM:
            return None
        region = self.client.region_of_tile(x, y, z, strict=True)
        if region is None:
            return None
        t0 = time.perf_counter()
        raws = fetch_r3d(self.client, region, x, y, z, lambda hs, get: self.map(get, hs))
        timing["fetch"] = (time.perf_counter() - t0) * 1000
        out = _pack_raw(raws)
        if not out or not shade:
            return out
        d = os.path.join(self.cache_dir, "r3dshade1" + ("n" if night else ""), f"{region['region']}_{region['version']}", str(z))
        path = os.path.join(d, f"{x}_{y}.bin")
        t0 = time.perf_counter()
        with self._lock(("shade", z, x, y, night)):
            block = None if self.client.nocache else cache.read(path)
            if block is None:
                block = self.cpu.run(shade_block, raws, night)
                os.makedirs(d, exist_ok=True)
                tmp = f"{path}.{threading.get_ident()}.tmp"
                open(tmp, "wb").write(block)
                os.replace(tmp, path)
        timing["shade"] = (time.perf_counter() - t0) * 1000
        return out + block

    def night_image(self, kind, z, x, y):
        """夜景の画像（flyover/osm.py。OpenStreetMap のデータを OpenFreeMap から、夜の明るさを NASA の Black Marble から取る）。
        roads: Flyover のタイルの範囲の道路（アルファは夜の明るさ。cache/osm/night3/）、areas: 水面・商業地・線路・競技場
        （cache/osm/areas3/）。どちらもズーム 13〜20。lights: 遠くの地面用の夜の明るさ（ズーム 0〜20、cache/osm/lights/）。
        roaddir: 道路の向きと横切る位置（車の流れと街灯の列用。ズーム 13〜20、cache/osm/roaddir4/。osm.OSM.direction）。
        lamps: いちばん近い街灯までのずれと、建物の番号・種類・向き（ズーム 13〜20、cache/osm/lamps4/。osm.OSM.lamps）。
        範囲の外は None。"""
        dirs = {"roads": ("night3", 13), "areas": ("areas3", 13), "lights": ("lights", 0), "roaddir": ("roaddir4", 13),
                "lamps": ("lamps4", 13)}
        name, zmin = dirs[kind]
        if not zmin <= z <= 20:
            return None
        path = os.path.join(self.cache_dir, "osm", name, str(z), f"{x}_{y}.png")
        b = cache.read(path)
        if b is not None:
            return b
        with self._lock(("night", kind, z, x, y)):          # 同じ画像を同時に頼まれても 1 回だけ作る
            b = cache.read(path)
            if b is not None:
                return b
            marble = self.osm.fetch(kind, z, x, y)
            out = self.osm_cpu.run(_osm_image, kind, z, x, y, marble)
            os.makedirs(os.path.dirname(path), exist_ok=True)
            tmp = f"{path}.{threading.get_ident()}.tmp"
            open(tmp, "wb").write(out)
            os.replace(tmp, path)
            return out

    def ways(self, x, y):
        """車と電車を走らせる道路と線路（osm.ways。ズーム 14 のタイル x, y）の JSON。cache/osm/ways/ に置く"""
        path = os.path.join(self.cache_dir, "osm", "ways", f"{x}_{y}.json")
        b = cache.read(path)
        if b is not None:
            return b
        self.osm.tile(x, y)
        out = self.osm_cpu.run(_osm_ways, x, y)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        tmp = f"{path}.{threading.get_ident()}.tmp"
        open(tmp, "wb").write(out)
        os.replace(tmp, path)
        return out

    def rails(self, x, y, ready=False):
        """線路の高さ（rails.heights。ズーム 14 のタイル x, y）の JSON。新しい Flyover を使わないなら None。
        cache/rails/ に置く（Apple の版ごと）。ready なら、もう測ってあるものだけを返す（まだなら測らずに False）"""
        if not self.r3d:
            return None
        path = os.path.join(self.cache_dir, "rails", f"{self.client.r3d_source()[1]}_{rails.VERSION}", f"{x}_{y}.json")
        if ready and not os.path.exists(path):
            return False
        with self._lock(("rails", x, y)):
            b = cache.read(path)
            if b is None:
                out = rails.heights(self.client, lambda *t: json.loads(self.ways(*t)), x, y,
                                    lambda fn, items: list(self.slow.map(fn, items)),
                                    lambda fn, *a: self.slow_cpu.submit(lambda: self.cpu.run(fn, *a)))
                b = json.dumps(out, separators=(",", ":")).encode()
                os.makedirs(os.path.dirname(path), exist_ok=True)
                tmp = f"{path}.{threading.get_ident()}.tmp"
                open(tmp, "wb").write(b)
                os.replace(tmp, path)
        return b

    def carve(self, q):
        """写真の 3D から切り出した電車（carve.carve。q は URL の値: a・b「緯度,経度」、L・W・H、keep・end・side・trim・z0・roof・bottom・nose・shift、mirror・half・fit、fill「z0,z1」、parts「名前:x0,x1,z0,z1;…」）。
        切り出せなければ None。cache/carve/ に置く（Apple の版ごと）"""
        if not self.r3d:
            return None
        keys = ("a", "b", "L", "W", "H", "keep", "end", "side", "trim", "mirror", "half", "fill", "parts", "z0", "roof", "bottom", "fit", "nose", "shift")
        name = "&".join(f"{k}={q[k]}" for k in keys if q.get(k))
        v = self.client.r3d_source()[1]
        path = os.path.join(self.cache_dir, "carve", f"{v}_{carve.VERSION}_{hashlib.sha1(name.encode()).hexdigest()[:16]}.bin")
        b = cache.read(path)
        if b is not None:
            return b or None
        ll = lambda s: tuple(map(float, s.split(",")))
        kw = {k: float(q[k]) for k in ("L", "W", "H", "trim", "z0", "roof", "bottom", "nose", "shift") if q.get(k)}
        kw.update({k: q[k] for k in ("keep", "end", "side") if q.get(k)})
        if q.get("fill"):
            kw["fill"] = tuple(float(x) for x in q["fill"].split(","))
        if q.get("parts"):     # 「名前:x0,x1,z0,z1;名前:…」
            kw["parts"] = {n: tuple(float(x) for x in v.split(",")) for n, v in (it.split(":") for it in q["parts"].split(";"))}
        with self._lock(("carve", name)):
            b = cache.read(path)             # 待つ間にほかの要求が作った
            if b is not None:
                return b or None
            out = carve.carve(self.client, ll(q["a"]), ll(q["b"]), half=q.get("half") == "1",
                              mirror=q.get("mirror") == "1", fit=q.get("fit") == "1", **kw) or b""
        os.makedirs(os.path.dirname(path), exist_ok=True)
        tmp = f"{path}.{threading.get_ident()}.tmp"
        open(tmp, "wb").write(out)
        os.replace(tmp, path)
        return out or None

    def captured(self, z, x, y):
        """新しい Flyover の写真を撮った時刻（Unix 時刻）。なければ None。時刻はズーム 20 のタイルにしか
        入っていないので、ビューアは粗いズームで見ているときも、画面の中央のズーム 20 のタイルを聞く。
        区分の 1 つだけを取る（取ったものは cache/r3d/ に残る）。"""
        if not self.r3d or z != MAX_ZOOM:
            return None
        region = self.client.region_of_tile(x, y, z, strict=True)
        if region is None:
            return None
        for h in self.client.r3d_heights(x, y, z) or [0]:
            b = self.client.r3d_tile_cached(region, x, y, z, h)
            if b:
                return r3d.captured_time(b)
        return None

    def satellite(self, z, x, y):
        with self._lock(("sat", z, x, y)):
            return self.client.satellite(x, y, z)

    def search(self, q):
        r = self.client.http.get(NOMINATIM, timeout=20, params={
            "q": q, "format": "jsonv2", "limit": 8, "accept-language": "ja,en"},
            headers={"User-Agent": "flyover-web (personal Flyover viewer)"})
        r.raise_for_status()
        return [{"name": p["display_name"], "lat": float(p["lat"]), "lon": float(p["lon"]),
                 "bbox": [float(v) for v in p.get("boundingbox", [])]} for p in r.json()]


ROUTES = [
    (re.compile(r"/api/flyover/(\d+)/(\d+)/(\d+)\.glb"), "flyover"),
    (re.compile(r"/api/c3m/(\d+)/(\d+)/(\d+)\.bin"), "c3m"),
    (re.compile(r"/api/r3d/(\d+)/(\d+)/(\d+)\.bin"), "r3d"),
    (re.compile(r"/api/sat/(\d+)/(\d+)/(\d+)\.jpg"), "sat"),
    (re.compile(r"/api/terrain/(\d+)/(\d+)/(\d+)\.bin"), "terrain"),
    (re.compile(r"/api/captured/(\d+)/(\d+)/(\d+)"), "captured"),
    (re.compile(r"/api/(roads|areas|lights|roaddir|lamps)/(\d+)/(\d+)/(\d+)\.png"), "night"),
    (re.compile(r"/api/ways/(\d+)/(\d+)\.json"), "ways"),
    (re.compile(r"/api/rails/(\d+)/(\d+)\.json"), "rails"),
]


def handler(earth):
    class Handler(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt, *args):
            pass

        def send(self, code, body=b"", ctype="application/octet-stream", cache=True, timing=None):
            self.send_response(code)
            if timing:
                self.send_header("Server-Timing", ", ".join(f"{k};dur={v:.0f}" for k, v in timing.items()))
                self.send_header("Timing-Allow-Origin", "*")
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "max-age=86400" if cache else "no-cache")
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Expose-Headers", "Server-Timing")
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(body)

        def do_HEAD(self):
            self.do_GET()

        def do_GET(self):
            u = urlparse(self.path)
            try:
                self.route(u.path, parse_qs(u.query))
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                pass
            except Exception as e:
                traceback.print_exc()
                try:
                    self.send(502, str(e).encode(), "text/plain; charset=utf-8", cache=False)
                except OSError:
                    pass

        def route(self, path, query):
            if path == "/api/config":
                return self.send(200, json.dumps(earth.config()).encode(), "application/json", cache=False)
            if path == "/api/netconfig":          # 取り方の設定（比べる用）: ?hedge=秒&hedge_below=本&limit=本&nocache=1
                q = {k: v[0] for k, v in query.items()}
                if "nocache" in q:
                    earth.client.nocache = q.pop("nocache") == "1"
                net = earth.client._net
                cfg = asyncio.run_coroutine_threadsafe(_call(net.configure, **q), net.loop).result()
                return self.send(200, json.dumps({**cfg, "nocache": earth.client.nocache}).encode(),
                                 "application/json", cache=False)
            if path == "/api/netstats":           # Apple からの取得の数と時間（調べる用。?reset=1 で数え直す）
                net = earth.client._net
                if query.get("reset") == ["1"]:
                    net.reset_stats()
                return self.send(200, json.dumps(net.stats_summary()).encode(), "application/json", cache=False)
            if path == "/api/carve.bin":         # 写真の 3D から切り出した電車（高岡専用のビューア）
                out = earth.carve({k: v[0] for k, v in query.items()})
                return self.send(200 if out else 204, out or b"", cache=False)
            if path == "/api/search":
                res = earth.search(query.get("q", [""])[0])
                return self.send(200, json.dumps(res, ensure_ascii=False).encode(),
                                 "application/json; charset=utf-8")
            for rx, kind in ROUTES:
                m = rx.fullmatch(path)
                if not m:
                    continue
                if kind == "ways":
                    out = earth.ways(*map(int, m.groups()))
                    return self.send(200, out, "application/json")
                if kind == "rails":
                    out = earth.rails(*map(int, m.groups()), query.get("ready") == ["1"])
                    if out is False:
                        return self.send(202, cache=False)
                    return self.send(200 if out else 204, out or b"", "application/json", cache=False)
                if kind == "night":
                    out = earth.night_image(m.group(1), *map(int, m.groups()[1:]))
                    return self.send(200, out, "image/png") if out else self.send(404)
                a, b, c = map(int, m.groups())
                if kind == "flyover":
                    timing = {}
                    out = earth.flyover(a, b, c, timing, query.get("hevc") == ["1"], query.get("night") == ["1"])
                    # ブラウザには覚えさせない（作り方を変えたときに古いものが残らないよう）。cache/ にはある
                    return self.send(200 if out else 204, out or b"", "model/gltf-binary", cache=False, timing=timing)
                if kind == "c3m":
                    out = earth.c3m_raw(a, b, c)
                    return self.send(200 if out else 204, out or b"", cache=False)
                if kind == "r3d":
                    timing = {}
                    out = earth.r3d_raw(a, b, c, query.get("shade") == ["1"], query.get("night") == ["1"], timing)
                    return self.send(200 if out else 204, out or b"", cache=False, timing=timing)
                if kind == "captured":
                    return self.send(200, json.dumps(earth.captured(a, b, c)).encode(), "application/json", cache=False)
                if kind == "sat":
                    out = earth.satellite(a, b, c)
                    return self.send(200, out, "image/jpeg") if out else self.send(404)
                h, leaf = earth.terrain.heights(a, b, c)
                return self.send(200, h.tobytes() + struct.pack("<f", leaf))
            # ビューアの一式
            name = "index.html" if path in ("/", "") else path.lstrip("/")
            full = os.path.normpath(os.path.join(STATIC, name))
            if not full.startswith(STATIC + os.sep) or not os.path.isfile(full):
                return self.send(404, b"not found", "text/plain", cache=False)
            ctype = mimetypes.guess_type(full)[0] or "application/octet-stream"
            if ctype.startswith("text/") or ctype.endswith("javascript"):
                ctype += "; charset=utf-8"
            return self.send(200, open(full, "rb").read(), ctype, cache=False)

    return Handler


class Server(http.server.ThreadingHTTPServer):
    request_queue_size = 128     # 既定の 5 では、ページを 2 つ開くと接続が断られ、スクリプトを読めずに真っ黒になることがあった
    daemon_threads = True

    def server_bind(self):
        # HTTPServer は名前を逆引き（socket.getfqdn）して、アドレスごとに数秒待つので飛ばす
        socketserver.TCPServer.server_bind(self)
        self.server_name, self.server_port = self.server_address[:2]

    def handle_error(self, request, client_address):
        if not isinstance(sys.exc_info()[1], ConnectionError):   # ブラウザが接続を切っただけなら黙る
            super().handle_error(request, client_address)


# ブラウザは同じホストへの同時接続を 6 本に絞る。ループバックの別のアドレスでも受けて、
# ビューアが Flyover・衛星画像・地形のタイルをそれらに振り分けられるようにする
TILE_HOSTS = [f"127.0.0.{i}" for i in range(2, 18)]


def serve(port=8000, cache_dir="cache", host="127.0.0.1", r3d=False, cache_limit=cache.LIMIT_GB):
    earth = Earth(cache_dir, r3d=r3d)
    cache.watch(cache_dir, cache_limit)
    threading.Thread(target=earth.osm.warm, daemon=True).start()
    make = handler(earth)
    for extra in TILE_HOSTS:
        try:
            s = Server((extra, port), make)
        except OSError:
            continue
        threading.Thread(target=s.serve_forever, daemon=True).start()
        earth.tile_hosts.append(extra)
    server = Server((host, port), make)
    earth.tile_hosts.append(host)
    print(f"http://localhost:{port}/", flush=True)
    server.serve_forever()
