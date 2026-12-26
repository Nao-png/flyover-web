# flyover-web

[日本語](README.md) | English

A tool for viewing Apple Maps Flyover (3D aerial imagery of cities) in a browser on Windows.
It runs on Python alone; no Mac or Apple apps are needed.

![Umeda, Osaka in 3D](docs/images/umeda.jpg)

| | |
|---|---|
| ![Japan seen from space](docs/images/globe.jpg) | ![Osaka Castle Park with cherry blossoms](docs/images/osaka-castle-sakura.jpg) |
| Zoom in from the whole Earth (with atmospheric haze) | `?season=sakura` turns the trees into cherry blossoms |
| ![Nakanoshima in evening light](docs/images/nakanoshima-evening.jpg) | |
| `?light=evening` for evening light | |

<sub>The aerial photos, satellite imagery and 3D in the screenshots are from Apple Maps (© Apple). They are shown as examples of what this tool displays.</sub>

> [!WARNING]
> This tool fetches Apple Maps data through interfaces that Apple does not offer to the public. This may violate Apple's terms of service. Use it at your own risk, and do not redistribute the data you fetch. This project is not affiliated with Apple.

## Features

- **Globe viewer**: Zoom in from the whole Earth, and cities with Flyover appear in 3D. The controls are the same as Google Earth
- **The new Flyover of iOS 27**: View the new data, where trees are drawn one by one. You can turn the trees into cherry blossoms or autumn leaves, and change the light to morning, evening, cloudy or night
- **Export**: Save the area around a given point as a set of files you can view in the browser, or as OBJ or glb (3D formats that Blender and similar tools can open)

## Getting started

You need Python 3 (tested with 3.13) and Chrome or Edge. Tested on Windows 11.

```bash
git clone https://github.com/Nao-png/flyover-web
cd flyover-web
pip install -r requirements.txt
python scripts/earth.py --r3d
```

Then open one of these in the browser:

| URL | Viewer |
|---|---|
| http://localhost:8000/gpu.html | **WebGPU version** (recommended). Lighter, and decodes the new Flyover's HEVC photos with the GPU's video hardware |
| http://localhost:8000/gpu-apple.html | The WebGPU version's apple-only page. Apple Maps' colors only, without clouds; it does not load the files for the atmosphere look, clouds, `?light=` (morning, evening, night view and so on) or `?season=` |
| http://localhost:8000/takaoka.html | A page just for Takaoka: the WebGPU version plus cars driving along the roads (OpenStreetMap) and the Man'yō line Aitram, the KiHa 40 on the Himi and Jōhana lines the Ainokaze Toyama Railway 521 series and the Hokuriku Shinkansen E7 series. The trains, the passenger and kei cars, the trucks and the buses (Kaetsunō Bus) are shapes made from reference photos (published dimensions for the trains, approximate ones for the cars, buses and trucks). With `?carve=1` they are cut out of vehicles standing in the photo 3D instead, such as in depots and car parks (the V key shows or hides them) |
| http://localhost:8000/ | CesiumJS version (WebGL), for browsers without WebGPU |

- With `--r3d`, the new Flyover is used wherever it exists, and the old one only where it does not. Without it, only the old Flyover is shown
- To use another port, run e.g. `python scripts/earth.py 8080 --r3d`
- Data is fetched from Apple as you view it. Places you have seen are saved in `cache/`, so they load faster the second time
- `cache/` is kept to 30 GB. When it grows past that, the files unused for longest are deleted when the server starts and every 30 minutes. Change the limit with e.g. `--cache-limit 50` (GB; `0` for no limit)

## Globe viewer

Type a place name or "latitude, longitude" in the box at the top left to fly there. The current view is kept in the URL (`#latitude,longitude,altitude,heading,tilt`), so you can bookmark it and open that view later.

### Controls

Press the `?` button at the bottom right or the `?` key to show the list at any time.

| Action | Mouse | Keyboard |
|---|---|---|
| Move | Drag | Arrows |
| Zoom | Wheel, right-drag | PageUp / PageDown, + / - |
| Rotate and tilt | Shift + drag, middle-button drag | Shift + arrows |
| Look around | Ctrl + drag | |
| North up, straight down, both | Click the compass | N, U, R |
| Switch the look (Apple Maps / with atmosphere) | Settings (WebGPU viewer; "A / G" button on the right in the current viewer) | G |
| Switch between 2D and 3D | "3D" button on the right | O |
| Screenshot | Camera button on the right | P (4K with Shift + P) |
| Settings (WebGPU viewer) | Gear button on the right | , |

Hold Alt while moving to move slowly.

