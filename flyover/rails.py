"""線路の高さを、新しい Flyover（R3D）の写真の 3D から測る（高岡専用のビューア takaoka.html の、走る電車が浮いたり
沈んだりしないように）。

1. OpenStreetMap の線路（osm.ways）に沿って 2 m ごとに点を打つ。トンネルと、電車を走らせない側線などは測らない。
2. 点の真上から見下ろして、ズーム 20 のタイルの三角形と交わる高さを全部集める（線路の真ん中と、左右 0.6 m）。
3. 集めた高さの中から、勾配がなめらかに変わる 1 本の線を動的計画法で選ぶ（10 m ごと。勾配は鉄道 3%、路面電車 5% まで）。線より上に
   面があるのは、止まった電車・駅の屋根・跨線橋などでよくあるので軽く、線より下にしか面がないのは重く数える。
   こうすると、屋根や電車の下も、その前後の線路をなめらかにつないだ高さになる。
4. 選んだ線の近くの面の高さでならす。
5. 長い高架や橋では、床の幅を横に測り、床の真ん中と線路の間隔がまわりと 1.5 m より大きく違う所を、地図の線路が横に
   ずれている所とみなして、線路をずらしてから測り直す（庄川を渡る新幹線の橋では、地図の線路が 5 m ほど外にある）。

タイル（ズーム 14）の境目で段差ができないよう、となりのタイルの線路も PAD [m] 先までつないで測る。

返すもの: {"step": 点の間隔 m, "rails": [...], "sides": [...]}。rails は osm.ways の rails と同じ並びで、線の始めから終わりまで等間隔に
並んだ高さ（楕円体高、cm の整数）。測らない線は null、写真の 3D のない所の点も null。"sides": rails と同じ形で、線路を
左（線の向きに対して）へずらす長さ（cm の整数）。ずらさない線は null。

Apple のデータから作るので、リポジトリには入れない（cache/rails/ に置く）。"""

import math

import numpy as np

from . import r3d
from .carve import lla_ecef
from .client import tile_xy

ZOOM = 20
VERSION = 1           # 測り方を変えたら上げる（cache/rails/ の古いものを使わないよう）
STEP = 2.0            # 点の間隔 [m]
PAD = 300.0           # となりのタイルの線路を、どこまでつないで測るか [m]
SIDES = (-0.6, 0.0, 0.6)      # 線路の真ん中から左右へ [m]
NODE = 10.0           # 線を選ぶときの点の間隔 [m]
DH = 0.05             # 線を選ぶときの高さの刻み [m]（NODE で割ると勾配の刻み 0.5%）
GRADES = 6, 10        # 勾配の上限（刻みの数）。鉄道は 3%、路面電車は 5%
COVER = 2.5           # 面の上にこれより離れて別の面があれば、屋根や高架に覆われた面とみなす [m]


def hits(raws, x, y, pts):
    """点 pts（(緯度, 経度) の並び）の真下にある面の高さ（楕円体高 [m]、低い順）の並び。raws はタイル (x, y) の R3D。"""
    n = 1 << ZOOM
    la, lo = math.atan(math.sinh(math.pi * (1 - 2 * (y + 0.5) / n))), math.radians((x + 0.5) / n * 360 - 180)
    o = lla_ecef(math.degrees(la), math.degrees(lo))
    # 東・北・上（楕円体に垂直。web.enu_basis の上は地球の中心からの向きで、15 m 先で 5 cm ずれるので使わない）
    R = np.array([[-math.sin(lo), math.cos(lo), 0],
                  [-math.sin(la) * math.cos(lo), -math.sin(la) * math.sin(lo), math.cos(la)],
                  [math.cos(la) * math.cos(lo), math.cos(la) * math.sin(lo), math.sin(la)]])
    tris = []
    for raw in raws:
        t = r3d.parse(raw, trees=False)
        for m in t.meshes:
            if m.kind:                      # 範囲の端の帯や面は使わない
                continue
            P = (t.to_ecef(m.vertices) - o) @ R.T
            tris += [P[F] for F in m.groups.values() if len(F)]
    if not tris:
        return [[] for _ in pts]
    return _down(np.concatenate(tris), (np.array([lla_ecef(*p) for p in pts]) - o) @ R.T[:, :2])


