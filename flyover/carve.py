"""新しい Flyover（R3D）の写真の 3D から、止まっている電車や車を切り出す（高岡専用のビューア takaoka.html の、走る電車と車の形）。
下の説明は電車のもの。車（長さ 8 m 以下）は、高さなどの決まった値を大きさに合わせて小さくする。

1. 電車の両端のおおよその緯度経度 a・b のまわりの、ズーム 20 のタイルを集める（cache/r3d/ に残る）。
2. a から b への向きを x（前）、その左を y、上を z にする。電車のまわりの低い所（5 % の高さ）を地面（レールの高さ）にする。
3. 地面から 1.2 m より上の点で、向きと真ん中を合わせ直す。長さ L と幅 W は実物の値を使い、写真のきれいな側
   （keep）の端や側面を基準に真ん中を決める（反対側は、隣の車両や建物がくっついていることが多い）。
4. 長さ L・幅 W・高さ H の箱（幅は広め）で三角形を切る（箱の面で三角形を切り、UV もつなぐ）。最後に幅を W に縮める。
5. 写真のきれいな半分（keep: "x-" なら後ろ半分、"y+" なら左半分）だけを残し、それを縦の軸のまわりに 180 度回したものを
   足して、反対の半分にする（両端に運転台のある電車は、ほぼこの形で対称。鏡に映すのと違い、文字や絵が裏返らない）。
   mirror なら、回さずに映したものにする（keep が "y+"・"y-" なら左右に、"x-"・"x+" なら前後に。前後に映すと、側面の絵が
   真ん中でつながる）。keep が "none" なら全部を残す（写真の両側がきれいなとき）。trim なら両端を切り落とす。
   roof（高さ m）なら、それより上の、両わきの 0.4 m と前後の 4 分の 1 ずつを除いた所（屋根の真ん中）は半分にせず、写真の
   全部をそのまま使う（屋根の機器が真ん中からずれている車両は、回すと機器が 2 つに増えて、真ん中に切れ目ができるので）。
6. half なら前半分（x ≥ 0）だけにする（2 車体をつないだ路面電車の 1 車体。後ろの車体は、これを逆向きに置いたもの）。

返すもの（バイト列。"CRV1"）: 4 バイトの印、JSON の長さ（u32）、JSON、頂点（float32 の x, y, z, u, v。v は画像の上が 0）、画像（JPEG）。
JSON: {"len", "width", "height", "paint"（車体の色）, "parts"（{名前: [画像の番号, 幅 m, 高さ m]}）, "verts": [始め（バイト）, 数], "groups": [[最初の頂点, 頂点の数, 画像の番号]], "images": [[始め, 長さ]]}。
形の原点は車体の真ん中の真下（レールの高さ）。切り出したものが小さすぎれば（写真が撮り直されて、そこに電車がいないなど）None。

Apple のデータなので、リポジトリには入れない（cache/carve/ に置く）。"""

import io
import json
import math
import struct

import numpy as np

from . import r3d
from .client import tile_xy
from .web import enu_basis, to_jpeg

ZOOM = 20
VERSION = 12          # 切り出し方を変えたら上げる（cache/carve/ の古いものを使わないよう）


def lla_ecef(lat, lon, h=0.0):
    """緯度・経度 [度] と楕円体高 [m] から ECEF [m]（WGS84）。"""
    a, f = 6378137.0, 1 / 298.257223563
    e2 = f * (2 - f)
    la, lo = math.radians(lat), math.radians(lon)
    n = a / math.sqrt(1 - e2 * math.sin(la) ** 2)
    return np.array([(n + h) * math.cos(la) * math.cos(lo), (n + h) * math.cos(la) * math.sin(lo),
                     (n * (1 - e2) + h) * math.sin(la)])


