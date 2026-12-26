"""Apple Maps のサーバーから Flyover のタイルを取る。

このファイルのうち、マニフェストの読み取り（_varint、_fields、Manifest）と認証（TOKEN_P1、Client.auth）は
retroplasma の pkg/mps を元にしているので、MIT ライセンス（LICENSE）の対象外（README の「ライセンス」を見よ）。

流れ（retroplasma/flyover-reverse-engineering の pkg/mps、pkg/fly、cmd/export-obj と同じ）:

1. リソースマニフェスト（protobuf）を取り、C3M の URL と認証の tokenP2 を得る
2. そこに書かれた高さ区分の一覧（altitude-*.xml）から、地点を含む地域を選ぶ
3. タイル（style 15）を x, y, z, h で要求する。URL には認証（AES の accessKey）を付ける

2026 年の時点で当時から変わっていたこと:
- マニフェストのファイル置き場（cache_base_url）が空 → gspe21-ssl.ls.apple.com を使う
- 地域ごとの目録 C3MM 第 1 版（style 14）が 404 → 目録を使わず、タイルを直接要求して
  空の応答を飛ばす

地域は、名前 Reg_z9_X_Y が示すズーム 9 のタイルで選ぶ（元のツールは中心がいちばん近い
地域を選んでいて、地域の重なる東京などでは外れる）。名前がタイル番号でない地域（パリなど）は、
中心と半径から、かかるズーム 9 のタイルに割り当てる。

iOS 27 の新しい Flyover（style 98、R3D）は、iOS 27 として要求したマニフェストにだけ載っている。
タイルの番号の付け方と高さ区分は C3M と同じで、v には地域の版ではなく style 98 の版を付ける。
どのタイルのどの高さ区分にデータがあるかは、目録（style 100、flyover/c3mm.py）で調べる。
"""
import asyncio
import base64
import contextlib
import contextlib
import hashlib
import math
import os
import random
import re
import string
import threading
import time
import xml.etree.ElementTree as ET
from urllib.parse import quote, urlparse

try:
    from Crypto.Cipher import AES as _AES
except ImportError:
    _AES = None

import requests
import requests.adapters

from . import cache, c3mm

MANIFEST_URL = ("https://gspe35-ssl.ls.apple.com/geo_manifest/dynamic/config?application=geod"
                "&application_version=1&country_code=US&hardware=MacBookPro11,2&os=osx"
                "&os_build=20B29&os_version=11.0.1")
CACHE_BASE = "https://gspe21-ssl.ls.apple.com/"
TOKEN_P1 = "4cjLaD4jGRwlQ9U"      # GeoServices の GEOURLAuthenticationGenerateURL にある値
STYLE_SATELLITE = 7               # 衛星画像（JPEG、256 px のタイル）
STYLE_C3M = 15
STYLE_R3D = 98                    # iOS 27 の新しい Flyover（flyover/r3d.py）
STYLE_R3D_INDEX = 100             # その目録（flyover/c3mm.py）。ズーム 9 と 13 のタイルで要求する
MANIFEST_URL_IOS27 = MANIFEST_URL.replace(
    "hardware=MacBookPro11,2&os=osx&os_build=20B29&os_version=11.0.1",
    "hardware=iPhone18,1&os=ios&os_build=24A335&os_version=27.0")
STYLE_DTM = 17                    # 地形（16 bit の PNG、値は海抜 [m] の 4 倍）
HEDGE = 1.5                       # 応答がこれ [秒] より遅ければ、同じ要求をもう 1 本出す
HEDGE_BELOW = 32                  # ただし、出ている要求がこれより少ないときだけ（Net の説明を見よ）


def _varint(b, i):
    r = s = 0
    while True:
        c = b[i]
        i += 1
        r |= (c & 0x7F) << s
        s += 7
        if c < 0x80:
            return r, i


def _fields(b):
    """protobuf を (番号, 型, 値) の並びに（スキーマなしで読む）。"""
    i, out = 0, []
    while i < len(b):
        k, i = _varint(b, i)
        f, t = k >> 3, k & 7
        if t == 0:
            v, i = _varint(b, i)
        elif t == 2:
            n, i = _varint(b, i)
            v, i = b[i:i + n], i + n
        elif t == 1:
            v, i = b[i:i + 8], i + 8
        elif t == 5:
            v, i = b[i:i + 4], i + 4
        else:
            raise ValueError(f"protobuf の型 {t}")
        out.append((f, t, v))
    return out


