"""地球儀のビューア。Google Earth のように地球全体から寄っていくと、Flyover のある所では
3D の街が見える。Flyover のタイル・衛星画像・地形は、見ている所のものをその場で Apple から
取る（cache/ に保存し、次からはそれを使う）。

    python scripts/earth.py [ポート]          # http://localhost:8000/
    python scripts/earth.py --r3d              # iOS 27 の新しい Flyover（style 98）で見る

ポートは引数、なければ環境変数 PORT、それもなければ 8000。
"""
import argparse
import os
import sys

# numpy の行列計算（OpenBLAS）は、読み込んだときにコアの数だけ作業用のメモリを先に確保する（16 スレッドで、プロセスごとに
# 0.5〜1 GB。作業プロセスと合わせて 6 GB になり、ブラウザーがメモリを確保できずに読み込みに失敗した）。小さな行列しか
# 計算しないので 1 本にする（全部で 0.6 GB。作業プロセスにも引き継がれる）。numpy を読む前に決めておく
os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from flyover import cache, earth  # noqa: E402


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("port", type=int, nargs="?", default=int(os.environ.get("PORT", 8000)))
    ap.add_argument("--cache", default="cache", help="取得したものの保存先")
    ap.add_argument("--cache-limit", type=float, default=cache.LIMIT_GB, metavar="GB",
                    help="保存先の大きさの上限。超えたら長く使っていないものから消す（既定 %(default)s、0 で上限なし）")
    ap.add_argument("--r3d", action="store_true",
                    help="iOS 27 の新しい Flyover（style 98）を近くの景色に使う（遠景とないタイルは今までの C3M）")
    a = ap.parse_args()
    earth.serve(a.port, a.cache, r3d=a.r3d, cache_limit=a.cache_limit)


if __name__ == "__main__":
    main()