def _down(T, Q):
    """三角形 T（(k, 3, 3)）と、平面の点 Q（(n, 2)）それぞれを通る縦の線が交わる高さ（低い順、1 cm 単位で重なりを除く）。"""
    x, y = T[:, :, 0], T[:, :, 1]
    x0, x1 = np.minimum(np.minimum(x[:, 0], x[:, 1]), x[:, 2]), np.maximum(np.maximum(x[:, 0], x[:, 1]), x[:, 2])
    y0, y1 = np.minimum(np.minimum(y[:, 0], y[:, 1]), y[:, 2]), np.maximum(np.maximum(y[:, 0], y[:, 1]), y[:, 2])
    # 点のどれかの上に来うる三角形だけを、西の端の順に並べて残す（点ごとに見る数を減らす）
    k = np.nonzero((x0 <= Q[:, 0].max()) & (x1 >= Q[:, 0].min()) & (y0 <= Q[:, 1].max()) & (y1 >= Q[:, 1].min()))[0]
    k = k[np.argsort(x0[k], kind="stable")]
    T, x0, x1, y0, y1 = T[k], x0[k], x1[k], y0[k], y1[k]
    near = [np.nonzero((x1[:e] >= q[0]) & (y0[:e] <= q[1]) & (y1[:e] >= q[1]))[0]
            for q, e in zip(Q, np.searchsorted(x0, Q[:, 0], "right"))]
    who, k = np.repeat(np.arange(len(Q)), [len(n) for n in near]), np.concatenate(near)      # 点と三角形の組
    A, B, C, q = T[k, 0], T[k, 1], T[k, 2], Q[who]
    d = (B[:, 0] - A[:, 0]) * (C[:, 1] - A[:, 1]) - (C[:, 0] - A[:, 0]) * (B[:, 1] - A[:, 1])
    ok = np.abs(d) > 1e-6                   # 縦に立った面は除く
    A, B, C, d, q, who = A[ok], B[ok], C[ok], d[ok], q[ok], who[ok]
    u = ((q[:, 0] - A[:, 0]) * (C[:, 1] - A[:, 1]) - (C[:, 0] - A[:, 0]) * (q[:, 1] - A[:, 1])) / d
    v = ((B[:, 0] - A[:, 0]) * (q[:, 1] - A[:, 1]) - (q[:, 0] - A[:, 0]) * (B[:, 1] - A[:, 1])) / d
    k = (u >= -1e-6) & (v >= -1e-6) & (u + v <= 1 + 1e-6)
    h = np.round(A[k, 2] + u[k] * (B[k, 2] - A[k, 2]) + v[k] * (C[k, 2] - A[k, 2]), 2).tolist()
    out = [set() for _ in Q]
    for i, z in zip(who[k].tolist(), h):
        out[i].add(z)
    return [sorted(s) for s in out]


