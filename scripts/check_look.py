"""WebGPU 版のビューア（gpu.html）を決まった場所と色合いで描き、画面を 8 x 6 の区画に分けた平均の色が、記録した値と
同じかを確かめる。?light= のない昼の apple（Apple マップの色合いそのもの）が、あとの変更で知らないうちに変わらないように
するためのもの（tests/data/look_reference.json に記録した値と比べる）。

    python scripts/check_look.py              # 記録と比べる（違えば終了コード 1）
    python scripts/check_look.py --save       # 今の見た目を記録し直す（見た目をわざと変えたとき）
    python scripts/check_look.py --cases all  # google と ?light= の場所も（記録があれば）比べる
    python scripts/check_look.py --page gpu-apple.html  # apple 専用のページも、同じ記録と同じに描けるか

earth.py のサーバーをここで立て（--r3d、保存先は cache/）、Playwright で Chrome（ヘッドレス、WebGPU あり）を動かす。
Apple から取ったタイルを使うので、cache/ にない所はその場で取りに行く。Playwright は requirements.txt に入れていない
（pip install playwright。Chrome はインストール済みのものを使う）。pytest では FLYOVER_LOOK_TEST=1 のときだけ動く
（tests/test_look.py）。
"""
import argparse
import asyncio
import json
import os
import socket
import subprocess
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
REF = os.path.join(ROOT, "tests", "data", "look_reference.json")
TOL = 2   # 区画の平均の色（0〜255）の違いをここまでは同じとみなす（GPU やドライバーの丸めの違い）

# 名前、URL の ? のあと、# のあと（カメラ）、雲を出すか。apple の場所は既定で、google と ?light=（朝・昼・夕方・夜景・夕暮れ）は
# --cases all のときだけ。毎回同じ画面になるよう、動く車の光（?traffic=0）と波（?waveAnim=0）は止める
CASES = [
    ("apple_bay_clouds", "look=apple", "35.6300,139.7600,500m,330h,80t", True, "apple"),
    ("apple_bay", "look=apple", "35.6300,139.7600,500m,330h,80t", False, "apple"),
    ("apple_bridge", "look=apple", "35.6400,139.7650,250m,160h,84t", True, "apple"),
    ("apple_shinjuku", "look=apple", "35.6890,139.7040,250m,265h,80t", False, "apple"),
    ("google_bay", "look=google", "35.6300,139.7600,500m,330h,80t", True, "all"),
    ("google_bridge", "look=google", "35.6400,139.7650,250m,160h,84t", True, "all"),
    ("google_3km", "look=google", "35.6000,139.7000,3000m,250h,82t", True, "all"),
    ("evening_bridge", "look=google&light=evening&waveAnim=0", "35.6400,139.7650,250m,160h,84t", True, "all"),
    ("morning_shinjuku", "look=google&light=morning&waveAnim=0", "35.6890,139.7040,250m,265h,80t", True, "all"),
    ("morning_bay_apple", "look=apple&light=morning", "35.6300,139.7600,500m,330h,80t", False, "all"),
    ("day_shinjuku", "look=apple&light=day&waveAnim=0", "35.6890,139.7040,250m,265h,80t", False, "all"),
    ("night_bay", "light=night&traffic=0", "35.6300,139.7600,500m,330h,80t", True, "all"),
    ("night_shinjuku", "light=night&traffic=0", "35.6890,139.7040,250m,265h,80t", False, "all"),
    ("night_shibuya_near", "light=night&traffic=0", "35.6595,139.7005,100m,320h,60t", False, "all"),
    ("night_bay_8bit", "light=night&traffic=0&hdr=0", "35.6300,139.7600,500m,330h,80t", False, "all"),
    ("dusk_bay", "light=dusk&traffic=0", "35.6300,139.7600,500m,330h,80t", True, "all"),
]