class Manifest:
    """リソースマニフェストのうち、ここで使う項目だけ。"""

    def __init__(self, raw):
        self.styles, self.versions, self.ranges, self.cache_files = {}, {}, {}, []
        self.token_p2 = self.cache_base = ""
        for f, t, v in _fields(raw):
            if f == 2 and t == 2:                       # style_config
                sub = {sf: sv for sf, st, sv in _fields(v)}
                if 3 not in sub or 1 not in sub:
                    continue
                style, ver, ranges = sub[3], 0, []
                if 5 in sub:                            # 版と、データのある範囲
                    for vf, vt, vv in _fields(sub[5]):
                        if vf == 1:
                            ver = vv
                        elif vf == 2:   # (x の最小, y の最小, x の最大, y の最大, z の最小, z の最大)
                            r = {rf: rv for rf, rt, rv in _fields(vv)}
                            ranges.append(tuple(r.get(k, 0) for k in range(1, 7)))
                # 同じ style が複数あれば版の新しいほう（地形は版 0 と 32 があり、0 は 410 を返す）
                if style not in self.styles or ver > self.versions[style]:
                    self.styles[style] = sub[1].decode()
                    self.versions[style], self.ranges[style] = ver, ranges
            elif f == 30:
                self.token_p2 = v.decode()
            elif f == 31:
                self.cache_base = v.decode()
            elif f == 72:                               # cache_file
                self.cache_files += [sv.decode() for sf, st, sv in _fields(v) if sf == 2]
            elif f == 9:
                self.cache_files.append(v.decode())

    def file(self, prefix):
        for name in self.cache_files:
            if name.startswith(prefix) and name.endswith(".xml"):
                return name
        raise LookupError(f"マニフェストに {prefix}*.xml がない")