def fit(dist, cands, pins=(), grades=GRADES[0]):
    """線路の高さ。dist: 点の道のり [m]（小さい順）、cands: 点ごとの面の高さの並び（低い順）、pins: 通らせたい所
    [(道のり, 高さ), ...]（ほかの線路との分かれ目）、grades: 勾配の上限。面がほとんどなければ None。"""
    dist = np.asarray(dist, float)
    every = [h for c in cands for h in c]
    if len(every) < 5:
        return None
    low = [c[0] for c in cands if c]        # 点ごとのいちばん低い面。線がこれより大きく外へ出ることはない
    base, top = min(low) - 1, np.percentile(every, 99) + 1
    grid = np.arange(base, top + DH, DH)
    nodes = int(math.ceil(dist[-1] / NODE)) + 1
    data = np.zeros((nodes, len(grid)), np.float32)
    at = np.minimum(np.round(dist / NODE).astype(int), nodes - 1)
    for i, c in zip(at, cands):
        if c:
            c = np.array(c)
            d = (grid[:, None] - c) / 0.3          # 正: 線のほうが面より上
            # 覆われた面（駅の屋根や高架の下）は、写真に写らない所で形が乱れているので、面がないより少しましなだけにする
            covered = 0.9 * (c[-1] - c > COVER)
            data[i] += np.where(d > 0, np.minimum(covered + d, 3.0), np.minimum(covered - d, 1.0)).min(1)
    for u, h in pins:
        data[min(int(round(u / NODE)), nodes - 1)] += np.minimum(np.abs(grid - h) / 0.05, 100)
    S = np.arange(-grades, grades + 1)
    turn = np.abs(S[:, None] - S[None])
    turn = (turn + np.where(turn > 2, 50, 0)).astype(np.float32)      # [前の勾配, 次の勾配]。勾配の変化に罰
    cost, back = np.tile(data[0], (len(S), 1)), []
    for j in range(1, nodes):
        new, frm = np.full_like(cost, 1e9), np.empty(cost.shape, np.int8)
        for a, s in enumerate(S):
            opt = cost + turn[:, a, None]
            frm[a] = opt.argmin(0)
            best = opt.min(0)
            if s > 0:
                new[a, s:] = best[:-s]
            elif s < 0:
                new[a, :s] = best[-s:]
            else:
                new[a] = best
        cost = new + data[j]
        back.append(frm)
    a, k = np.unravel_index(cost.argmin(), cost.shape)
    path = [k]
    for frm in reversed(back):
        k = k - S[a]
        a = frm[a, k]
        path.append(k)
    z = np.interp(dist, np.arange(nodes) * NODE, grid[path[::-1]])
    # 選んだ線から 35 cm 以内の面とのずれを、前後 10 m ほどでならして足す（近くに面がなければ足さない）
    r = np.array([min((h - v for h in c if c[-1] - h <= COVER), key=abs) if c else 9.0 for c, v in zip(cands, z)])
    w = (np.abs(r) < 0.35).astype(float)
    m = 12
    g = np.exp(-0.5 * (np.arange(-m, m + 1) * STEP / 10) ** 2)
    num, den = np.convolve(r * w, g)[m:-m], np.convolve(w, g)[m:-m]
    return z + num / (den + 0.3)


def deck(z, across, offs):
    """高架の床の [真ん中, 幅]（線路から左へ [m]）。z: 線路の高さ、across: 左右へ offs [m] の点ごとの面の高さの並び。
    床が見つからないか、広すぎる（地面や盛り土）ときは None。"""
    on = [any(-2.5 < h - z < 1.5 for h in c) for c in across]
    runs, start = [], None
    for i, v in enumerate(on + [False]):
        if v and start is None:
            start = i
        elif not v and start is not None:
            runs.append((offs[start], offs[i - 1]))
            start = None
    if not runs:
        return None
    a, b = min(runs, key=lambda q: max(q[0], -q[1], 0))           # 線路をまたぐか、いちばん近いもの
    return ((a + b) / 2, b - a) if 6 < b - a < 14 and a > offs[0] and b < offs[-1] else None


def drift(dist, decks):
    """地図の線路の横のずれ [m]（左が正。この分だけ左へずらす）。decks: deck の返すものの並び。長い高架がなければ None。"""
    have = [i for i, d in enumerate(decks) if d]
    if len(have) < 15:
        return None
    mid, wide = np.median([decks[i] for i in have], axis=0)       # いつもの間隔と幅
    have = [i for i in have if abs(decks[i][1] - wide) < 2]
    if len(have) < 15:
        return None
    dist = np.asarray(dist, float)
    d = np.array([decks[i][0] - mid for i in have])
    d = np.array([np.median(d[max(i - 1, 0):i + 2]) for i in range(len(d))])
    d *= np.clip(np.abs(d) - 1.5, 0, 1)                   # 小さなずれは直さない
    d = np.interp(dist, dist[have], d)
    far = np.abs(dist[:, None] - dist[have]).min(1)               # 床の見つからない所では 0 へ戻す
    d *= np.clip(1.5 - far / 60, 0, 1)
    return d if np.abs(d).max() > 0.5 else None


