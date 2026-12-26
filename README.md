# flyover-web

日本語 | [English](README.en.md)

Apple マップの Flyover（街の 3D 航空写真）を、Windows のブラウザで見るためのツールです。
Python だけで動き、Mac も Apple のアプリも要りません。

![大阪・梅田の 3D](docs/images/umeda.jpg)

| | |
|---|---|
| ![宇宙から見た日本](docs/images/globe.jpg) | ![桜にした大阪城公園](docs/images/osaka-castle-sakura.jpg) |
| 地球全体から寄っていける（大気のかすみあり） | `?season=sakura` で木を桜に |
| ![夕方の光の中之島](docs/images/nakanoshima-evening.jpg) | |
| `?light=evening` で夕方の光に | |

<sub>画面写真の航空写真・衛星画像・3D は Apple マップのもの（© Apple）です。このツールで表示した例として載せています。</sub>

> [!WARNING]
> このツールは、Apple が一般には公開していない仕組みを使って Apple マップのデータを取得します。Apple の利用規約に反する可能性があります。使うのは自己責任で、取得したデータを再配布しないでください。このプロジェクトは Apple とは関係ありません。

## できること

- **地球儀ビューア**: 地球全体から寄っていくと、Flyover のある街が 3D で表示されます。操作は Google Earth と同じです
- **iOS 27 の新しい Flyover**: 新しいデータ（木が 1 本ずつ描かれる）で見られます。木を桜や紅葉にしたり、朝・夕方・曇り・夜の光にしたりもできます
- **書き出し**: 指定した地点のまわりを、ブラウザで見られる一式や OBJ・glb（Blender などで開ける 3D の形式）に書き出します

## はじめかた

Python 3（3.13 で確認）と、Chrome か Edge が要ります。Windows 11 で動作を確認しています。

```bash
git clone https://github.com/Nao-png/flyover-web
cd flyover-web
pip install -r requirements.txt
python scripts/earth.py --r3d
```

ブラウザで開きます。

| URL | ビューア |
|---|---|
| http://localhost:8000/gpu.html | **WebGPU 版**（おすすめ）。軽く、新しい Flyover の HEVC の写真を GPU の専用回路で展開します |
| http://localhost:8000/gpu-apple.html | WebGPU 版の apple 専用のページ。Apple マップの色合いだけで雲も出さず、大気ありの色合い・雲・`?light=`（朝・夕方・夜景など）・`?season=` のためのファイルを読み込みません |
| http://localhost:8000/takaoka.html | 高岡専用のページ。WebGPU 版に、道路と線路（OpenStreetMap）に沿って走る車と、万葉線のアイトラム・氷見線と城端線のキハ 40・あいの風とやま鉄道の 521 系・北陸新幹線の E7 系を足したもの。電車と、乗用車・軽自動車・トラック・バス（加越能バス）は、参考写真をもとに作った形です（電車は公開されている寸法、車・バス・トラックはおおよその寸法）。`?carve=1` を付けると、写真の 3D に止まっている車両（車両基地や駐車場の車）を切り出して使います（V キーで出す・消す） |
| http://localhost:8000/ | CesiumJS 版（WebGL）。WebGPU が使えないブラウザ向け |

- `--r3d` を付けると、新しい Flyover のある所はそれを使い、ない所だけ今までのもので表示します。付けなければ今までの Flyover だけです
- ポートを変えるときは `python scripts/earth.py 8080 --r3d` のように指定します
- データは見るたびに Apple から取得します。一度見た場所は `cache/` に保存されるので、2 回目からは速くなります
- `cache/` は 30 GB までです。超えると、サーバーの起動時と 30 分ごとに、長く使っていないものから消します。上限は `--cache-limit 50`（GB）のように変えられます（`0` で上限なし）

## 地球儀ビューア

左上の欄に地名か「緯度, 経度」を入れると、その場所へ飛びます。今の視点は URL（`#緯度,経度,高度,方位,傾き`）に入るので、ブックマークすればその視点から開けます。

### 操作

右下の `?` ボタンか `?` キーで、いつでも一覧を出せます。

| 操作 | マウス | キーボード |
|---|---|---|
| 移動 | ドラッグ | 矢印 |
| 拡大・縮小 | ホイール、右ドラッグ | PageUp / PageDown、+ / - |
| 回転・傾き | Shift + ドラッグ、中ボタンでドラッグ | Shift + 矢印 |
| 見回す | Ctrl + ドラッグ | |
| 北を上に・真上から・両方 | 方位磁針をクリック | N・U・R |
| 色合いの切り替え（Apple マップ / 大気あり） | 設定（WebGPU 版。今のビューアは右の「A / G」ボタン） | G |
| 2D と 3D の切り替え | 右の「3D」ボタン | O |
| スクリーンショット | 右のカメラのボタン | P（4K は Shift + P） |
| 設定（WebGPU 版） | 右の歯車のボタン | , |

Alt キーを押しながら動かすと、ゆっくり動きます。