class Net:
    """Apple へのタイルの GET を、別のスレッドで動かす asyncio の httpx（HTTP/2）にまとめる。

    requests（HTTP/1.1）は接続ごとに TLS の確立と証明書の読み込みをするので、何十本も並べると
    応答まで数秒待たされる（同時 32 本で中央値 4 秒）。HTTP/2 なら少ない接続の上に多くの要求を
    並べられる（同時 128 本でも 1 秒ほど）。どのスレッドから呼んでもよい。

    Apple の応答はたまに数秒以上かかり、それが読み込みの最後まで残るので、HEDGE 秒たっても
    返らなければ同じ要求を別の接続でもう 1 本出し、先に返ったほうを使う（遅いほうは取りやめる）。
    ただし出ている要求が HEDGE_BELOW 本以上の間は出さない: 混んでいるときの遅れは Apple の取りこぼしではなく回線の
    混み合いで、出し直すと回線をさらに取り合う（神戸・三宮のキャッシュのない読み込みで、要求の 8 割を出し直して
    いた。数を見ると 8.2〜9.6 秒 → 5.6 秒。待つ時間を 4 秒にするのは 6.2〜6.6 秒、同時に 48 本までに絞るのは 8.2 秒）。
    それでも返らなければ、待つ時間を倍にしながら TRIES 本まで出す。1 本は TIMEOUT 秒であきらめる。
    接続ごと止まることもある（その接続の要求がどれも返らなくなる）ので、しばらく何も返っていない
    接続で時間切れになったら、その接続を捨てて張り直す。

    回線（手元では 50〜65 Mbps）は Flyover のタイルだけで埋まる。地形と衛星画像（lane="ground"）は
    別の接続で取るが、Flyover のタイル（lane="bulk"）を BUSY 本以上取っている間は、同時に GROUND_BUSY
    本までに絞る。地面の画像の多くは 3D の街の下に隠れるので、先に街に回線を回すほうが早くきれいに
    なる（絞らないと、見えている街の読み込みが 3 秒ほど遅れる）。

    裏で測るためのタイル（lane="back"。線路の高さを測るズーム 20 のタイルで、初めての場所では数百枚になる）は、
    地面と同じ接続で取り、bulk を取っている間は同時に BACK_BUSY 本までにする（turn）。"""

    CONNECTIONS = 4        # HTTP/2 の接続の数
    STREAMS = 90           # 1 本の接続で同時に出す要求の数（Apple の上限は 100 本）
    TIMEOUT = 10.0         # 1 本の要求をあきらめるまで [秒]（ふだんは 3 秒以内に返る）
    TRIES = 3              # 同じ要求を出す本数の上限
    BUSY = 16              # Flyover のタイルをこれ以上取っている間は、
    GROUND_BUSY = 4        # 地形と衛星画像はこれだけしか並べない
    BACK_BUSY = 2          # Flyover のタイルを取っている間は、裏のもの（lane="back"）はこれだけしか並べない
    QUIET = 0.5            # Flyover のタイルを取り終えてからこれだけたったら、裏のものをまとめて取る [秒]

    def __init__(self, http=None):
        import httpx

        self.loop = asyncio.new_event_loop()
        threading.Thread(target=self.loop.run_forever, name="apple-http2", daemon=True).start()
        # httpx は接続の上限に達しても新しい接続を開かずにエラーにするので、接続ごとに
        # AsyncClient を分け、同時に出す数を数えて空いているほうに振り分ける
        self._make = None if http else (
            lambda: httpx.AsyncClient(http2=True, timeout=60, limits=httpx.Limits(max_connections=1)))
        self.http = [http] if http else [self._make() for _ in range(self.CONNECTIONS)]
        self.busy = [0] * len(self.http)
        self.last_ok = [0.0] * len(self.http)      # 最後に応答が返った時刻（loop.time()）
        self.slots = [asyncio.Semaphore(self.STREAMS) for _ in self.http]
        self.errors = (httpx.TransportError,)
        self._back, self._back_cv, self._bulk_at = 0, threading.Condition(), 0.0   # 裏のものの数と、最後に bulk を取り終えた時刻
        self.active = {"bulk": 0, "ground": 0, "back": 0}     # lane ごとの要求の数（出し直しは数えない）
        self._ground_ready = None                  # ground の要求を待たせたときに起こす合図（イベントループの中で初めて作る）
        # 取り方の設定（earth.py の /api/netconfig で変えられる。比べる用）: hedge: もう 1 本出すまで [秒]、hedge_below:
        # 出ている要求がこれより少ないときだけ、遅れたものをもう 1 本出す（0 なら数を見ない）、limit: 全部の接続で同時に
        # 出す要求の上限（0 なら STREAMS x 接続の数まで）
        self.config = {"hedge": HEDGE, "hedge_below": HEDGE_BELOW, "limit": 0}
        self._limit = None
        self.reset_stats()

    def warm(self, url):
        """全部の接続に HEAD を 1 つずつ送り、接続（TCP と TLS）を前もって作っておく（最初のタイルが 1 往復早くなる）。
        失敗しても何もしない。数（stats）にも入れない。"""
        async def _probe(client):
            try:
                await asyncio.wait_for(client.request("HEAD", url), 5.0)
            except Exception:
                pass

        async def _all():
            await asyncio.gather(*(_probe(c) for c in list(self.http)), return_exceptions=True)

        return asyncio.run_coroutine_threadsafe(_all(), self.loop)

    def configure(self, **kw):
        """取り方の設定を変える（hedge、hedge_below、limit。イベントループのスレッドで呼ぶ）。"""
        for k, v in kw.items():
            if k in self.config and v is not None:
                self.config[k] = type(self.config[k])(v)
        n = self.config["limit"]
        self._limit = asyncio.Semaphore(n) if n > 0 else None
        return dict(self.config)

    def reset_stats(self):
        """取得の数と時間（調べる用。stats_summary、earth.py の /api/netstats）。"""
        self.stats = {"get": 0, "ok": 0, "fail": 0, "sent": 0, "hedge": 0, "timeout": 0, "error": 0,
                      "reset": 0, "status": {}, "ms": [], "one_ms": [], "bytes": 0, "t0": None, "t1": None,
                      "by_flight": {}}     # by_flight: 送ったときに出ていた要求の数（16 本ごと）-> 1 本の時間 [ms]

    def stats_summary(self):
        st = dict(self.stats)
        def _pct(s, q):
            return round(s[min(len(s) - 1, int(q * len(s)))]) if s else None
        for k in ("ms", "one_ms"):
            s = sorted(st.pop(k))
            st[k] = {"n": len(s), "p50": _pct(s, 0.5), "p90": _pct(s, 0.9), "p99": _pct(s, 0.99), "max": round(s[-1]) if s else None}
        t0, t1 = st.pop("t0"), st.pop("t1")
        st["span_s"] = round(t1 - t0, 2) if t0 is not None and t1 else None
        st["mbps"] = round(st["bytes"] * 8 / 1e6 / (t1 - t0), 1) if st["span_s"] else None
        by_flight = {}
        for k, a in sorted(st["by_flight"].items()):
            s = sorted(a)
            by_flight[f"{k}-{k + 15}"] = {"n": len(s), "p50": _pct(s, 0.5), "p90": _pct(s, 0.9)}
        st["by_flight"] = by_flight
        return st

    def get(self, make_url, method="GET", lane="bulk"):
        """make_url() の URL を GET した応答。URL は要求を出すたびに作る（認証を付け直す）。
        lane は "ground"・"back"（最初の接続を使う）か "bulk"（残りの接続を使う）。"""
        return asyncio.run_coroutine_threadsafe(self._get(make_url, method, lane), self.loop).result()

    @contextlib.contextmanager
    def turn(self, alone=False):
        """裏のものを取る番を待つ（lane="back"。呼んだスレッドを止める）。alone なら、bulk を取り終えるまで 1 つも取らない。"""
        quiet = lambda: not self.active["bulk"] and time.monotonic() - self._bulk_at > self.QUIET
        with self._back_cv:
            while (alone or self._back >= self.BACK_BUSY) and not quiet():
                self._back_cv.wait(0.1)
            self._back += 1
        try:
            yield
        finally:
            with self._back_cv:
                self._back -= 1
                self._back_cv.notify()

    def _lane(self, lane):
        n = len(self.http)
        return [0] if n == 1 or lane != "bulk" else list(range(1, n))

    def _pick(self, lane, avoid=()):
        """その lane でいちばん空いている接続（avoid のものは、ほかになければ使う）。"""
        own = self._lane(lane)
        free = [i for i in own if i not in avoid] or own
        return min(free, key=lambda i: self.busy[i])

    def _reset(self, i, client):
        """止まった接続を捨てて張り直す（その上の要求は失敗し、それぞれやり直す）。"""
        if self._make is None or self.http[i] is not client:
            return
        self.stats["reset"] += 1
        self.http[i] = self._make()
        self.last_ok[i] = self.loop.time()
        asyncio.ensure_future(client.aclose())

    async def _one(self, make_url, method, lane, i):
        for attempt in range(2):             # 接続が切れたなどの一時的な失敗は 1 回だけやり直す
            client = self.http[i]
            self.busy[i] += 1
            limit = self._limit
            try:
                if limit:                         # 全部の接続で同時に出す要求の上限（config の limit）
                    await limit.acquire()
                try:
                    async with self.slots[i]:
                        t0 = self.loop.time()
                        self.stats["sent"] += 1
                        flight = sum(self.busy) // 16 * 16
                        if self.stats["t0"] is None:
                            self.stats["t0"] = t0
                        r = await asyncio.wait_for(client.request(method, make_url()), self.TIMEOUT)
                        ms = (self.loop.time() - t0) * 1000
                        if len(self.stats["one_ms"]) < 100000:
                            self.stats["one_ms"].append(ms)
                            self.stats["by_flight"].setdefault(flight, []).append(ms)
                        # 数えるだけ（応答でないもの、たとえば試験の偽物の接続が返すものでも止まらないように）
                        self.stats["bytes"] += len(getattr(r, "content", b"") or b"")
                        self.stats["t1"] = self.loop.time()
                        code = getattr(r, "status_code", None)
                        self.stats["status"][code] = self.stats["status"].get(code, 0) + 1
                finally:
                    if limit:
                        limit.release()
                self.last_ok[i] = self.loop.time()
                return r
            except asyncio.TimeoutError:
                self.stats["timeout"] += 1
                # しばらく何も返っていない接続なら、接続ごと止まっているので張り直してやり直す
                if attempt or self.loop.time() - self.last_ok[i] <= self.TIMEOUT / 2:
                    raise
                self._reset(i, client)
                continue
            except self.errors:
                self.stats["error"] += 1
                if attempt:
                    raise
            finally:
                self.busy[i] -= 1
            i = self._pick(lane, {i})

    async def _get(self, make_url, method, lane):
        if self._ground_ready is None:
            self._ground_ready = asyncio.Event()
            self._ground_ready.set()
        # ground は、bulk も ground も混んでいる間は待つ（前は 50 ms ごとに見に行った。今は要求が終わって空いたら起こす）
        if lane == "ground":
            while self.active["bulk"] >= self.BUSY and self.active["ground"] >= self.GROUND_BUSY:
                self._ground_ready.clear()
                await self._ground_ready.wait()
        self.active[lane] += 1
        self.stats["get"] += 1
        t0 = self.loop.time()
        try:
            r = await self._hedged(make_url, method, lane)
            self.stats["ok"] += 1
            if len(self.stats["ms"]) < 100000:
                self.stats["ms"].append((self.loop.time() - t0) * 1000)
            return r
        except BaseException:
            self.stats["fail"] += 1
            raise
        finally:
            self.active[lane] -= 1
            if lane == "bulk":
                self._bulk_at = time.monotonic()
            if self._ground_ready is not None and (self.active["bulk"] < self.BUSY or self.active["ground"] < self.GROUND_BUSY):
                self._ground_ready.set()

    async def _hedged(self, make_url, method, lane):
        tasks, used = {}, set()

        def launch():
            i = self._pick(lane, used)
            used.add(i)
            tasks[asyncio.ensure_future(self._one(make_url, method, lane, i))] = i

        launch()
        tries, wait, error = 1, self.config["hedge"], None
        while tasks:
            done, _ = await asyncio.wait(tasks, timeout=wait if tries < self.TRIES else None,
                                         return_when=asyncio.FIRST_COMPLETED)
            for t in done:
                del tasks[t]
                if t.exception() is None:
                    for other in tasks:
                        other.cancel()
                    return t.result()
                error = t.exception()
            # 遅いか、出したものが全部失敗したら、もう 1 本
            below = self.config["hedge_below"]
            if not done and tasks and below and sum(self.busy) >= below:
                continue                     # 混んでいる間は、遅くても出し直さない（失敗したときは出し直す）
            if tries < self.TRIES and (not done or not tasks):
                launch()
                tries += 1
                self.stats["hedge"] += 1
                wait *= 2
        raise error