def chains(lines):
    """まっすぐつながる線をつないだもの。lines: [(種類, 平面の点 [[東 m, 北 m], ...])] -> [[(線の番号, 逆向きか), ...], ...]。
    分かれ目では、いちばんまっすぐ続く組だけをつなぐ。タイルの端で切れた所は少しずれるので、3 m 以内なら同じ点とみなす。"""
    ends = []                               # (線, 端, 点, 外への向き)
    for i, (_, P) in enumerate(lines):
        for e, (p, q) in enumerate(((P[1], P[0]), (P[-2], P[-1]))):
            v = np.subtract(q, p)
            ends.append((i, e, np.asarray(q), v / (np.hypot(*v) or 1)))
    pairs = []
    if ends:
        Q = np.array([e[2] for e in ends])
        for k, (i, e, q, v) in enumerate(ends):
            for m in np.nonzero(np.hypot(*(Q[k + 1:] - q).T) < 3)[0] + k + 1:
                i2, e2, _, v2 = ends[m]
                if i2 != i and lines[i][0] == lines[i2][0] and v @ v2 < -0.8:
                    pairs.append((float(v @ v2), (i, e), (i2, e2)))
    link = {}
    for _, p, q in sorted(pairs):
        if p not in link and q not in link:
            link[p], link[q] = q, p
    out, seen = [], set()
    for i in range(len(lines)):
        if i in seen:
            continue
        cur, been = (i, 0), {i}             # cur: (線, 入る端)。まず、つながりの始めまで戻る
        while cur in link and link[cur][0] not in been:
            j, e = link[cur]
            been.add(j)
            cur = (j, 1 - e)
        ch = []
        while cur and cur[0] not in seen:
            seen.add(cur[0])
            ch.append((cur[0], cur[1] == 1))
            cur = link.get((cur[0], 1 - cur[1]))
        out.append(ch)
    return out


def _sample(P):
    """折れ線 P（平面 [m]）の上の、等間隔（STEP 以下）の点と向き。両端を含む。"""
    P = np.asarray(P, float)
    d = np.r_[0, np.cumsum(np.hypot(*np.diff(P, axis=0).T))]
    n = max(2, int(math.ceil(d[-1] / STEP)) + 1)
    u = np.linspace(0, d[-1], n)
    q = np.stack([np.interp(u, d, P[:, 0]), np.interp(u, d, P[:, 1])], 1)
    k = np.clip(np.searchsorted(d, u, side="right") - 1, 0, len(P) - 2)
    v = np.diff(P, axis=0)[k]
    return u, q, v / np.maximum(np.hypot(*v.T), 1e-9)[:, None]


