"""cache/ の大きさに上限を付ける。

サーバー（earth.serve）が起動したときと、その後 30 分ごとに裏で大きさを数え、上限を超えていたら、長く使っていない
ファイルから順に、上限の 9 割になるまで消す。消したものは、次に見るときに取り直すか作り直す。

「使った時刻」にはファイルの更新時刻を使う（Windows は読んだ時刻を記録しない設定が多い）。read で読むと、1 日以上
前の時刻なら今の時刻にする。

消すのは、このプログラムが作るフォルダ（KINDS）の中だけ。--cache にほかのものが入ったフォルダを渡されても触らない。
マニフェストなど cache/ の直下のファイルと、「データがない」印の空のファイルも消さない。"""
import os
import re
import threading
import time

LIMIT_GB = 30
KEEP = 0.9              # 超えたら、上限のこの割合まで減らす（毎回少しずつ消さなくて済むよう）
EVERY = 1800            # 数え直す間隔 [秒]
TOUCH = 86400           # 更新時刻を直すのは、これより古いときだけ [秒]（読むたびに書かないよう）
KINDS = re.compile(r"glb\w*|c3m|r3d|r3dshade\w*|style\d+|osm|blackmarble|carve|rails")


def read(path):
    """保存したファイルの中身。なければ None（調べてから読むまでの間に消されても困らないよう、開いてみて決める）。"""
    for i in range(20):
        try:
            with open(path, "rb") as fh:
                b = fh.read()
                old = time.time() - os.fstat(fh.fileno()).st_mtime > TOUCH
            break
        except FileNotFoundError:
            return None
        except PermissionError:          # Windows では、prune が消している最中のファイルを開くとこうなる。消え終わるのを待つ
            if i == 19:
                raise
            time.sleep(0.01)
    if old:
        try:
            os.utime(path)
        except OSError:
            pass
    return b


def scan(root):
    """(更新時刻, 大きさ, 道) の並び。空のファイルは入れない。リンクの先は見ない。"""
    out, todo = [], []
    with os.scandir(root) as it:
        todo += [e.path for e in it if KINDS.fullmatch(e.name) and _is_dir(e)]
    while todo:
        try:
            with os.scandir(todo.pop()) as it:
                for e in it:
                    if _is_dir(e):
                        todo.append(e.path)
                    elif e.is_file(follow_symlinks=False):
                        s = e.stat(follow_symlinks=False)     # Windows では一覧に入っているので、開かずにわかる
                        if s.st_size:
                            out.append((s.st_mtime, s.st_size, e.path))
        except OSError:
            continue
    return out


def _is_dir(e):
    return e.is_dir(follow_symlinks=False) and not (hasattr(e, "is_junction") and e.is_junction())


def prune(root, limit):
    """limit [バイト] を超えていたら古いものから消す。(前の大きさ, 消した大きさ, 消した数) を返す。"""
    files = scan(root)
    total = sum(f[1] for f in files)
    freed = n = 0
    if total > limit:
        files.sort()
        for mtime, size, path in files:
            if total - freed <= limit * KEEP:
                break
            try:
                if os.stat(path).st_mtime != mtime:           # 数えたあとに使われた
                    continue
                os.remove(path)
            except OSError:                                   # 読んでいる途中など。次の回に任せる
                continue
            freed += size
            n += 1
    return total, freed, n


def watch(root, limit_gb=LIMIT_GB):
    """裏で上限を守り続ける。limit_gb が 0 以下なら何もしない。"""
    if limit_gb <= 0:
        return None

    def run():
        while True:
            try:
                total, freed, n = prune(root, limit_gb * 2 ** 30)
                if n:
                    print(f"cache: {total / 2 ** 30:.1f} GB あったので、長く使っていない {n} 個（{freed / 2 ** 30:.1f} GB）を"
                          f"消しました（上限 {limit_gb:g} GB。--cache-limit で変えられます）", flush=True)
            except OSError as e:
                print(f"cache: 大きさを調べられません: {e}", flush=True)
            time.sleep(EVERY)

    t = threading.Thread(target=run, daemon=True)
    t.start()
    return t
