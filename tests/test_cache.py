import os
import threading
import time
from concurrent.futures import ThreadPoolExecutor

from flyover import cache


def put(root, rel, size, days):
    p = os.path.join(str(root), *rel.split("/"))
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, "wb") as fh:
        fh.write(b"x" * size)
    t = time.time() - days * 86400
    os.utime(p, (t, t))
    return p


def test_prune_removes_oldest_only_in_known_folders(tmp_path):
    old = put(tmp_path, "glb98_19h/1/a.glb", 400, 50)
    mid = put(tmp_path, "r3d/1/b.r3d", 400, 20)
    new = put(tmp_path, "style7/1/c.jpg", 400, 1)
    empty = put(tmp_path, "c3m/1/d.c3m.empty", 0, 90)
    root_file = put(tmp_path, "ResourceManifest.pbd", 400, 90)
    other = put(tmp_path, "photos/e.jpg", 4000, 90)
    assert cache.prune(str(tmp_path), 1200) == (1200, 0, 0)          # ちょうど上限なら消さない
    assert cache.prune(str(tmp_path), 1000) == (1200, 400, 1)
    assert not os.path.exists(old)
    assert all(map(os.path.exists, (mid, new, empty, root_file, other)))


def test_read_marks_as_used(tmp_path):
    a = put(tmp_path, "r3d/a", 400, 50)
    b = put(tmp_path, "r3d/b", 400, 20)
    assert cache.read(a) == b"x" * 400
    cache.prune(str(tmp_path), 500)
    assert os.path.exists(a) and not os.path.exists(b)               # 読んだほうが残る
    assert cache.read(b) is None


def test_watch_zero_means_no_limit(tmp_path):
    assert cache.watch(str(tmp_path), 0) is None


def test_read_while_pruning(tmp_path):
    """消している最中に読んでも、中身か None が返る（Windows では PermissionError になっていた）。"""
    paths = [put(tmp_path, f"r3d/{i}", 10, 50) for i in range(3000)]
    t = threading.Thread(target=cache.prune, args=(str(tmp_path), 1))
    t.start()
    with ThreadPoolExecutor(16) as ex:
        for _ in range(3):
            assert all(b in (None, b"x" * 10) for b in ex.map(cache.read, paths))
    t.join()