class Client:
    def __init__(self, cache_dir="cache", session=None):
        _own_session = session is None
        if session is None:
            session = requests.Session()
            adapter = requests.adapters.HTTPAdapter(pool_connections=8, pool_maxsize=128)
            session.mount("https://", adapter)
        self.http = session                     # マニフェストなどの少ない取得用
        self._net = Net()                       # タイルの取得用（HTTP/2）
        self.sid = "".join(random.choices(string.digits, k=40))
        self.cache_dir = cache_dir
        self.nocache = False                    # 比べる用: 保存した R3D のタイルを読まずに取り直す（/api/netconfig）
        os.makedirs(cache_dir, exist_ok=True)
        self.manifest = Manifest(self._cached("ResourceManifest.pbd", MANIFEST_URL, max_age=3600))
        name = self.manifest.file("altitude")
        base = self.manifest.cache_base or CACHE_BASE
        self.regions = parse_altitude(self._cached(name, base + "xml/" + name))
        self.c3m_url = self.manifest.styles[STYLE_C3M]
        self._r3d = None                        # (URL, 版)。r3d_source が初めて呼ばれたときに決める
        self._r3d_index = None                  # 目録の (URL, 版)
        self._indexes, self._index_lock, self._index_locks = {}, threading.Lock(), {}   # 読んだ目録（新しく使った順）
        self._tile_locks, self._tile_locks_lock = {}, threading.Lock()                  # 取りに行っている最中のタイルの鍵（_tile_lock）
        self._prefetching = set()                                                       # 先読みしている最中の目録
        self._prefetch_pool = None                                                      # 目録を先読みするスレッド（2 本）
        self._by_tile = {}
        for r in self.regions:
            m = re.fullmatch(r"Reg_z9_(\d+)_(\d+)", r["name"] or "")
            if m:
                self._by_tile[(int(m[1]), int(m[2]))] = r
        # 名前がタイル番号でない地域（パリ、シアトルなど 53 か所）は、中心から半径 [m] の中にかかる
        # ズーム 9 のタイルに割り当てる（タイル番号の名前の地域があるタイルはそちらのまま）
        for r in self.regions:
            if not re.fullmatch(r"Reg_z9_(\d+)_(\d+)", r["name"] or ""):
                for k in _tiles_within(r["lat"], r["lon"], r["radius"], 9):
                    self._by_tile.setdefault(k, r)
        if _own_session and self.c3m_url:
            self._net.warm(self.c3m_url)

    def _cached(self, name, url, max_age=None):
        path = os.path.join(self.cache_dir, name)
        if os.path.exists(path) and (max_age is None or time.time() - os.path.getmtime(path) < max_age):
            return open(path, "rb").read()
        r = self.http.get(url, timeout=60)
        r.raise_for_status()
        open(path, "wb").write(r.content)
        return r.content

    def _get(self, url, method="GET", lane="bulk"):
        """認証を付けて GET する（Net.get を見よ）。"""
        return self._net.get(lambda: self.auth(url), method, lane)

    def auth(self, url):
        """URL に sid と accessKey を付ける（pkg/mps/auth/auth.go と同じ）。"""
        AES = _AES
        if AES is None:
            from Crypto.Cipher import AES

        p3 = "".join(random.choices(string.ascii_letters + string.digits, k=16))
        token = TOKEN_P1 + self.manifest.token_p2 + p3
        ts = int(time.time()) + 4200
        u = urlparse(url)
        path = u.path + ("?" + u.query if u.query else "")
        sep = "&" if "?" in url else "?"
        plain = f"{path}{sep}sid={self.sid}{ts}{p3}".encode()
        pad = 16 - len(plain) % 16
        cipher = AES.new(hashlib.sha256(token.encode()).digest(), AES.MODE_CBC, b"\0" * 16)
        enc = base64.b64encode(cipher.encrypt(plain + bytes([pad]) * pad)).decode()
        return f"{url}{sep}sid={self.sid}&accessKey={quote(f'{ts}_{p3}_{enc}', safe='')}"

    def region(self, lat, lon):
        """地点を含む地域。"""
        return self.region_of_tile(*tile_xy(lat, lon, 9), 9)

    def covered(self):
        """Flyover のある地域の、ズーム 9 のタイル番号 (x, y) の並び。"""
        return sorted(self._by_tile)

    def region_of_tile(self, x, y, z, strict=False):
        """タイルを含む地域。地域の名前 Reg_z9_X_Y は、それが覆うズーム 9 のタイル番号
        （北が 0）。名前で見つからなければ、中心がいちばん近い地域にする（export-obj の
        findPlace と同じ選び方。地域が重なる東京などでは外れる）。strict なら None を返す。"""
        k = (x >> (z - 9), y >> (z - 9)) if z >= 9 else None
        if k in self._by_tile or strict:
            return self._by_tile.get(k)
        n = 1 << z
        lon = (x + 0.5) / n * 360 - 180
        lat = math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * (y + 0.5) / n))))
        return min(self.regions, key=lambda r: math.hypot(lat - r["lat"], lon - r["lon"]))

    def tile(self, region, x, y, z, h):
        """C3M のバイト列。データのないタイルは None。y は北が 0 のふつうのタイル番号。"""
        url = (f"{self.c3m_url}?style={STYLE_C3M}&v={region['version']}&region={region['region']}"
               f"&x={x}&y={y}&z={z}&h={h}")
        r = self._get(url)
        if r.status_code == 404 or r.headers.get("content-type") == "image/jpeg":
            return None
        r.raise_for_status()
        return r.content or None

    @contextlib.contextmanager
    def _tile_lock(self, key):
        """同じタイルを同時に取りに行かないための鍵（with で使う）。後から来たほうは待ち、鍵を取ったら保存したファイルを
        読む。鍵は取り終えたら捨てる（取ったタイルの数だけ残り続けないよう）"""
        with self._tile_locks_lock:
            lock = self._tile_locks.setdefault(key, threading.Lock())
        with lock:
            try:
                yield
            finally:
                with self._tile_locks_lock:
                    if self._tile_locks.get(key) is lock:
                        del self._tile_locks[key]

    def tile_cached(self, region, x, y, z, h):
        """tile と同じだが、cache/c3m/<region>_<版>/ に保存し、次からはそれを使う。
        データのないタイルは .empty を置いて覚えておく。同じタイルを同時に頼まれたら 1 回だけ取る。"""
        d = os.path.join(self.cache_dir, "c3m", f"{region['region']}_{region['version']}")
        path = os.path.join(d, f"{z}_{x}_{y}_{h}.c3m")
        b = cache.read(path)
        if b is not None:
            return b
        if os.path.exists(path + ".empty"):
            return None
        with self._tile_lock(("c3m", region["region"], region["version"], z, x, y, h)):
            b = cache.read(path)
            if b is not None:
                return b
            if os.path.exists(path + ".empty"):
                return None
            b = self.tile(region, x, y, z, h)
            os.makedirs(d, exist_ok=True)
            _write(path + ".empty" if b is None else path, b or b"")
            return b

    def r3d_source(self):
        """style 98 のタイルの (URL, 版)。iOS 27 のマニフェストになければ None。"""
        if self._r3d is None:
            m = Manifest(self._cached("ResourceManifest-ios27.pbd", MANIFEST_URL_IOS27, max_age=3600))
            self._r3d = (m.styles[STYLE_R3D], m.versions[STYLE_R3D]) if STYLE_R3D in m.styles else ()
            self._r3d_index = ((m.styles[STYLE_R3D_INDEX], m.versions[STYLE_R3D_INDEX])
                               if STYLE_R3D_INDEX in m.styles else ())
        return self._r3d or None

    def r3d_heights(self, x, y, z):
        """新しい Flyover のタイルの、データのある高さ区分の並び（なければ空）。目録（flyover/c3mm.py）
        から調べるので、タイルを試しに要求しなくて済む。目録が取れないか読めなければ None。"""
        if not self.r3d_source() or not self._r3d_index or not 13 <= z <= 20:
            return None
        iz = 9 if z <= 16 else 13
        key = (iz, x >> (z - iz), y >> (z - iz))
        with self._index_lock:
            lock = self._index_locks.setdefault(key, threading.Lock())
        with lock:                              # 同じ目録を 2 度取らない（別の目録は待たせない）
            with self._index_lock:
                known = key in self._indexes
                index = self._indexes.pop(key, None)
            if not known:
                try:
                    index = self._load_index(*key)
                except Exception as e:
                    print(f"  目録 {key}: {e}", flush=True)
                    return None
            with self._index_lock:
                self._indexes[key] = index
                while len(self._indexes) > 32:
                    del self._indexes[next(iter(self._indexes))]
        if not known:
            self._prefetch_neighbors(*key)
        return index.get((z, x, y), []) if index else []

    def _prefetch_neighbors(self, iz, ix, iy):
        """初めて読んだ目録の東西南北の 4 枚を、別のスレッドで先に読んでおく（カメラを動かしたときに目録を待たない）。
        見えているタイルを取っている間は待つ（Net.turn）。"""
        lim = (1 << iz) - 1
        nbrs = [(iz, nx, ny) for nx, ny in ((ix - 1, iy), (ix + 1, iy), (ix, iy - 1), (ix, iy + 1))
                if 0 <= nx <= lim and 0 <= ny <= lim]
        todo = []
        with self._index_lock:
            for nk in nbrs:
                if nk not in self._indexes and nk not in self._prefetching:
                    self._prefetching.add(nk)
                    todo.append(nk)
            if todo and self._prefetch_pool is None:
                from concurrent.futures import ThreadPoolExecutor
                self._prefetch_pool = ThreadPoolExecutor(max_workers=2, thread_name_prefix="index-prefetch")
            pool = self._prefetch_pool
        if not todo or pool is None:
            return

        def _run(nk):
            try:
                with self._index_lock:
                    lock = self._index_locks.setdefault(nk, threading.Lock())
                with self._net.turn(alone=True), lock:
                    with self._index_lock:
                        if nk in self._indexes:
                            return
                    idx = self._load_index(*nk, lane="back")
                    with self._index_lock:
                        self._indexes[nk] = idx
                        while len(self._indexes) > 32:
                            del self._indexes[next(iter(self._indexes))]
            except Exception:
                pass
            finally:
                with self._index_lock:
                    self._prefetching.discard(nk)

        for nk in todo:
            pool.submit(_run, nk)

    def _load_index(self, z, x, y, lane="bulk"):
        """目録 1 枚の、タイル -> データのある高さ区分の並び（c3mm.heights。cache/style100/<版>/ に保存する）。データのない所は None。"""
        url, v = self._r3d_index
        path = os.path.join(self.cache_dir, f"style{STYLE_R3D_INDEX}", str(v), str(z), f"{x}_{y}.c3mm")
        b = cache.read(path)
        if b is None:
            r = self._get(f"{url}?style={STYLE_R3D_INDEX}&v={v}&x={x}&y={y}&z={z}", lane=lane)
            if r.status_code in (204, 404):
                b = b""
            else:
                r.raise_for_status()
                b = r.content
            os.makedirs(os.path.dirname(path), exist_ok=True)
            _write(path, b)
        return c3mm.heights(b) if b else None

    def r3d_tile(self, region, x, y, z, h, lane="bulk"):
        """R3D（style 98）のバイト列。データのないタイルは None。"""
        url, v = self.r3d_source()
        r = self._get(f"{url}?style={STYLE_R3D}&v={v}&region={region['region']}&x={x}&y={y}&z={z}&h={h}", lane=lane)
        if r.status_code in (204, 404):
            return None
        r.raise_for_status()
        return r.content or None

    def r3d_tile_cached(self, region, x, y, z, h, lane="bulk"):
        """r3d_tile と同じだが、cache/r3d/<region>_<style 98 の版>/ に保存し、次からはそれを使う。
        同じタイルを同時に頼まれたら 1 回だけ取る。"""
        url, v = self.r3d_source()
        d = os.path.join(self.cache_dir, "r3d", f"{region['region']}_{v}")
        path = os.path.join(d, f"{z}_{x}_{y}_{h}.r3d")
        if not self.nocache:
            b = cache.read(path)
            if b is not None:
                return b
            if os.path.exists(path + ".empty"):
                return None
        if lane == "back":              # 番を待ってから鍵を取る（鍵を持って待つと、見えているタイルまで待たせる）
            with self._net.turn():
                return self._r3d_tile_locked(region, x, y, z, h, d, path, v, lane)
        return self._r3d_tile_locked(region, x, y, z, h, d, path, v, lane)

    def _r3d_tile_locked(self, region, x, y, z, h, d, path, v, lane):
        with self._tile_lock(("r3d", region["region"], v, z, x, y, h)):
            if not self.nocache:
                b = cache.read(path)
                if b is not None:
                    return b
                if os.path.exists(path + ".empty"):
                    return None
            b = self.r3d_tile(region, x, y, z, h, lane)
            os.makedirs(d, exist_ok=True)
            _write(path + ".empty" if b is None else path, b or b"")
            return b

    def _style_tile(self, style, x, y, z, ext):
        """衛星画像や地形のタイル（cache/<style>/ に保存する）。データのないものは None。同じタイルを同時に頼まれたら
        1 回だけ取る（前は同じ地形のタイルを 2 つのスレッドが取り、Windows では保存の置き換えがぶつかって失敗した）。"""
        v = self.manifest.versions.get(style, 0)
        path = os.path.join(self.cache_dir, f"style{style}", str(v), str(z), f"{x}_{y}.{ext}")
        b = cache.read(path)
        if b is not None:
            return b or None
        with self._tile_lock((style, v, z, x, y)):
            b = cache.read(path)
            if b is not None:
                return b or None
            url = f"{self.manifest.styles[style]}?style={style}&z={z}&x={x}&y={y}&v={v}"
            r = self._get(url, lane="ground")
            if r.status_code == 404:
                b = b""
            else:
                r.raise_for_status()
                b = r.content
            os.makedirs(os.path.dirname(path), exist_ok=True)
            _write(path, b)
            return b or None

    def satellite(self, x, y, z):
        """衛星画像のタイル（JPEG）。"""
        return self._style_tile(STYLE_SATELLITE, x, y, z, "jpg")

    def dtm(self, x, y, z):
        """地形のタイル（PNG）。範囲の外やデータのないものは None。"""
        if not self.dtm_available(x, y, z):
            return None
        return self._style_tile(STYLE_DTM, x, y, z, "png")

    def dtm_available(self, x, y, z):
        return any(z0 <= z <= z1 and x0 <= x <= x1 and y0 <= y <= y1
                   for x0, y0, x1, y1, z0, z1 in self.manifest.ranges.get(STYLE_DTM, []))

    def dtm_zooms(self):
        return sorted({r[4] for r in self.manifest.ranges.get(STYLE_DTM, [])})