def heights(client, ways, x, y, run, submit):
    """ズーム 14 のタイル (x, y) の線路の高さ（上の「返すもの」）。ways(x, y): osm.ways の返すもの、run(fn, 並び): 並べて
    取得する、submit(fn, ...): 計算を別のプロセスでする（Future を返す）。"""
    n = 1 << 14
    lat0 = math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * (y + 0.5) / n))))
    lon0 = (x + 0.5) / n * 360 - 180
    ky, kx = 111132.95 - 559.85 * math.cos(2 * math.radians(lat0)), 111319.49 * math.cos(math.radians(lat0))
    kx /= math.sqrt(1 - 0.00669438 * math.sin(math.radians(lat0)) ** 2)
    half = 40075016.7 / n * math.cos(math.radians(lat0)) / 2
    own = ways(x, y)["rails"]
    lines, index, bridge = [], [], []       # 線（種類, 平面の点）、このタイルの線なら rails の番号、橋か

    def add(row, i):
        c = row[6]
        lines.append((row[0], [((c[k + 1] - lon0) * kx, (c[k] - lat0) * ky) for k in range(0, len(c), 2)]))
        index.append(i)
        bridge.append(bool(row[2]))

    beyond = set()                          # タイルの端で切れた線の続く、となりのタイル
    for i, row in enumerate(own):
        if row[1] or row[3]:                # 側線など（service）とトンネル
            continue
        add(row, i)
        P = lines[-1][1]
        for cut, (p, q) in ((row[4], (P[1], P[0])), (row[5], (P[-2], P[-1]))):
            if cut:
                v = np.subtract(q, p)
                e, no = np.asarray(q) + v / (np.hypot(*v) or 1) * 5
                beyond.add(tile_xy(lat0 + no / ky, lon0 + e / kx, 14))
    for nx, ny in sorted(beyond - {(x, y)}):
        for row in ways(nx, ny)["rails"]:
            if not row[1] and not row[3]:
                add(row, None)
    pts = []                                # 線ごとの点（道のり、測るか、平面の位置、向き）
    for _, P in lines:
        u, q, v = _sample(P)
        pts.append((u, np.abs(q).max(1) < half + PAD, q, v))
    raws = {}                               # ズーム 20 のタイル -> R3D

    def fetch(t):
        region = client.region_of_tile(*t, ZOOM, strict=True)
        if region is None:
            return []
        raws = [client.r3d_tile_cached(region, *t, ZOOM, h, lane="back") for h in client.r3d_heights(*t, ZOOM) or []]
        return [b for b in raws if b]

    def look(want):
        """want: [(名前, 線, 点, 左へ [m])] -> {名前: その点の面の高さの並び}。写真の 3D のない点は入れない。"""
        by = {}
        for name, i, k, o in want:
            q, v = pts[i][2][k], pts[i][3][k]
            p = (lat0 + (q[1] + v[0] * o) / ky, lon0 + (q[0] - v[1] * o) / kx)
            by.setdefault(tile_xy(*p, ZOOM), []).append((name, p))
        new = [t for t in by if t not in raws]
        raws.update(zip(new, run(fetch, new)))
        jobs = [(t, submit(hits, raws[t], *t, [p for _, p in by[t]])) for t in by if raws[t]]
        got = {}
        for t, job in jobs:
            for (name, _), h in zip(by[t], job.result()):
                got[name] = sorted(got.get(name, []) + h)
        return got

    # つないだ線ごとの点 [(線, 点)] と、長い高架なら、床の幅を横に測る点。同じタイルを何度も読み解かないよう、
    # 線路の高さと一緒に測る
    offs = np.arange(-15, 15.1, 0.75)
    todo, want = [], [((i, k), i, k, o) for i, (_, near, _, _) in enumerate(pts) for k in np.nonzero(near)[0] for o in SIDES]
    # 長い線から決めて、短い線の端が決めた線の上にあれば（分かれ目）、そこの高さに合わせる
    for ch in sorted(chains(lines), key=lambda ch: -sum(pts[i][0][-1] for i, _ in ch)):
        dist, who, start = [], [], 0.0
        for i, rev in ch:
            u, near = pts[i][:2]
            for k in range(len(u) - 1, -1, -1) if rev else range(len(u)):
                if near[k]:
                    dist.append(start + (u[-1] - u[k] if rev else u[k]))
                    who.append((i, k))
            start += u[-1]
        if all(index[i] is None for i, _ in who):
            continue
        flip = np.array([-1.0 if dict(ch)[i] else 1.0 for i, _ in who])       # 線の向きと、つないだ道のりの向き
        some = []
        if sum(bridge[i] for i, _ in who) * STEP > 300:
            some = [m for m in range(0, len(who), 10) if bridge[who[m][0]]]
            want += [(("横", len(todo), m, j), *who[m], o * flip[m]) for m in some for j, o in enumerate(offs)]
        todo.append((ch, np.subtract(dist, dist[0]), who, flip, some))
    found = look(want)
    out, sides = [None] * len(own), [None] * len(own)
    done = []                               # 決めた線の [(種類, 点, 高さ)]
    for n_ch, (ch, dist, who, flip, some) in enumerate(todo):
        cs = [found.get(w, []) for w in who]
        q, kind, pins = np.array([pts[i][2][k] for i, k in who]), lines[ch[0][0]][0], []
        for e in (0, -1):
            for other, Q, Z in done:
                d = np.hypot(*(Q - q[e]).T)
                if other == kind and d.min() < 1.5:
                    pins.append((dist[e], Z[d.argmin()]))
                    break
        z = submit(fit, dist, cs, pins, GRADES[kind == "tram"]).result()
        if z is None:
            continue
        move = None
        if some:
            move = drift(dist[some], [deck(z[m], [found.get(("横", n_ch, m, j), []) for j in range(len(offs))], offs) for m in some])
        if move is not None:                # 地図の線路が横にずれている。ずらした所で測り直す
            move = np.interp(dist, dist[some], move) * flip
            again = look([(m, *who[m], move[m] + o) for m in np.nonzero(move)[0] for o in SIDES])
            cs = [again.get(m, c) for m, c in enumerate(cs)]
            z = submit(fit, dist, cs, pins, GRADES[kind == "tram"]).result()
        done.append((kind, q, z))
        for m, ((i, k), h) in enumerate(zip(who, z)):
            if index[i] is not None:
                row = out[index[i]] = out[index[i]] or [None] * len(pts[i][0])
                if (i, k) in found:
                    row[k] = int(round(h * 100))
                if move is not None:
                    row = sides[index[i]] = sides[index[i]] or [0] * len(pts[i][0])
                    row[k] = int(round(move[m] * 100))
    return {"step": STEP, "rails": out, "sides": sides}