def _tiles(client, lat, lon, r):
    """(lat, lon) から r [m] の範囲にかかる、ズーム 20 のタイルの R3D を読んだものの並び。"""
    dlat, dlon = r / 111000, r / (111000 * math.cos(math.radians(lat)))
    x0, y0 = tile_xy(lat + dlat, lon - dlon, ZOOM)
    x1, y1 = tile_xy(lat - dlat, lon + dlon, ZOOM)
    out = []
    for x in range(x0, x1 + 1):
        for y in range(y0, y1 + 1):
            region = client.region_of_tile(x, y, ZOOM, strict=True)
            if region is None:
                continue
            for h in client.r3d_heights(x, y, ZOOM) or []:
                b = client.r3d_tile_cached(region, x, y, ZOOM, h)
                if b:
                    try:
                        out.append(r3d.parse(b))
                    except Exception:      # 読めない区分は飛ばす
                        pass
    return out


def _clip(P, U, n, d):
    """三角形（P: (k, 3, 3)、U: (k, 3, 2)）を面 n·p ≤ d の側で切る。切ったものも三角形の並びで返す。"""
    s = P @ n - d                           # (k, 3)。0 以下が残す側
    inside = s <= 0
    full = inside.all(1)
    outP, outU = [P[full]], [U[full]]
    for k in np.nonzero(inside.any(1) & ~full)[0]:
        poly, puv = [], []
        for i in range(3):
            j = (i + 1) % 3
            a, b, sa, sb = P[k, i], P[k, j], s[k, i], s[k, j]
            if sa <= 0:
                poly.append(a)
                puv.append(U[k, i])
            if (sa <= 0) != (sb <= 0):
                t = sa / (sa - sb)
                poly.append(a + (b - a) * t)
                puv.append(U[k, i] + (U[k, j] - U[k, i]) * t)
        for i in range(1, len(poly) - 1):  # 多角形（3〜4 角）を扇形の三角形に
            outP.append(np.array([[poly[0], poly[i], poly[i + 1]]]))
            outU.append(np.array([[puv[0], puv[i], puv[i + 1]]]))
    return np.concatenate(outP), np.concatenate(outU)


def _body(Q, my, W, H, r, lo=1.2, step=0.25):
    """車体の前後の端 (x0, x1)。地面から lo〜H の、幅 W の帯の中の三角形が x の向きに覆う所を 0.25 m ごとに
    印を付け、途切れずに続くいちばん長い所にする（前後に、隙間を空けて止まっているほかの車両を除くため）。"""
    C = Q.mean(1)
    sel = (C[:, 2] > lo) & (C[:, 2] < H) & (np.abs(C[:, 1] - my) < W / 2 + 0.3) & (np.abs(C[:, 0]) < r)
    bins = np.zeros(int(2 * r / step) + 2, bool)
    for t in Q[sel]:
        x = (np.clip(t[:, 0], -r, r) + r) / step
        a, b = x.min(), x.max()
        bins[int(a):int(b) + 1] = True
    best, start = (0, 0), None
    for i, v in enumerate(np.append(bins, False)):
        if v and start is None:
            start = i
        elif not v and start is not None:
            if i - start > best[1] - best[0]:
                best = (start, i)
            start = None
    return best[0] * step - r, best[1] * step - r


def _image(material):
    from PIL import Image
    if material.format != "jpeg":
        from pillow_heif import register_heif_opener
        register_heif_opener()
    return Image.open(io.BytesIO(material.image)).convert("RGB")


def _jpeg(im, quality):
    out = io.BytesIO()
    im.save(out, "JPEG", quality=quality)
    return out.getvalue()