The settings cover quality (light, standard or fine as a whole, or resolution, building detail and so on one by one), clouds, morning-to-night light, tree colors, blur, and cars and trains. Choices are kept in this browser and also added to the URL (values already in the URL win). If they turn out too heavy for the page to appear, open it with `?settings=reset` to return to the standard.

### URL options

| Add | Effect |
|---|---|
| `?season=sakura`, `?season=momiji` | Trees become cherry blossoms or autumn leaves (with `--r3d`) |
| `?light=morning`, `day`, `evening`, `cloudy`, `night`, `dusk` | Removes the shadows from the photos and lights them as morning, daytime, evening, cloudy, night or dusk (with `--r3d`). `day` casts the building shadows again from the daytime sun (WebGPU viewer only). With `night` and `dusk`, the WebGPU viewer lights the windows (`?windows=0.3` and so on sets how many, `?bloom=0` turns off the glow, `?time=2` and so on sets the time (0–24, default 21, 18 at dusk), `?traffic=0` stops the car lights, `?reflect=0` turns off reflections on water, `?reflectLight=0.3` and so on sets how strongly lights are reflected (default 0.6; without `?hdr=0` the lights are already brighter, so it acts at 0.35 times that), `?gi=0` turns off city-light bounce, `?volfog=0` turns off the 3D haze, `?sprites=0` turns off point-light glints (each takes a strength multiplier), `?cityCloud=0.2` and so on sets how strongly city lights light the clouds). With `dusk`, `?dusk=-6` and so on sets the sun's height (default -4°; the lower, the more lights are on) |
| `?sun=200,10` | Puts the sun at any azimuth and height (degrees). The light's color and strength come from the atmosphere (with `--r3d`) |
| `?clouds=0.4` | Cloud amount in the sky (0–1, default 0.3; WebGPU viewer; ported from the clouds of [takram's three-geospatial](https://github.com/takram-design-engineering/three-geospatial); clouds cast shadows on the ground, with haze and light shafts). `?clouds=0` removes the cloud system. The settings panel or the C key shows or hides them |
| `?cloudstyle=takram` | Returns the clouds to the earlier look (takram's default values; WebGPU viewer). The default is a look closer to cumulus, bright where the sun hits with shadows between the billows (values chosen with the ideas in the README of [Cloud Lab](https://github.com/lovisdotio/cloud-lab) as a guide; no code used) |
| `?look=apple`, `?look=google` | The look (same as the G key) |
| `?godrays=0` | Turns off the screen-space light shafts (WebGPU viewer; default 0.35, `?godrays=1` and so on for stronger; not used at night) |
| `?dof=1` | Depth of field (blurs what is out of focus; WebGPU viewer; `?dof=2` and so on for stronger, `?focus=300` sets the focus distance in metres, otherwise it focuses on the centre of the screen; the F key also turns it on and off, keeping the strength) |
| `?hazeTop=0.8` | Top of the haze layer in km (WebGPU viewer; by default 0.4–1.5 km from the sun's height; `?hazeTop=0` for the old shape) |
| `?shadows=0` | Turns off building shadows (WebGPU viewer; with `?light=morning`, `day`, `evening` or `?sun=`, buildings cast shadows from the current sun) |
| `?phase=0` | Uses the old scattering shape instead of haze that glows strongly around the sun (WebGPU viewer) |
| `?res=0.75` | Draws at this fraction of the screen resolution (0.25–1, default 1; WebGPU viewer; screenshots are not reduced) |
| `?clouddiv=4` | Draws the clouds at one nth of the width and height (default 3; 2 for finer, 4 for coarser; WebGPU viewer) |
| `?cars=0`, `?ncars=400` | Starts with cars and trains hidden; the maximum number of cars (default 1200; takaoka.html) |
| `?settings=reset` | Clears the choices kept by the settings panel (WebGPU viewer) |
| `?strat=0` | Removes the stratospheric aerosol (default 1; the purple sky on the sun's side after sunset goes away; `?strat=2` and so on to double it) |
| `?raw=1` | Shows the Flyover tiles as received from Apple, decoded in the browser instead of converted to glb on the server (WebGPU viewer; needs a browser that decodes HEVC on the GPU). The new Flyover with `--r3d`, otherwise the old one. `?c3m=1` always shows the old Flyover. With `?light=`, only the sun-exposure and glass maps are converted on the server and sent along |

## Export

```bash
python scripts/export.py 36.5722 136.6680 --out out/higashi-chaya   # around Higashi Chaya District, Kanazawa
python scripts/serve.py out                                          # http://localhost:8000/higashi-chaya/
```

Use `--r3d` for the new Flyover, and `--obj` or `--glb` to also export OBJ or glb. All options are listed in [docs/how-it-works.en.md](docs/how-it-works.en.md#export-options).

## How it works

1. Like the Apple Maps app, it reads a settings file (the resource manifest) to get the tile URLs and the values used for authentication
2. It requests tiles by position and height slab, and decodes the 3D models it receives (the old C3M format and the new R3D format)
3. It converts them into formats the browser can handle (glb with JPEG or HEVC) and shows them

How the data is fetched, how the viewers are built, the work done to speed up loading, and the file layout are described in [docs/how-it-works.en.md](docs/how-it-works.en.md).

## Tests

Tests for the parts that can be checked without Apple's data:

```bash
python -m pytest tests -q
```

Whether the WebGPU viewer's apple look in daylight without `?light=` (Apple Maps' own colors) still matches the recorded look is checked by rendering it in Chrome (needs Playwright; [steps](docs/how-it-works.en.md#checking-the-apple-look)).

```bash
python scripts/check_look.py
python scripts/check_look.py --page gpu-apple.html   # the apple-only page should look the same
```

C3M reading has been checked to **match the original Go version bit for bit** on 209 real tiles ([steps](docs/how-it-works.en.md#comparison-with-the-go-version)).

## Credits

- The analysis and implementation of [retroplasma/flyover-reverse-engineering](https://github.com/retroplasma/flyover-reverse-engineering) (Go, archived in 2021) were ported to Python and adapted to Apple's servers as of 2026
- The authentication steps follow the implementation in [sk-zk/streetlevel](https://github.com/sk-zk/streetlevel) (for Look Around)
- The CesiumJS version is drawn with [CesiumJS](https://cesium.com/platform/cesiumjs/), and place search uses [OpenStreetMap's Nominatim](https://nominatim.openstreetmap.org/)
- The WebGPU viewer's clouds are a WGSL port of the cloud shaders of [takram's three-geospatial](https://github.com/takram-design-engineering/three-geospatial) (MIT License, © 2024 Shota Matsuda) (`flyover/earth/gpu-clouds.js`; the noise includes Sébastien Hillaire's TileableVolumeNoise and GLM's Perlin noise, both MIT)
- The roads for the night view's street lights are [OpenStreetMap](https://www.openstreetmap.org/copyright) data (© OpenStreetMap contributors, ODbL), taken from [OpenFreeMap](https://openfreemap.org/) vector tiles (in the [OpenMapTiles](https://www.openmaptiles.org/) schema). The night view also shows this credit on screen
- Per-place brightness for the night view comes from NASA's [Black Marble](https://www.earthdata.nasa.gov/data/projects/black-marble) (2016, VIIRS) via [GIBS](https://www.earthdata.nasa.gov/engage/open-data-services-software/earthdata-developer-portal/gibs-api) map tiles (no registration needed; kept in `cache/blackmarble/`)

## Notes

- Fetched data (`cache/`, `out/`) is Apple's copyrighted material (the roads in `cache/osm/` are OpenStreetMap data under the ODbL). It is kept out of the repository (`.gitignore`). Do not publish or redistribute it
- Apple's servers can change without notice, which may break this tool
- The server only accepts connections from your own PC (127.0.0.1–127.0.0.17)

## License

The parts written for this project are under the [MIT License](LICENSE). The following parts are based on code from retroplasma/flyover-reverse-engineering, which has no license, and are not covered by the MIT License (this project has no right to grant one):

- `flyover/c3m.py`, `flyover/edgebreaker.py`, `flyover/huffman.py` (ports of the Go code), `flyover/earth/c3m.js` (a further port of them to JavaScript)
- `flyover/_fast.py` (a copy of the heavy parts of the two above)
- In `flyover/client.py`, reading the manifest (`_varint`, `_fields`, `Manifest`) and authentication (`TOKEN_P1`, `Client.auth`)

`definitions.glsl` and `functions.glsl` in `flyover/earth/atmosphere/` come from Eric Bruneton's [precomputed_atmospheric_scattering](https://github.com/ebruneton/precomputed_atmospheric_scattering) and are under its license (BSD 3-Clause, [flyover/earth/atmosphere/LICENSE](flyover/earth/atmosphere/LICENSE)). `flyover/earth/atmosphere.js` is a WebGL2 port of its `model.cc` and related code, `flyover/earth/gpu-atmo.js` is a WGSL port of the functions used on screen, and `flyover/earth/sunlight.js` uses the same way of reading the tables, so they also keep that license's notice.

Fetched data and the Apple Maps imagery in the screenshots are Apple's copyrighted material and are not covered by this license.