def _write(path, data):
    """書きかけのファイルを別のスレッドに読ませないよう、別名で書いてから置き換える。"""
    tmp = f"{path}.{threading.get_ident()}.tmp"
    with open(tmp, "wb") as fh:
        fh.write(data)
    os.replace(tmp, path)


def parse_altitude(raw):
    out = []
    for t in ET.fromstring(raw).iter("trigger"):
        if t.get("region") is None or t.get("latitude") is None:
            continue
        out.append({"name": t.get("name"), "region": int(t.get("region")),
                    "version": int(t.get("version", 0)), "radius": float(t.get("radius", 0)),
                    "lat": math.degrees(float(t.get("latitude"))),
                    "lon": math.degrees(float(t.get("longitude")))})
    return out


def _tiles_within(lat, lon, radius, z):
    """中心 (lat, lon) から radius [m] の円にかかる、ズーム z のタイル番号 (x, y) の並び。"""
    n = 1 << z
    mlat = 111320.0
    mlon = mlat * math.cos(math.radians(lat))
    edge = lambda y: math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * y / n))))   # タイルの北の端の緯度
    cx, cy = tile_xy(lat, lon, z)
    out, k = [], 1
    while 360 / n * mlon * (k - 1) <= radius:
        k += 1
    for x in range(cx - k, cx + k + 1):
        for y in range(max(cy - k, 0), min(cy + k, n - 1) + 1):
            w, e = x / n * 360 - 180, (x + 1) / n * 360 - 180
            dx = max(w - lon, 0, lon - e) * mlon              # 円の中心からタイルのいちばん近い点まで
            dy = max(edge(y + 1) - lat, 0, lat - edge(y)) * mlat
            if math.hypot(dx, dy) <= radius:
                out.append((x % n, y))
    return out


def tile_xy(lat, lon, z):
    """ふつうのタイル番号（北が 0）。"""
    n = 1 << z
    x = int(n * (lon + 180) / 360)
    y = int(n * (1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2)
    return x, y