def _band(material, P, U, band):
    """側面（屋根の肩までの、横を向いた面）の、高さ band の中にある画像の点（高さは点ごとに求める）。(画像の配列, 印) か None。"""
    z0, z1 = band
    n = np.cross(P[:, 1] - P[:, 0], P[:, 2] - P[:, 0])
    n /= np.linalg.norm(n, axis=1, keepdims=True) + 1e-9
    sel = (np.abs(n[:, 1]) > 0.25) & (P[:, :, 2].max(1) > z0) & (P[:, :, 2].min(1) < z1)
    if not sel.any():
        return None
    im = _image(material)
    w, h = im.size
    a = np.asarray(im).astype(np.float32)
    m = np.zeros((h, w), bool)
    for t, z in zip(U[sel], P[sel][:, :, 2]):
        q = np.stack([t[:, 0] * w, (1 - t[:, 1]) * h], 1)       # 画像の点（UV の v は下から）
        x0, y0 = np.floor(q.min(0)).astype(int).clip(0, [w - 1, h - 1])
        x1, y1 = np.ceil(q.max(0)).astype(int).clip(0, [w - 1, h - 1])
        X, Y = np.meshgrid(np.arange(x0, x1 + 1) + 0.5, np.arange(y0, y1 + 1) + 0.5)
        d = (q[1, 0] - q[0, 0]) * (q[2, 1] - q[0, 1]) - (q[2, 0] - q[0, 0]) * (q[1, 1] - q[0, 1])
        if abs(d) < 1e-9:
            continue
        b1 = ((X - q[0, 0]) * (q[2, 1] - q[0, 1]) - (q[2, 0] - q[0, 0]) * (Y - q[0, 1])) / d
        b2 = ((q[1, 0] - q[0, 0]) * (Y - q[0, 1]) - (X - q[0, 0]) * (q[1, 1] - q[0, 1])) / d
        b0 = 1 - b1 - b2
        zz = b0 * z[0] + b1 * z[1] + b2 * z[2]
        inside = (b0 > -0.02) & (b1 > -0.02) & (b2 > -0.02) & (zz > z0) & (zz < z1)
        m[y0:y1 + 1, x0:x1 + 1] |= inside
    return a, m


def _patch(band_img):
    """_band の範囲で、ふつうの色から外れた所を、ふつうの色にする。"""
    if band_img is None or band_img[1].sum() < 50:
        return None
    a, m = band_img
    a = a.copy()
    # 帯のふつうの色から外れた所: 暗い所と、色味（いちばん強い色と、ほかの色の差）が 6 割より薄い所（灰色の影など）
    lum = a @ np.float32([0.3, 0.59, 0.11])
    ref = np.median(a[m], 0)
    k = int(np.argmax(ref))
    chroma = a[..., k] - np.delete(a, k, axis=2).max(2)
    rc = float(ref[k] - np.delete(ref, k).max())
    off = m & ((lum < 0.75 * float(ref @ [0.3, 0.59, 0.11])) | (chroma < 0.6 * rc))
    a[off] = ref
    from PIL import Image
    return Image.fromarray(a.astype(np.uint8))


def _elevation(groups, image, box, ppm=40):
    """切り出した形を、左（+y）の真横から見た絵（写真のまま）。image(k): 画像 k（PIL）。box = (x0, x1, z0, z1) [m] の範囲、
    1 m あたり ppm 画素。"""
    from PIL import Image
    x0, x1, z0, z1 = box
    w, h = max(1, round((x1 - x0) * ppm)), max(1, round((z1 - z0) * ppm))
    out = np.zeros((h, w, 3), np.float32)
    depth = np.full((h, w), -np.inf)
    X, Z = np.meshgrid(x0 + (np.arange(w) + 0.5) / ppm, z1 - (np.arange(h) + 0.5) / ppm)
    for k, P, U in groups:
        n = np.cross(P[:, 1] - P[:, 0], P[:, 2] - P[:, 0])
        sel = n[:, 1] > 0.3 * (np.linalg.norm(n, axis=1) + 1e-9)          # 左を向いた面
        if not sel.any():
            continue
        a = np.asarray(image(k)).astype(np.float32)
        ih, iw = a.shape[:2]
        for t, uv in zip(P[sel], U[sel]):
            q = t[:, [0, 2]]
            c0 = np.floor((q[:, 0].min() - x0) * ppm).astype(int); c1 = np.ceil((q[:, 0].max() - x0) * ppm).astype(int)
            r0 = np.floor((z1 - q[:, 1].max()) * ppm).astype(int); r1 = np.ceil((z1 - q[:, 1].min()) * ppm).astype(int)
            c0, r0 = max(c0, 0), max(r0, 0)
            c1, r1 = min(c1, w - 1), min(r1, h - 1)
            if c0 > c1 or r0 > r1:
                continue
            xx, zz = X[r0:r1 + 1, c0:c1 + 1], Z[r0:r1 + 1, c0:c1 + 1]
            d = (q[1, 0] - q[0, 0]) * (q[2, 1] - q[0, 1]) - (q[2, 0] - q[0, 0]) * (q[1, 1] - q[0, 1])
            if abs(d) < 1e-9:
                continue
            b1 = ((xx - q[0, 0]) * (q[2, 1] - q[0, 1]) - (q[2, 0] - q[0, 0]) * (zz - q[0, 1])) / d
            b2 = ((q[1, 0] - q[0, 0]) * (zz - q[0, 1]) - (xx - q[0, 0]) * (q[1, 1] - q[0, 1])) / d
            b0 = 1 - b1 - b2
            yy = b0 * t[0, 1] + b1 * t[1, 1] + b2 * t[2, 1]
            m = (b0 >= -0.01) & (b1 >= -0.01) & (b2 >= -0.01) & (yy > depth[r0:r1 + 1, c0:c1 + 1])
            if not m.any():
                continue
            u = b0 * uv[0, 0] + b1 * uv[1, 0] + b2 * uv[2, 0]
            v = b0 * uv[0, 1] + b1 * uv[1, 1] + b2 * uv[2, 1]
            px = np.clip((u * iw).astype(int), 0, iw - 1)
            py = np.clip(((1 - v) * ih).astype(int), 0, ih - 1)
            sub, dsub = out[r0:r1 + 1, c0:c1 + 1], depth[r0:r1 + 1, c0:c1 + 1]
            sub[m] = a[py[m], px[m]]
            dsub[m] = yy[m]
    return Image.fromarray(out.clip(0, 255).astype(np.uint8))