設定では、品質（まとめて「軽い・標準・きれい」、または解像度・建物の細かさなどを 1 つずつ）、雲、朝や夜の光、木の色、ぼかし、車と電車を選べます。選んだものはこのブラウザに残り、URL にも付きます（URL に書いてある値を優先）。重すぎて画面が出なくなったら、`?settings=reset` を付けて開くと標準に戻ります。

### URL に付けるもの

| 付けるもの | 変わること |
|---|---|
| `?season=sakura`、`?season=momiji` | 木が桜・紅葉になる（`--r3d` のとき） |
| `?light=morning`、`day`、`evening`、`cloudy`、`night`、`dusk` | 写真の影を取り除き、朝・昼・夕方・曇り・夜・夕暮れの光にする（`--r3d` のとき）。`day` は、昼の太陽で建物の影を落とし直す（WebGPU 版だけ）。`night` と `dusk` は WebGPU 版で窓に明かりがつく（`?windows=0.3` などで明かりの数、`?bloom=0` で光のにじみなし、`?time=2` などで時刻（0〜24 時、既定 21 時、夕暮れは 18 時）、`?traffic=0` で車の光を止める、`?reflect=0` で水面の映り込みなし、`?reflectLight=0.3` などで映った明かりの強さ（既定 0.6。`?hdr=0` でない夜景は明かりがもともと明るいので、その 0.35 倍で効く）、`?gi=0` で街明かりの間接光なし、`?volfog=0` で 3D の霧なし、`?sprites=0` で点の光のきらめきなし（それぞれ数値で強さ）、`?cityCloud=0.2` などで雲を照らす街明かりの強さ）。`dusk` は `?dusk=-6` などで太陽の高さ（既定 -4°。沈むほど明かりがつく） |
| `?sun=200,10` | 太陽を好きな方位・高さ（[°]）にする。光の色と強さは大気から求める（`--r3d` のとき） |
| `?clouds=0.4` | 空の雲の量（0〜1、既定 0.3。WebGPU 版。[takram の three-geospatial](https://github.com/takram-design-engineering/three-geospatial) の雲を移したもの。地面に雲の影が落ち、霧と光芒もかかる）。`?clouds=0` で雲の仕組みごとなし。設定の画面か C キーで出す・消すを切り替えられる |
| `?cloudstyle=takram` | 雲を前の見た目（takram の既定の値）に戻す（WebGPU 版）。既定は、日の当たる所が明るく、もこもこの間に影が入る積雲に寄せた見た目（[Cloud Lab](https://github.com/lovisdotio/cloud-lab) の README の考え方を手がかりに選んだ値。コードは使っていない） |
| `?look=apple`、`?look=google` | 色合い（G キーと同じ） |
| `?godrays=0` | 画面の上の光芒をなくす（WebGPU 版。既定 0.35、`?godrays=1` などで強く。夜は使わない） |
| `?dof=1` | 被写界深度（ピントの合っていない所をぼかす。WebGPU 版。`?dof=2` などで強く、`?focus=300` でピントの距離 [m]。なければ画面の真ん中に合わせる。F キーでも、強さはそのままで入れる・切る） |
| `?hazeTop=0.8` | もやの層の上端 [km]（WebGPU 版。既定は太陽の高さで 0.4〜1.5 km。`?hazeTop=0` で前の形） |
| `?shadows=0` | 建物の影を落とさない（WebGPU 版。`?light=morning`・`day`・`evening`・`?sun=` のとき、今の太陽で建物の影を落とす） |
| `?phase=0` | 太陽のまわりで強く光るもやをやめて、前の散乱の形にする（WebGPU 版） |
| `?res=0.75` | 画面の解像度の何倍で描くか（0.25〜1、既定 1。WebGPU 版。スクリーンショットは縮めない） |
| `?clouddiv=4` | 雲を縦横何分の 1 で描くか（既定 3。2 で細かく、4 で粗く。WebGPU 版） |
| `?cars=0`、`?ncars=400` | 車と電車を消した状態で始める、車の数の上限（既定 1200。takaoka.html） |
| `?settings=reset` | 設定の画面で選んで覚えたものを消す（WebGPU 版） |
| `?strat=0` | 成層圏のちりをなくす（既定 1。日が沈んだあとの太陽の側の空の紫が出なくなる。`?strat=2` などで倍に） |
| `?raw=1` | Flyover のタイルを、サーバーで glb にせず、Apple から受け取ったままブラウザで読み解いて見る（WebGPU 版。HEVC を GPU で展開できるブラウザのみ）。`--r3d` なら新しい Flyover、そうでなければ古い Flyover。`?c3m=1` はいつも古い Flyover。`?light=` のときは、日の当たり方とガラスの地図だけをサーバーで変換して付ける |

## 書き出し

```bash
python scripts/export.py 36.5722 136.6680 --out out/higashi-chaya   # 金沢・ひがし茶屋街のまわり
python scripts/serve.py out                                          # http://localhost:8000/higashi-chaya/
```

`--r3d` で新しい Flyover を使い、`--obj` や `--glb` で OBJ・glb にも書き出せます。引数の一覧は [docs/how-it-works.md](docs/how-it-works.md#書き出しの引数) にあります。

## 仕組み

1. Apple マップのアプリと同じように、設定ファイル（リソースマニフェスト）からタイルの URL と認証に使う値を得ます
2. タイルを位置と高さの区分で要求し、届いた 3D モデル（今までの C3M 形式と、新しい R3D 形式）を展開します
3. ブラウザで扱える形（glb と JPEG・HEVC）に変換して表示します

データの取り方、ビューアの作り、読み込みを速くする工夫、ファイル構成は [docs/how-it-works.md](docs/how-it-works.md) にまとめています。

## テスト

Apple のデータなしで確かめられる部分のテストです。

```bash
python -m pytest tests -q
```

WebGPU 版のビューアの `?light=` のない昼の apple（Apple マップの色合いそのもの）が、記録した見た目から変わっていないかは、Chrome で描いて確かめます（Playwright がいります。[手順](docs/how-it-works.md#apple-の色合いの確認)）。

```bash
python scripts/check_look.py
python scripts/check_look.py --page gpu-apple.html   # apple 専用のページも同じ見た目か
```

C3M の読み取りは、元の Go 版と**ビット単位で一致**することを、本物のタイル 209 枚で確かめています（[手順](docs/how-it-works.md#go-版との照合)）。

## 元になったもの

- [retroplasma/flyover-reverse-engineering](https://github.com/retroplasma/flyover-reverse-engineering)（Go、2021 年にアーカイブ）の解析と実装を Python に移し、2026 年の Apple のサーバーに合わせて直しました
- 認証の手順は [sk-zk/streetlevel](https://github.com/sk-zk/streetlevel)（Look Around 用）の実装を参考にしました
- CesiumJS 版の表示には [CesiumJS](https://cesium.com/platform/cesiumjs/) を、地名の検索には [OpenStreetMap の Nominatim](https://nominatim.openstreetmap.org/) を使っています
- WebGPU 版の雲は、[takram の three-geospatial](https://github.com/takram-design-engineering/three-geospatial)（MIT ライセンス、© 2024 Shota Matsuda）の雲のシェーダーを WGSL に移したものです（`flyover/earth/gpu-clouds.js`。ノイズは Sébastien Hillaire の TileableVolumeNoise と GLM の Perlin ノイズ（どちらも MIT）を含みます）
- 夜景の街灯の道路は [OpenStreetMap](https://www.openstreetmap.org/copyright) のデータ（© OpenStreetMap contributors、ODbL）を、[OpenFreeMap](https://openfreemap.org/) のベクタータイル（[OpenMapTiles](https://www.openmaptiles.org/) の形）から取っています。夜景のときは画面にも表記します
- 夜景の場所ごとの明るさは、NASA の [Black Marble](https://www.earthdata.nasa.gov/data/projects/black-marble)（2016 年、VIIRS）を [GIBS](https://www.earthdata.nasa.gov/engage/open-data-services-software/earthdata-developer-portal/gibs-api) の地図タイルから取っています（登録は要りません。`cache/blackmarble/` に置きます）

## 注意

- 取得したデータ（`cache/`、`out/`）は Apple の著作物です（`cache/osm/` の道路は OpenStreetMap のデータで、ODbL に従います）。リポジトリには入らないようにしてあります（`.gitignore`）。公開や再配布はしないでください
- Apple のサーバーの仕様は予告なく変わります。変わると動かなくなることがあります
- サーバーは自分の PC の中（127.0.0.1〜127.0.0.17）からの接続だけを受け付けます

## ライセンス

自分で書いた部分は [MIT ライセンス](LICENSE) です。ただし、ライセンスの表記がない retroplasma/flyover-reverse-engineering のコードを元にした次の部分は、MIT の対象外です（こちらに配布を許す権利がないため）。

- `flyover/c3m.py`、`flyover/edgebreaker.py`、`flyover/huffman.py`（Go のコードの移植）、`flyover/earth/c3m.js`（それをさらに JavaScript に移したもの）
- `flyover/_fast.py`（上の 2 つの重い部分を書き写したもの）
- `flyover/client.py` のうち、マニフェストの読み取り（`_varint`、`_fields`、`Manifest`）と認証（`TOKEN_P1`、`Client.auth`）

`flyover/earth/atmosphere/` の `definitions.glsl`・`functions.glsl` は Eric Bruneton の [precomputed_atmospheric_scattering](https://github.com/ebruneton/precomputed_atmospheric_scattering) のもので、そのライセンス（BSD 3-Clause、[flyover/earth/atmosphere/LICENSE](flyover/earth/atmosphere/LICENSE)）に従います。`flyover/earth/atmosphere.js` はその `model.cc` などを WebGL2 に、`flyover/earth/gpu-atmo.js` は画面で使う関数を WGSL に移したもの、`flyover/earth/sunlight.js` は同じ表の引き方を使うものなので、同じライセンスの表記も守ります。

取得したデータと画面写真の Apple マップの画像は Apple の著作物で、このライセンスの対象ではありません。