# 読み終わるまで（タイルと、大気を使うときは大気の表も）待ってから描き、区画ごとの平均の色を返す（ページの中で動かす）。
# GE は gpu-render.js の一番上の const なので window にはない（typeof で見る）
MEASURE_JS = """async () => {
  const wait = ms => new Promise(r => setTimeout(r, ms));
  for (let i = 0; i < 300 && !(typeof GE !== 'undefined' && typeof GE.stats === 'function'); i++) await wait(100);
  let calm = 0;
  for (let i = 0; i < 1200; i++) {
    const s = GE.stats();
    if (s.flyActive === 0 && s.uploads === 0 && s.flyModels > 0 && s.active === 0 && (s.atmo || !GE.atmosphere)) { if (++calm >= 10) break; } else calm = 0;
    await wait(100);
  }
  await wait(1500);
  const c = await GE.shot(800, 600);
  const d = c.getContext('2d').getImageData(0, 0, 800, 600).data;
  const out = [];
  for (let by = 0; by < 6; by++) for (let bx = 0; bx < 8; bx++) {
    let r = 0, g = 0, b = 0, n = 0;
    for (let y = by * 100; y < by * 100 + 100; y += 2) for (let x = bx * 100; x < bx * 100 + 100; x += 2) {
      const i = (y * 800 + x) * 4; r += d[i]; g += d[i + 1]; b += d[i + 2]; n++;
    }
    out.push([Math.round(r / n), Math.round(g / n), Math.round(b / n)]);
  }
  return { calm, blocks: out };
}"""


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def start_server(root, cache):
    port = free_port()
    proc = subprocess.Popen([sys.executable, os.path.join(root, "scripts", "earth.py"), str(port), "--r3d", "--cache", cache, "--cache-limit", "0"],
                            cwd=root, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    for _ in range(300):
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=0.2):
                return proc, port
        except OSError:
            if proc.poll() is not None:
                raise RuntimeError("earth.py が止まった")
            time.sleep(0.1)
    proc.kill()
    raise RuntimeError("earth.py が立ち上がらない")


async def measure(port, cases, page_name="gpu.html"):
    from playwright.async_api import async_playwright
    out = {}
    async with async_playwright() as p:
        browser = await p.chromium.launch(channel="chrome", headless=True, args=["--enable-unsafe-webgpu"])
        try:
            for name, query, view, clouds, _ in cases:
                # 雲を出すかはブラウザーに覚えるもの（localStorage）なので、ページごとに初めに入れておく
                ctx = await browser.new_context(viewport={"width": 800, "height": 600})
                await ctx.add_init_script(f"localStorage.setItem('clouds', '{1 if clouds else 0}');")
                page = await ctx.new_page()
                await page.goto(f"http://localhost:{port}/{page_name}?{query}#{view}")
                r = await page.evaluate(MEASURE_JS)
                await ctx.close()
                if r["calm"] < 10:
                    print(f"  {name}: 読み終わらないまま描いた")
                out[name] = r["blocks"]
                print(f"  {name}: 描いた")
        finally:
            await browser.close()
    return out


def compare(ref, got):
    bad = []
    for name, blocks in got.items():
        if name not in ref:
            print(f"  {name}: 記録がない（--save で記録する）")
            continue
        diff = max(abs(a - b) for ra, rb in zip(ref[name], blocks) for a, b in zip(ra, rb))
        print(f"  {name}: いちばん大きい違い {diff}" + ("" if diff <= TOL else "  ← 違う"))
        if diff > TOL:
            bad.append(name)
    return bad


def run(save=False, which="apple", root=ROOT, cache=None, page="gpu.html"):
    # apple 専用のページ（gpu-apple.html）は雲を出さないので、apple の雲なしの場所だけ。記録は gpu.html で取ったものと比べる
    if page == "gpu.html":
        cases = [c for c in CASES if which == "all" or c[4] == "apple"]
    else:
        cases = [c for c in CASES if c[4] == "apple" and not c[3]]
    if save and page != "gpu.html":
        raise SystemExit("記録は gpu.html で取る")
    proc, port = start_server(root, cache or os.path.join(ROOT, "cache"))
    try:
        got = asyncio.run(measure(port, cases, page))
    finally:
        proc.kill()
    ref = json.load(open(REF, encoding="utf-8")) if os.path.exists(REF) else {}
    if save:
        ref.update(got)
        os.makedirs(os.path.dirname(REF), exist_ok=True)
        with open(REF, "w", encoding="utf-8", newline="\n") as f:
            json.dump(ref, f, separators=(",", ":"), indent=None)
            f.write("\n")
        print(f"記録した: {REF}")
        return []
    return compare(ref, got)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--save", action="store_true", help="今の見た目を記録し直す")
    ap.add_argument("--cases", choices=["apple", "all"], default="apple", help="比べる場所（既定は apple だけ）")
    ap.add_argument("--root", default=ROOT, help="描くビューアのフォルダ（別の版と比べるとき）")
    ap.add_argument("--page", default="gpu.html", help="描くページ（gpu.html か、apple 専用の gpu-apple.html）")
    a = ap.parse_args()
    bad = run(a.save, a.cases, a.root, page=a.page)
    if bad:
        print("記録と違う: " + ", ".join(bad))
        sys.exit(1)


if __name__ == "__main__":
    main()