def carve(client, a, b, L, W, H=4.5, keep="x-", end=None, side=None, trim=0.0, mirror=False, half=False, fill=None, parts=None, z0=0.0,
          roof=None, bottom=0.15, fit=False, nose=0.0, shift=0.0, quality=90):
    """a・b: 電車の両端のおおよその (緯度, 経度)。L・W・H: 実物の長さ・幅・高さ [m]。keep・half はファイルの初めの説明を見よ。
    end（"x-" か "x+"）・side（"y+" か "y-"）: 真ん中を測る基準にする、写真のきれいな端と側面（None なら両側の真ん中。
    side の既定は keep と同じ向きで、"mid" なら keep が "y+"・"y-" でも両側の真ん中）。
    end が "fix" なら、前後の真ん中は a と b の真ん中のまま（つながった車両の 1 両だけを切るとき。a・b は車両の端に正しく置く）。
    既定は keep と同じ向き。end を決めなければ、写真の車体の前後の端の真ん中を真ん中にし、長さを L に合わせて伸び縮みさせる
    （12 % までの違いのとき）。trim [m]: 両端からこの長さを切り落とす（前の顔が隠れて撮れておらず、屋根から地面へ垂れた
    幕のようになっているとき。ビューアは、そこに組み立てた形の運転台を付ける）。mirror: 反対の半分を、180 度回したものでなく、
    映したものにする。keep が "y+" か "y-" なら左右に（half と合わせて、前半分の片側だけを使う。後ろ半分が隣の車両と
    くっついて崩れているとき）、"x-" か "x+" なら前後に（側面の絵が真ん中でつながる）。parts: {名前: (x0, x1, z0, z1)}（切り出した形の座標 [m]）: 真横から見た絵のその範囲を
    切り取って、画像として足す（組み立てた運転台に貼るため）。z0 [m]: 地面とみなす低い所から、レールの高さまで（車両基地の
    ピットのように、まわりの低い所がレールより低いとき）。roof [m]: ファイルの初めの説明を見よ。bottom [m]: これより
    低い所は切り捨てる（隣の車両に隠れて、側面の下が写っていないとき。ビューアが組み立てた形の下の部分を足す）。fit: 1 m ごとに、左右の
    側面の外側が ±W/2 になるよう伸び縮みさせる（写真の側面がへこんだり、ゆがんだりしているとき）。nose [m]: fit で、前の
    細くなる鼻の長さ（そこは鼻の始めと同じだけ伸び縮みさせて、形を変えない）。shift [m]: 真ん中を決めたあと、切り出す箱を
    +x の向きにこれだけずらす（写真の車両のつなぎ目が、箱の端からずれているとき）"""
    end = end or (keep if keep[0] == "x" else None)
    side = None if side == "mid" else side or (keep if keep[0] == "y" else None)
    # 大きさで変える値（電車と車で同じ調べ方をするため）: 向きを測る点の下限の高さ、高さを調べる区切りの長さ、
    # 三角形の数の下限
    big = L > 8
    lo = max(min(1.2, 0.45 * H), bottom)    # （bottom より下は隣の車両との間のくずなので、向きと真ん中を測るのに使わない）
    step = min(2.0, L / 4)
    few, least = (50, 150) if big else (15, 40)
    lat, lon = (a[0] + b[0]) / 2, (a[1] + b[1]) / 2
    o = lla_ecef(lat, lon)
    R = enu_basis(o)
    pa, pb = (lla_ecef(*a) - o) @ R.T, (lla_ecef(*b) - o) @ R.T
    ax = (pb - pa)[:2]
    dist = float(np.linalg.norm(ax))
    ax /= dist
    tiles = _tiles(client, lat, lon, max(dist, L) / 2 + 8)
    # 三角形ごとに: 東・北・上の座標、UV、画像の番号
    tris, uvs, img, mats = [], [], [], []
    for t in tiles:
        for m in t.meshes:
            if m.kind:                      # 範囲の端の帯や面は使わない
                continue
            P = (t.to_ecef(m.vertices) - o) @ R.T
            for k, F in m.groups.items():
                if not len(F):
                    continue
                mats.append(t.materials[k])
                tris.append(P[F])
                uvs.append(m.uv[F])
                img.append(np.full(len(F), len(mats) - 1))
    if not tris:
        return None
    P, U, I = np.concatenate(tris), np.concatenate(uvs), np.concatenate(img)

    def frame(P, d, c):
        """向き d（東・北の単位ベクトル）、真ん中 c（東・北）の、前・左・上の座標。"""
        q = P[..., :2] - c
        return np.stack([q @ d, q @ np.array([-d[1], d[0]]), P[..., 2]], -1)

    c = np.zeros(2)
    Q = frame(P, ax, c)
    C = Q.mean(1)
    near = (np.abs(C[:, 0]) < max(dist, L) / 2 + 4) & (np.abs(C[:, 1]) < 4)
    if near.sum() < few:
        return None
    ground = np.percentile(Q[near][..., 2], 5) + z0
    P = P - [0, 0, ground]
    # 向きと真ん中を合わせ直す（地面から 1.2 m より上の、だいたいの箱の中の点で）
    d = ax
    for _ in range(2):
        Q = frame(P, d, c)
        pts = Q.reshape(-1, 3)
        hp = pts[(pts[:, 2] > lo) & (pts[:, 2] < H) & (np.abs(pts[:, 0]) < max(dist, L) / 2 + 2) & (np.abs(pts[:, 1]) < W)]
        if len(hp) < 30:
            return None
        hp = hp[np.abs(hp[:, 1] - np.median(hp[:, 1])) < W / 2 + 0.4]
        xy = hp[:, :2] - hp[:, :2].mean(0)
        w, v = np.linalg.eigh(np.cov(xy.T))
        e = v[:, 1] if v[0, 1] > 0 else -v[:, 1]           # いちばん長い向き（前の向きに近い側）
        d = np.array([d[0] * e[0] - d[1] * e[1], d[1] * e[0] + d[0] * e[1]])
        Q = frame(P, d, c)
        pts = Q.reshape(-1, 3)
        hp = pts[(pts[:, 2] > lo) & (pts[:, 2] < H) & (np.abs(pts[:, 0]) < max(dist, L) / 2 + 2) & (np.abs(pts[:, 1]) < W + 1)]
        my = np.median(hp[:, 1])
        x0, x1 = _body(Q, my, W, H, max(dist, L) / 2 + 2, lo)
        if side:
            # 向き: きれいな側面の線に合わせる（反対の側に建物などがくっついていると、上の向きがずれる）。1 m ごとに、
            # 側面のいちばん外の点（90 %）を取り、直線を当てる
            sg = 1.0 if side == "y+" else -1.0
            xs, ys = [], []
            for xb in np.arange(x0 + 0.5, x1 - 1.5, 1.0):
                m = (hp[:, 0] >= xb) & (hp[:, 0] < xb + 1) & (sg * (hp[:, 1] - my) > 0) & (sg * (hp[:, 1] - my) < W / 2 + 0.8)
                if m.sum() >= 3:
                    xs.append(xb + 0.5)
                    ys.append(np.percentile(sg * hp[m, 1], 90))
            if len(xs) >= 4:
                k = sg * np.polyfit(xs, ys, 1)[0]
                e = np.array([1.0, k]) / math.hypot(1.0, k)
                d = np.array([d[0] * e[0] - d[1] * e[1], d[1] * e[0] + d[0] * e[1]])
                Q = frame(P, d, c)
                pts = Q.reshape(-1, 3)
                hp = pts[(pts[:, 2] > lo) & (pts[:, 2] < H) & (np.abs(pts[:, 0]) < max(dist, L) / 2 + 2) & (np.abs(pts[:, 1]) < W + 1)]
                my = np.median(hp[:, 1])
                x0, x1 = _body(Q, my, W, H, max(dist, L) / 2 + 2, lo)
        # 真ん中: きれいな側の端か側面から、実物の長さか幅の半分
        hp = hp[np.abs(hp[:, 1] - my) < W / 2 + 0.4]
        y0, y1 = np.percentile(hp[:, 1], [1, 99])
        cx = x0 + L / 2 if end == "x-" else x1 - L / 2 if end == "x+" else 0.0 if end == "fix" else (x0 + x1) / 2
        cy = y1 - W / 2 if side == "y+" else y0 + W / 2 if side == "y-" else (y0 + y1) / 2
        c = c + cx * d + cy * np.array([-d[1], d[0]])
    c = c + shift * d          # 切り出す箱を前後にずらす（写真の車両のつなぎ目が、箱の端に来るように）
    measured = x1 - x0
    if not 0.8 * L < measured < 1.25 * L:       # 長さが実物とかけ離れている（電車でないもの）
        return None
    Q = frame(P, d, c)
    # 高さ: 2 m ごとに、車体の上（95 %）と、その両わきの地面（10 %）の差が実物の高さに近く、屋根より 0.6 m 以上高い所に
    # 何もないこと（建物や、坂の道路を電車と取り違えないよう）
    pts = Q.reshape(-1, 3)
    foot = (np.abs(pts[:, 1]) < W / 2 - 0.2) & (pts[:, 2] > 0.2)
    beside = (np.abs(pts[:, 1]) > W / 2 + 0.3) & (np.abs(pts[:, 1]) < W / 2 + 3)
    if not big:     # 車: 地面は、すぐ横（1.5 m まで）の低い方（20 %）の高さ（近くの溝や、隣の建物に引っ張られないよう）
        g2 = np.percentile(pts[beside & (np.abs(pts[:, 1]) < W / 2 + 1.5) & (np.abs(pts[:, 0]) < L / 2), 2], 20)
        P, Q = P - [0, 0, g2], Q - [0, 0, g2]
        pts = Q.reshape(-1, 3)
    hs = []
    for xb in np.arange(-L / 2 + step / 2, L / 2 - step * 1.45, step):
        inb = (pts[:, 0] >= xb) & (pts[:, 0] < xb + step)
        if (foot & inb).sum() >= 3 and (beside & inb).sum() >= 3:
            hs.append(np.percentile(pts[foot & inb, 2], 95) - np.percentile(pts[beside & inb, 2], 10))
    if len(hs) < 3 or not H - min(1.3, 0.35 * H) < np.median(hs) < H + min(0.5, 0.25 * H):
        return None
    above = pts[foot & (np.abs(pts[:, 0]) < L / 2 - 0.5), 2]
    if (above > H + min(0.6, 0.3 * H)).mean() > 0.03:
        return None
    if end is None and abs(measured - L) < 0.12 * L:
        Q = Q * [L / measured, 1, 1]
    # 箱で切る（画像ごとに）
    planes = [((1, 0, 0), L / 2 + 0.2), ((-1, 0, 0), L / 2 + 0.2), ((0, 1, 0), W / 2 + 0.35), ((0, -1, 0), W / 2 + 0.35),
              ((0, 0, 1), H), ((0, 0, -1), -bottom)]
    half_plane = {"x-": (1, 0, 0), "x+": (-1, 0, 0), "y+": (0, -1, 0), "y-": (0, 1, 0), "none": None}[keep]
    groups = []
    for k in range(len(mats)):
        sel = I == k
        if not sel.any():
            continue
        Cm = Q[sel].mean(1)
        sel[sel] = (np.abs(Cm[:, 0]) < L / 2 + 2) & (np.abs(Cm[:, 1]) < W / 2 + 2)
        if not sel.any():
            continue
        p, u = Q[sel], U[sel]
        for n, dd in planes:
            if len(p):
                p, u = _clip(p, u, np.array(n, float), dd)
        if not len(p):
            continue
        if half_plane:
            top = None
            if roof:    # 屋根の真ん中（両わきの 0.4 m と、前後の 4 分の 1 ずつを除く）は全部そのまま。その外と下は半分を回す
                lim, rest = W / 2 - 0.4, []
                for n, dd in (((0, 0, 1.0), roof), ((0, 1.0, 0), -lim), ((0, -1.0, 0), -lim), ((1.0, 0, 0), -L / 4),
                              ((-1.0, 0, 0), -L / 4)):         # 下、右わき、左わき、後ろ、前
                    rest.append(_clip(p, u, np.array(n), dd))
                    p, u = _clip(p, u, -np.array(n), -dd)       # 残り（その面の向こう側）
                top = (p, u)
                p, u = np.concatenate([q[0] for q in rest]), np.concatenate([q[1] for q in rest])
            if len(p):
                p, u = _clip(p, u, np.array(half_plane, float), 0.0)
            # 縦の軸のまわりに 180 度回したもの（x, y の符号を逆に）か、左右に映したもの（y の符号を逆に）を足す
            p = np.concatenate([p, p * (([1, -1, 1] if keep[0] == "y" else [-1, 1, 1]) if mirror else [-1, -1, 1])])
            u = np.concatenate([u, u])
            if top is not None and len(top[0]):
                p, u = np.concatenate([p, top[0]]), np.concatenate([u, top[1]])
            if not len(p):
                continue
        if trim:
            for n in ((1.0, 0, 0), (-1.0, 0, 0)):
                if len(p):
                    p, u = _clip(p, u, np.array(n), L / 2 - trim)
        if half:                            # 前半分だけ。真ん中をその前半分の真ん中に
            p, u = _clip(p, u, np.array([-1.0, 0, 0]), 0.0)
            p = p - [L / 4, 0, 0]
        if len(p):
            groups.append((k, p, u))
    count = sum(len(p) for _, p, _ in groups)
    if not count:
        return None
    # 幅を実物に合わせる（写真の側面は少しふくらんでいることがあるので、箱は広めに切り、側面の外側（97 %）を W / 2 に縮める）
    allp = np.concatenate([p.reshape(-1, 3) for _, p, _ in groups])
    mid = allp[(allp[:, 2] > min(1.0, 0.4 * H)) & (allp[:, 2] < H - min(0.8, 0.25 * H))]
    if len(mid) > 20:
        k = min(1.0, (W / 2) / max(np.percentile(np.abs(mid[:, 1]), 97), 1e-3))
        groups = [(i, p * [1, k, 1], u) for i, p, u in groups]
    if fit:     # 1 m ごとに、左右の側面の外側を ±W/2 に伸び縮みさせる（写真の側面がへこんだり、ゆがんだりしているとき）
        allp = np.concatenate([p.reshape(-1, 3) for _, p, _ in groups])
        side_ = allp[(allp[:, 2] > max(lo, bottom) + 0.1) & (allp[:, 2] < H - 0.8)]
        xs = np.arange(-L / 2, L / 2 - nose + 1e-6, 1.0)     # 前の鼻（nose [m]）は、鼻の始めと同じだけ伸び縮みさせる
        ext = []
        for sg in (1, -1):
            e = np.full(len(xs), np.nan)
            for i, xc in enumerate(xs):
                q = side_[(np.abs(side_[:, 0] - xc) < 1.0) & (sg * side_[:, 1] > 0.3), 1]
                if len(q) >= 4:
                    e[i] = np.percentile(sg * q, 95)
            ok = ~np.isnan(e)
            ext.append(np.interp(xs, xs[ok], e[ok]) if ok.sum() >= 2 else np.full(len(xs), W / 2))
        def stretch(p):
            x, y = p[..., 0], p[..., 1]
            ep, en = np.interp(x, xs, ext[0]), np.interp(x, xs, ext[1])
            k = np.where(y > 0, (W / 2) / np.maximum(ep, 0.3), (W / 2) / np.maximum(en, 0.3))
            return np.stack([x, y * np.minimum(k, 1.6), p[..., 2]], -1)
        groups = [(i, stretch(p), u) for i, p, u in groups]
    if count < least:
        return None
    # 側面の高さ fill = (z0, z1) の帯で、まわりより暗い所（写り込んだ柱の影など）を、帯のふつうの色で塗りつぶす
    bands = {k: _band(mats[k], p, u, fill or (0.35, 0.95)) for k, p, u in groups}
    pics = {k: _patch(bands[k]) if fill else None for k, _, _ in groups}
    # 車体の色（足す運転台などに使う）: 帯の画像の点の色の真ん中の値（0〜1、写真のままの色）
    px = [(np.asarray(pics[k]) if pics[k] is not None else b[0])[b[1]] for k, b in bands.items() if b is not None]
    paint = (np.median(np.concatenate(px), 0) / 255).round(3).tolist() if px else None
    # 書き出す。使う画像だけを JPEG に（番号を詰める）
    used = {k: i for i, (k, _, _) in enumerate(groups)}
    verts, glist = [], []
    first = 0
    for k, p, u in groups:
        uv = u.reshape(-1, 2).copy()
        uv[:, 1] = 1 - uv[:, 1]             # 画像の上を v = 0 に（WebGPU の決まり）
        verts.append(np.concatenate([p.reshape(-1, 3), uv], 1).astype("<f4"))
        glist.append([first, len(p) * 3, used[k]])
        first += len(p) * 3
    vbytes = np.concatenate(verts).tobytes()
    jpegs = [_jpeg(pics[k], quality) if pics[k] is not None else to_jpeg(mats[k], quality) for k, _, _ in groups]
    # parts = {名前: (x0, x1, z0, z1)}: 真横から見た絵から切り取った絵（ビューアが、組み立てた運転台に貼る）
    pinfo = {}
    # （映した側の三角形は裏返っているので、どちら向きの三角形も描く）
    both = [g for k, p, u in groups for g in ((k, p, u), (k, p[:, [0, 2, 1]], u[:, [0, 2, 1]]))]
    for name, box in (parts or {}).items():
        im = _elevation(both, lambda k: pics[k] if pics[k] is not None else _image(mats[k]), box)
        pinfo[name] = [len(jpegs), round(box[1] - box[0], 3), round(box[3] - box[2], 3)]
        jpegs.append(_jpeg(im, quality))
    off = len(vbytes)
    images = []
    for j in jpegs:
        images.append([off, len(j)])
        off += len(j)
    head = {"len": L / 2 if half else L, "width": W, "height": H, "measured": round(float(measured), 2),
            "verts": [0, first], "groups": glist, "images": images, "paint": paint, "parts": pinfo}
    js = json.dumps(head, separators=(",", ":")).encode()
    js += b" " * (-len(js) % 4)
    return b"CRV1" + struct.pack("<I", len(js)) + js + vbytes + b"".join(jpegs)


def read(data):
    """carve の返したバイト列を (JSON, 頂点 (N, 5), [JPEG]) に（調べる用）。"""
    n = struct.unpack_from("<I", data, 4)[0]
    head = json.loads(data[8:8 + n])
    body = data[8 + n:]
    v = np.frombuffer(body[:head["verts"][1] * 20], "<f4").reshape(-1, 5)
    return head, v, [body[a:a + l] for a, l in head["images"]]
