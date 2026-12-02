"""WebGPU 版のビューアの ?light= のない昼の apple が、記録した見た目（tests/data/look_reference.json）のままかのテスト。

Chrome（WebGPU）と Playwright と Apple のタイル（cache/ にないものは取りに行く）がいるので、FLYOVER_LOOK_TEST=1 の
ときだけ動く。中身は scripts/check_look.py。
"""
import os
import sys

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "scripts"))


@pytest.mark.skipif(os.environ.get("FLYOVER_LOOK_TEST") != "1", reason="FLYOVER_LOOK_TEST=1 のときだけ（Chrome と WebGPU がいる）")
def test_apple_look_unchanged():
    import check_look
    assert check_look.run() == []


@pytest.mark.skipif(os.environ.get("FLYOVER_LOOK_TEST") != "1", reason="FLYOVER_LOOK_TEST=1 のときだけ（Chrome と WebGPU がいる）")
def test_apple_page_same_look():
    # apple 専用のページ（gpu-apple.html）も、gpu.html の apple と同じに描く
    import check_look
    assert check_look.run(page="gpu-apple.html") == []
