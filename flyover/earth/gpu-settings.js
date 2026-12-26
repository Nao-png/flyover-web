// WebGPU 版のビューア（gpu.html）の見た目の設定: URL の値（?light=・?atmo=・?hdr=・?bloom= など）と色合い（look）から、
// 光、夜景、水面、建物の影、浮動小数点の画面、光のにじみ、光芒、もやの値を決める。gpuLookSettings の o: params（URL の
// 値）、cfg（サーバーの設定。/api/config）、num（URL の数を読む関数）、look（開いたときの色合い。apple か google）、
// appleOnly（apple 専用のページ。?light= と ?bloom= を使わない）
'use strict';
function gpuLookSettings(o) {
  const { params, cfg, num, look, appleOnly } = o;
  const { clamp } = GM;
  // ?atmo=0 で大気を使わない
  const ATMOSPHERE = params.get('atmo') !== '0';
  const bal = (params.get('balance') || '').split(',').map(Number);
  const AERIAL_EXPLICIT = params.get('aerial') !== null || params.get('aerialNear') !== null || params.get('aerialKm') !== null;
  const ATMO = {
    exposure: Number(params.get('exposure')) || 6, haze: Number(params.get('haze')) || 3,
    aces: params.get('tone') !== 'exp',
    balance: bal.length === 3 && bal.every(Number.isFinite) ? bal : [1, 1, 1.04],
    aerial: num('aerial', 0.4), aerialNear: num('aerialNear', 2.5), aerialKm: Math.max(num('aerialKm', 100), 0.01), grey: num('grey', 0),
  };
  // 空とかすみのちりの散乱の形（gpu-atmo.js の hazePhase）: 前に強く鋭い山（g 0.92）と広い山（0.6）と、少しの後ろ向き（-0.25）の
  // Cornette-Shanks の和。太陽のまわりのもやが明るく光り、横から見たもやは少し明るくなる。元は g 0.8 の 1 つ（?phase=0）
  // （Ray（kuwacom）の霞の調べで知った、散乱の形を重ねる考え方。重みと g はこのビューアで選んだ）
  const HAZE_LOBES = params.get('phase') === '0' ? null : [[0.5, 0.92], [0.4, 0.6], [0.1, -0.25]];
  // ?light=: 撮ったときの日なたと日かげを取り除いて、別の光で描き直す（今のビューアと同じ値と式）
  const LIGHTS = {
    morning: { sun: [100, 18], sunColor: [1.25, 1.05, 0.8], sky: [0.42, 0.5, 0.66] },
    // 昼: 写真に写っている影を取り除いて、昼の太陽で影を落とし直す（写真は太陽の高い昼に撮ったものが多く、そのままでは影が短い）。
    // 太陽は南南西の 45°。写真も昼に撮ったものなので、日かげの面が写真と近く、影を取り除いた跡が目立たない。水平な日なたの
    // 明るさが写真と同じ（sky + sunColor × sin 45° = 1）で、日かげは写真（0.10・0.15・0.17。sunlight.js の SHADE）の 2 倍の
    // 明るさにする（写真と同じでは、日かげの壁の並ぶ通りが暗く沈んだ）。fixed: 大気の表ができても、この値のまま使う
    day: { sun: [200, 45], sunColor: [1.131, 0.99, 0.933], sky: [0.2, 0.3, 0.34], fixed: true },
    evening: { sun: [255, 9], sunColor: [1.5, 0.78, 0.4], sky: [0.34, 0.3, 0.45] },
    cloudy: { sun: null, sky: [0.92, 0.95, 1.0] },
    night: { sun: null, sky: [0.007, 0.010, 0.022] },
    // 夕暮れ（ブルーアワー）: 太陽が沈んだ直後（?dusk= で太陽の高さ [°]、既定 -4）。夜景の描き方で、空と建物を照らす空の光を
    // 残し、太陽が沈むほど窓・街灯・車の明かりが少しずつつく（DUSK_K）
    dusk: { sun: null, sky: null, dusk: true },
    check: { check: true, sun: null, sky: [1, 1, 1] },
  };
  // ?sun=方位,高さ（[°]）で、好きな太陽の光にする（光の色と強さは大気から。大気のない間は朝の値）
  const sunParam = (params.get('sun') || '').split(',').map(Number);
  if (sunParam.length === 2 && sunParam.every(Number.isFinite)) LIGHTS.sun = { ...LIGHTS.morning, sun: sunParam };
  const light = cfg.r3d && !appleOnly ? LIGHTS[LIGHTS.sun ? 'sun' : params.get('light')] : undefined;
  // 夜の描き方を使う光（夜景と夕暮れ）
  const NIGHTLIKE = light === LIGHTS.night || light === LIGHTS.dusk;
  // 夕暮れの太陽の高さ [°] と、明かりのつき具合（+2° で 0、-6° で 1。夜景はいつも 1）
  const DUSK_EL = light === LIGHTS.dusk ? clamp(num('dusk', -4), -11, 5) : null;
  const DUSK_K = DUSK_EL === null ? 1 : clamp((2 - DUSK_EL) / 8, 0, 1);
  // 夕暮れの空の光（建物を照らす）: 夕方の空の光から夜の空の光へ、明かりのつき具合で移す
  if (light === LIGHTS.dusk) LIGHTS.dusk.sky = [0.2, 0.22, 0.36].map((v, i) => v + (LIGHTS.night.sky[i] - v) * DUSK_K);
  // 今使っている光（太陽の光と空の光）。太陽のある光は、大気の表ができたら大気から求めた値にする（sunlight.js）
  const lightNow = light ? { sunColor: light.sunColor || [0, 0, 0], sky: light.sky } : null;
  // ?light=night では窓に明かりをともす。サーバーに night=1 で頼むと、日の当たり方の画像の緑にガラスの地図（項目 8。
  // ガラス張りの壁や窓が黒い）が入る（flyover/glb.py）。?windows=0 で明かりなし、?windows=0.5 などで明かりの数の割合（既定 0.7）
  const NIGHT = NIGHTLIKE && params.get('windows') !== '0';
  // ?light= の朝・昼・夕方・曇り・?sun= の水面を、空を映す面として描き直す（waterLin）。水面は OpenStreetMap の水面の画像
  // （/api/areas/、夜景と同じもの）で見分ける。夜は夜景の水面の描き方があるので使わない。?water=0 で使わない
  const WATER = (!light || (!light.check && !NIGHTLIKE)) && params.get('water') !== '0';
  // 太陽のある光（?light=morning・day・evening・?sun=）では、建物の影を今の太陽で落とす（影の地図。sunShadow）。写真の影は
  // 取り除いてあるので、影の地図がないと建物の影がなくなる。?shadows=0 で使わない
  const SHADOWS = !!(light && light.sun && !light.check) && params.get('shadows') !== '0';
  const SHADOW_N = SHADOWS ? 4096 : 1;
  const WINDOWS_ON =Math.min(Math.max(num('windows', 0.22), 0), 1);
  // 夜景の時刻（?time=21 など。0〜24 時、既定 21 時）。時刻ごとの明かりの量（0〜1）の表を、1 時間ごとの値から線形に補う。
  // office: オフィスの窓（白い LED）、home: 住まいとホテルの窓（暖かい白）、shop: 店先とネオン、traffic: 車、stadium: 競技場
  const HOUR = ((num('time', light === LIGHTS.dusk ? 18 : 21) % 24) + 24) % 24;   // 夕暮れは既定 18 時
  const byHour = vals => { const h0 = Math.floor(HOUR), f = HOUR - h0; return vals[h0] * (1 - f) + vals[(h0 + 1) % 24] * f; };
  const NIGHT_T = {
    office: byHour([.35, .28, .24, .22, .22, .25, .35, .55, .8, .9, .9, .9, .9, .9, .9, .95, 1, 1, 1, 1, .95, .85, .65, .5]),
    home: byHour([.5, .35, .25, .2, .2, .3, .5, .6, .5, .4, .4, .4, .4, .4, .4, .45, .5, .7, .9, 1, 1, 1, .9, .7]),
    shop: byHour([.4, .3, .25, .22, .22, .25, .4, .5, .6, .8, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, .85, .6]),
    traffic: byHour([.45, .3, .25, .22, .25, .4, .7, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, .9, .8, .6]),
    stadium: byHour([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, .5, 1, 1, 1, 1, .3, 0]),
  };
  // 動く車の光（夜景のとき。?traffic=0 で止める）。動かすために、止まっていても 0.1 秒ごとに描き直す
  const TRAFFIC = params.get('traffic') !== '0';
  // ?light= のない昼の apple（Apple マップの色合いそのもの）。前と同じ描き方のまま変えない（浮動小数点の画面・新しい雲の影・
  // 霧の変更を使わない）
  const PLAIN_APPLE = !light && (look === 'apple' || !ATMOSPHERE);
  // 画面を浮動小数点の形式（rgba16float）に描いて 1 を超える明るさを残す（PLAIN_APPLE のときは使わない）。?hdr=0 で前の 8 ビットの形式と比べる
  const HDR = params.get('hdr') !== '0' && !PLAIN_APPLE;
  const HDR_NIGHT = NIGHTLIKE && HDR;
  // 光のにじみ（gpu-bloom.js）。夜は既定で強く、昼は 1 を超える強い照り返しにだけ控えめに使う。?bloom=0 で使わない
  const BLOOM_EXPLICIT = params.get('bloom') !== null && !appleOnly;
  const BLOOM = BLOOM_EXPLICIT ? params.get('bloom') !== '0' : (NIGHTLIKE || HDR);
  const BLOOM_STRENGTH = BLOOM_EXPLICIT
    ? (num('bloom', 0) > 0 && params.get('bloom') !== '1' ? num('bloom', 1) : 1)
    : (NIGHTLIKE ? 1.0 : 0.22);
  const BLOOM_THRESHOLD = HDR ? (NIGHTLIKE ? 1.0 : 2.6) : (NIGHTLIKE ? 0.4 : 0.2);   // 浮動小数点の形式では、1 を超える強い明かりだけににじみを掛ける
  // 画面の上の光芒（gpu-godrays.js）。昼と朝夕に使う（夜は使わない）。?godrays=0 で使わない、?godrays=1 などで強さ（既定 0.35。
  // 太陽が隠れていないときは光芒が太陽のまわりの光のかたまりになり、大気の太陽のまわりの明るさと重なるので控えめに）
  const GODRAYS = NIGHTLIKE ? 0 : Math.max(num('godrays', 0.35), 0);
  // 空の太陽: ?light= に太陽があればそれ、夜は沈んだ太陽、ほかは昼の太陽（方位と高さ [°]）
  const atmoSun = light && light.sun ? light.sun : light === LIGHTS.dusk ? [255, DUSK_EL] : params.get('light') === 'night' && !appleOnly ? [0, -20] : [150, 45];
  // 混合層のもやの上端 [km]（atmosphere.js の mixTop）。太陽の高さで、5° 以下の 0.4 km から 35° 以上の 1.5 km まで（朝夕は対流が
  // 弱く低い）。夜 0.3 km、曇り 1 km。?hazeTop=0.8 などで決める、?hazeTop=0 で元の指数の形
  const MIX_TOP = (() => {
    const v = num('hazeTop', NaN);
    if (Number.isFinite(v)) return v > 0 ? v : null;
    if (NIGHTLIKE) return 0.3;
    if (light === LIGHTS.cloudy) return 1.0;
    return 0.4 + 1.1 * clamp((atmoSun[1] - 5) / 30, 0, 1);
  })();
  return {
    ATMOSPHERE, AERIAL_EXPLICIT, ATMO, HAZE_LOBES, light, NIGHTLIKE, DUSK_K, lightNow, NIGHT, WATER, SHADOWS,
    SHADOW_N, WINDOWS_ON, NIGHT_T, TRAFFIC, HDR, HDR_NIGHT, BLOOM_EXPLICIT, BLOOM, BLOOM_STRENGTH, BLOOM_THRESHOLD,
    GODRAYS, atmoSun, MIX_TOP
  };
}
