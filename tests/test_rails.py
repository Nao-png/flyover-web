"""線路の高さ（flyover/rails.py）の試験。作り物の線路だけを使う（Apple のデータは要らない）。"""
import numpy as np

from flyover import rails


def test_fit_ignores_trains_and_roofs():
    dist = np.arange(0, 1200, 2.0)
    true = 40 + np.where(dist < 600, 0, (dist - 600) * 0.02)          # 平らなあと 2% の上り坂
    rng = np.random.default_rng(1)
    cands = [[h + e] for h, e in zip(true, rng.normal(0, 0.03, len(dist)))]
    for k in range(100, 150):                                         # 止まった電車（100 m）の屋根しか見えない
        cands[k] = [true[k] + 3.8]
    for k in range(200, 260):                                         # 駅の屋根と、その下の乱れた面
        cands[k] = sorted([true[k] + 1.2 + rng.random(), true[k] + 9])
    for k in range(400, 420):                                         # 穴
        cands[k] = []
    for k in range(450, 470):                                         # 橋: 下の川しか写っていない
        cands[k] = [true[k] - 6]
    z = rails.fit(dist, cands)
    assert np.abs(z - true).max() < 0.25
    assert np.abs(z - true)[:90].max() < 0.05


def test_fit_stays_on_viaduct_through_station():
    dist = np.arange(0, 1400, 2.0)                                     # 高架（59 m）の下に道路（48 m）も写っている
    cands = [[48.0, 59.0] if k % 3 else [59.0] for k in range(len(dist))]
    for k in range(300, 455):                                         # 駅の大きな屋根（310 m）
        cands[k] = [68.7]
    assert np.abs(rails.fit(dist, cands) - 59).max() < 0.1


def test_fit_pins_and_empty():
    dist = np.arange(0, 60, 2.0)
    assert rails.fit(dist, [[] for _ in dist]) is None
    z = rails.fit(dist, [[51.0, 62.0] for _ in dist], [(0.0, 50.0)])   # 屋根の下だけの短い線は、分かれ目の高さに合わせる
    assert abs(z[0] - 50) < 0.1 and np.abs(np.diff(z)).max() < 0.1


def test_chains_joins_straight_lines():
    lines = [("rail", [(100, 0), (200, 0)]), ("rail", [(0, 0), (100, 0)]), ("rail", [(100, 0), (150, 40)]),
             ("tram", [(200, 0), (300, 0)]), ("rail", [(300, 0.5), (201, 0.5)])]
    got = [sorted(i for i, _ in ch) for ch in rails.chains(lines)]
    assert sorted(got) == [[0, 1, 4], [2], [3]]
    ch = next(c for c in rails.chains(lines) if len(c) == 3)
    assert [i for i, _ in ch] in ([1, 0, 4], [4, 0, 1])
    flips = dict(ch)
    assert flips[0] == flips[1] != flips[4]


def test_down_finds_every_surface():
    sq = lambda z: [[[0, 0, z], [4, 0, z], [0, 4, z + 4]], [[4, 0, z], [4, 4, z + 4], [0, 4, z + 4]]]
    T = np.array(sq(10.0) + sq(20.0) + [[[1, 1, 0], [1, 1, 50], [1, 1, 60]]], float)
    assert rails._down(T, np.array([[1.0, 1.0], [50.0, 1.0]])) == [[11.0, 21.0], []]


def test_drift_finds_shifted_map_line():
    offs = np.arange(-15, 15.1, 0.5)
    dist = np.arange(0, 2000, 20.0)
    true = np.where((dist > 800) & (dist < 1200), 4.5, 0.3)           # 床の真ん中は線路から左へ 2.5 m。途中で地図が 4.5 m ずれる
    across = [[[59.0 if abs(o - 2.5 - t) < 5.5 else 45.0] for o in offs] for t in true]
    decks = [rails.deck(59.0, a, offs) for a in across]
    assert abs(decks[0][0] - 2.8) < 0.3 and abs(decks[0][1] - 11) < 1.1
    d = rails.drift(dist, decks)
    assert np.abs(d[42:58] - 4.2).max() < 0.4 and not d[:38].any() and not d[63:].any()
    assert rails.deck(59.0, [[59.0]] * len(offs), offs) is None       # 地面
    assert rails.drift(dist, [None] * len(dist)) is None
    assert rails.drift(dist, [(2.5, 11.0)] * len(dist)) is None       # ずれていない
