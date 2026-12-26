// WebGPU 版のビューアの設定画面（右下の歯車のボタン、「,」キー）と、選んだ設定を覚えておく仕組み。
// ほかのスクリプトより先に読む。選んだ設定は、このブラウザーに URL の値と同じ名前で覚えておき（localStorage の
// gpuPrefs。例: {"msaa":"1","light":"evening"}）、開いたときに URL に足す。描くほうは、これまでどおり URL の値だけを読む。
// - URL に書いてある値は、覚えた値より優先する（リンクを開いた人の設定で見た目が変わらない）
// - 「標準」は値を覚えない（URL にも何も足さない）ので、設定画面がないときと同じに描く
// - 重すぎて画面が出なくなったら、?settings=reset を付けて開くと、覚えた設定を全部消す
// 雲を出すか（localStorage の clouds）と色合い（look）は、前からある覚え方のまま使う
'use strict';
const GPU_PREFS = (() => {
  const KEY = 'gpuPrefs';
  // 覚える名前と、とれる値（ほかの値は、覚えてあっても使わない）
  const between = (a, b) => v => v !== '' && Number(v) >= a && Number(v) <= b;
  const oneOf = (...l) => v => l.includes(v);
  const VALID = {
    res: between(0.25, 1), msaa: oneOf('1'), lodpx: between(100, 4000), scale: between(0.25, 1), clouddiv: oneOf('2', '4'),
    clouds: between(0.05, 1), cloudstyle: oneOf('takram'),
    light: oneOf('morning', 'day', 'evening', 'cloudy', 'dusk', 'night'), season: oneOf('sakura', 'momiji'), shadows: oneOf('0'), dof: between(0.05, 20), dofoff: oneOf('1'),
    cars: oneOf('0'), ncars: between(1, 3000),
  };
  const load = () => {
    let o = null;
    try { o = JSON.parse(localStorage.getItem(KEY)); } catch (e) { /* */ }
    return Object.fromEntries(Object.entries(o && typeof o === 'object' ? o : {}).filter(([k, v]) => VALID[k] && typeof v === 'string' && VALID[k](v)));
  };
  const store = o => {
    try { if (Object.keys(o).length) localStorage.setItem(KEY, JSON.stringify(o)); else localStorage.removeItem(KEY); } catch (e) { /* */ }
  };
  const u = new URL(location.href);
  if (u.searchParams.get('settings') === 'reset') { store({}); u.searchParams.delete('settings'); }
  const inUrl = [...u.searchParams.keys()];
  for (const [k, v] of Object.entries(load())) {
    if (inUrl.includes(k) || (k === 'dofoff' && inUrl.includes('dof'))) continue;    // ?dof= のリンクは、ぼかしを切っていても効く
    u.searchParams.set(k, v);
  }
  if (u.href !== location.href) history.replaceState(null, '', u.href);
  // changes（名前 -> 値。null は標準に戻す）を覚えて、書き換えた URL を返す
  function save(changes) {
    const saved = load(), url = new URL(location.href);
    for (const [k, v] of Object.entries(changes)) {
      if (v === null) { delete saved[k]; url.searchParams.delete(k); } else { saved[k] = v; url.searchParams.set(k, v); }
    }
    store(saved);
    return url;
  }
  return { save, get: k => new URLSearchParams(location.search).get(k) };
})();

// 設定画面を作る（gpu-ui.js から）。{ toggle, open, toggleDof（ぼかしを入れる・切る。F キー） } を返す。
// すぐ変わるもの（雲を出すか、ぼかし、車と電車）のほかは、描くパイプラインを作り直すので、下のボタンで読み直して反映する
function makePrefsPanel(GE) {
  const cfg = GE.cfg, full = !GE.appleOnly, light = full && cfg.r3d;
  const cur = k => GPU_PREFS.get(k);
  // 品質のまとめ: 名前ごとに、標準と違う値だけ
  const QUALITY = ['res', 'msaa', 'lodpx', 'scale', 'clouddiv'];
  const PRESETS = [
    ['light', '軽い', { res: '0.75', lodpx: '800', scale: '0.5', clouddiv: '4' }],
    ['std', '標準', {}],
    ['fine', 'きれい', { lodpx: '360', scale: '1', clouddiv: '2' }],
  ];
  // 選ぶもの: seg は横に並べたボタン、select は一覧、range はつまみ。値 '' は標準（URL に何も付けない）
  const GROUPS = [
    ['品質', [
      { type: 'preset', label: 'まとめて選ぶ' },
      { key: 'res', type: 'seg', label: '解像度', opts: [['0.5', '50%'], ['0.75', '75%'], ['', '100%']], hint: '下げるほど軽くなり、ぼやけます' },
      { key: 'lodpx', type: 'seg', label: '建物の細かさ', opts: [['800', '粗い'], ['', '標準'], ['360', '細かい']], hint: '細かいほど、読む量が増えます' },
      { key: 'msaa', type: 'seg', label: '縁のギザギザ', opts: [['1', 'そのまま'], ['', 'なめらか']] },
      { key: 'scale', type: 'seg', label: '動かす間の解像度', opts: [['0.5', '50%'], ['', '75%'], ['1', '100%']] },
    ]],
    ['雲', GE.cloudsAvailable && [
      { type: 'live', label: '雲を出す', get: () => GE.clouds(), set: GE.setClouds },
      { key: 'clouds', type: 'range', label: '雲の量', min: 0.05, max: 1, step: 0.05, std: 0.3, show: v => Math.round(v * 100) + '%' },
      { key: 'clouddiv', type: 'seg', label: '雲の細かさ', opts: [['4', '粗い'], ['', '標準'], ['2', '細かい']] },
      { key: 'cloudstyle', type: 'seg', label: '雲の形', opts: [['', 'もこもこ'], ['takram', 'うすめ']] },
    ]],
    ['光と見た目', [
      GE.atmosphere && full && { key: 'look', type: 'seg', label: '色合い', opts: [['apple', 'Apple マップ'], ['google', '大気あり']] },
      light && { key: 'light', type: 'select', label: '時間と天気', opts: [['', '写真のまま'], ['morning', '朝'], ['day', '昼'], ['evening', '夕方'], ['cloudy', '曇り'], ['dusk', '夕暮れ'], ['night', '夜']] },
      light && { type: 'shadows', label: '建物の影', hint: '「写真のまま」で「あり」にすると、昼の光で影を落とします' },
      light && { key: 'season', type: 'seg', label: '木の色', opts: [['', '写真のまま'], ['sakura', '桜'], ['momiji', '紅葉']] },
      GE.dofAvailable && { type: 'live', label: 'ぼかし（被写界深度）', get: () => GE.dof() > 0, set: on => { if (on !== GE.dof() > 0) toggleDof(); } },
      GE.dofAvailable && { type: 'liveRange', label: 'ぼかしの強さ', min: 0.25, max: 3, step: 0.25, get: () => GE.dofSize(),
        set: v => { GE.setDof(v); refresh(); }, done: () => keepDof(), show: v => v.toFixed(2) },
    ]],
    ['車と電車', GE.traffic && GE.traffic.on && [
      { type: 'live', label: '走らせる', get: () => GE.traffic.shown,
        set: on => { if (on !== GE.traffic.shown) { GE.traffic.toggle(); GE.redraw(); } keep({ cars: on ? null : '0' }); } },
      { key: 'ncars', type: 'seg', label: '車の数', opts: [['400', '少ない'], ['', '標準']] },
    ]],
  ].map(([name, items]) => [name, (items || []).filter(Boolean)]).filter(([, items]) => items.length);

  // 覚えて、URL も書き換える（読み直さない）
  const keep = changes => history.replaceState(null, '', GPU_PREFS.save(changes).href);
  // ぼかし: 切っても強さは覚えておく（dof が強さ、dofoff が切ってある印。強さが 1 で切ってあるのが標準）
  function keepDof() {
    const size = GE.dofSize(), on = GE.dof() > 0;
    keep({ dof: on || size !== 1 ? String(size) : null, dofoff: !on && size !== 1 ? '1' : null });
  }
  function toggleDof() {
    if (!GE.dofAvailable) return;
    GE.toggleDof();
    keepDof();
  }
  const el = (tag, props = {}, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e; };
  // draft: 選んだがまだ反映していないもの（名前 -> 値。'' は標準）
  let draft = {};
  const now = k => k === 'look' ? GE.look() : cur(k) ?? '';
  const chosen = k => k in draft ? draft[k] : now(k);
  const same = (a, b) => a === b || (a !== '' && b !== '' && Number(a) === Number(b));
  function pick(k, v) {
    if (same(v, now(k))) delete draft[k]; else draft[k] = v;
    refresh();
  }

  const refreshers = [];
  let nextId = 0;
  function control(it) {
    const id = 'pref-' + nextId++;
    const label = el('div', { className: 'name', id }, it.label);
    if (it.hint) label.append(el('small', {}, it.hint));
    const row = c => el('div', { className: 'row' }, label, c);
    const seg = (opts, get, set) => {
      const box = el('div', { className: 'seg' });
      box.setAttribute('role', 'group'); box.setAttribute('aria-labelledby', id);
      const bs = opts.map(([v, text]) => el('button', { type: 'button', textContent: text, onclick: () => set(v) }));
      box.append(...bs);
      refreshers.push(() => bs.forEach((b, i) => b.setAttribute('aria-pressed', get(opts[i][0]))));
      return row(box);
    };
    const range = (value, set, done) => {
      const input = el('input', { type: 'range', min: it.min, max: it.max, step: it.step }), out = el('output');
      input.setAttribute('aria-labelledby', id);
      input.oninput = () => { out.textContent = it.show(Number(input.value)); set(Number(input.value)); };
      if (done) input.onchange = () => done(Number(input.value));     // 離したとき
      refreshers.push(() => { input.value = value(); out.textContent = it.show(Number(input.value)); });
      return row(el('div', { className: 'range' }, input, out));
    };
    if (it.type === 'preset') {
      const has = p => QUALITY.every(k => same(chosen(k), p[k] || ''));
      return seg(PRESETS.map(([n, text]) => [n, text]), n => has(PRESETS.find(p => p[0] === n)[2]), n => {
        const p = PRESETS.find(p => p[0] === n)[2];
        for (const k of QUALITY) pick(k, p[k] || '');
      });
    }
    // 建物の影: 太陽のある光（朝・昼・夕方）で使える。写真のまま（写真に写った影だけ）で「あり」にしたら、昼の光にする
    if (it.type === 'shadows') {
      const sunny = () => cur('sun') || ['morning', 'day', 'evening'].includes(chosen('light'));
      const r = seg([['0', 'なし'], ['', 'あり']], v => (sunny() && chosen('shadows') === '' ? '' : '0') === v, v => {
        if (v === '' && !sunny()) pick('light', 'day');
        if (sunny()) pick('shadows', v);
      });
      refreshers.push(() => r.querySelectorAll('button').forEach(b => { b.disabled = !sunny() && chosen('light') !== ''; }));
      return r;
    }
    if (it.type === 'live') return seg([[false, '切'], [true, '入']], v => it.get() === v, v => { it.set(v); refresh(); });
    if (it.type === 'liveRange') return range(it.get, it.set, it.done);
    if (it.type === 'range') return range(() => chosen(it.key) === '' ? it.std : Number(chosen(it.key)), v => pick(it.key, v === it.std ? '' : String(v)));
    if (it.type === 'select') {
      const s = el('select', { onchange: () => pick(it.key, s.value) }, ...it.opts.map(([v, text]) => el('option', { value: v, textContent: text })));
      s.setAttribute('aria-labelledby', id);
      refreshers.push(() => { s.value = chosen(it.key); });
      return row(s);
    }
    return seg(it.opts, v => same(chosen(it.key), v), v => pick(it.key, v));
  }

  const applyBtn = el('button', { type: 'button', className: 'apply', textContent: '読み直して反映', onclick: apply });
  const resetBtn = el('button', { type: 'button', textContent: 'すべて標準に戻す', onclick: reset });
  const note = el('span', { className: 'pending' });
  const panel = el('div', { id: 'settings', hidden: true },
    el('header', {}, el('h2', { id: 'settings-title', textContent: '設定' }), el('button', { type: 'button', className: 'close', textContent: '×', onclick: () => toggle(false) })),
    el('div', { className: 'body' }, ...GROUPS.map(([name, items]) => el('section', {}, el('h3', { textContent: name }), ...items.map(control)))),
    el('footer', {}, resetBtn, note, applyBtn));
  panel.setAttribute('role', 'dialog'); panel.setAttribute('aria-labelledby', 'settings-title');
  panel.querySelector('.close').setAttribute('aria-label', '閉じる');

  function refresh() {
    refreshers.forEach(f => f());
    const n = Object.keys(draft).length;
    applyBtn.disabled = !n;
    note.textContent = n ? `${n} 件が未反映` : '';
  }
  function go(url) {
    // # の後ろだけが違う URL への移動では読み込み直さないので、URL を書き換えてから読み直す
    history.replaceState(null, '', url.href);
    location.reload();
  }
  function apply() {
    const { look, ...rest } = draft;
    const changes = Object.fromEntries(Object.entries(rest).map(([k, v]) => [k, v === '' ? null : v]));
    const url = GPU_PREFS.save(changes);
    if (look) { try { localStorage.setItem('look', look); } catch (e) { /* */ } url.searchParams.delete('look'); }
    go(url);
  }
  // 設定画面で選べるものだけを標準に戻す（ほかの URL の値と、見ている場所はそのまま）
  function reset() {
    const keys = [...QUALITY, 'clouds', 'cloudstyle', 'light', 'season', 'shadows', 'dof', 'dofoff', 'cars', 'ncars'];
    const url = GPU_PREFS.save(Object.fromEntries(keys.map(k => [k, null])));
    try { localStorage.removeItem('clouds'); if (full) localStorage.removeItem('look'); } catch (e) { /* */ }
    if (full) url.searchParams.delete('look');
    go(url);
  }

  const btn = el('button', { id: 'settings-btn', className: 'round small', title: '設定（,）', onclick: () => toggle() });
  btn.setAttribute('aria-label', '設定'); btn.setAttribute('aria-expanded', 'false');
  btn.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M19.4 13a7.6 7.6 0 0 0 0-2l2.1-1.6a.5.5 0 0 0 .1-.7l-2-3.4a.5.5 0 0 0-.6-.2l-2.5 1a7.3 7.3 0 0 0-1.7-1l-.4-2.7a.5.5 0 0 0-.5-.4h-4a.5.5 0 0 0-.5.4L9 5.1a7.3 7.3 0 0 0-1.7 1l-2.5-1a.5.5 0 0 0-.6.2l-2 3.4a.5.5 0 0 0 .1.7L4.5 11a7.6 7.6 0 0 0 0 2l-2.1 1.6a.5.5 0 0 0-.1.7l2 3.4a.5.5 0 0 0 .6.2l2.5-1a7.3 7.3 0 0 0 1.7 1l.4 2.7a.5.5 0 0 0 .5.4h4a.5.5 0 0 0 .5-.4l.4-2.7a7.3 7.3 0 0 0 1.7-1l2.5 1a.5.5 0 0 0 .6-.2l2-3.4a.5.5 0 0 0-.1-.7L19.4 13zM12 15.5a3.5 3.5 0 1 1 0-7 3.5 3.5 0 0 1 0 7z"/></svg>';
  document.getElementById('help-btn').after(btn);
  document.body.append(panel);
  // 開く・閉じる。閉じたら、反映していない選びは捨てる
  function toggle(show = panel.hidden) {
    if (show === !panel.hidden) return;
    draft = {};
    refresh();
    panel.hidden = !show;
    btn.setAttribute('aria-expanded', String(show));
    if (show) panel.querySelector('.close').focus({ preventScroll: true }); else btn.focus({ preventScroll: true });
  }
  // 開いている間に、C・F・G・V キーで変えたものも合わせる
  document.addEventListener('keyup', e => { if (!panel.hidden && !panel.contains(e.target)) refresh(); });
  return { toggle, toggleDof, get open() { return !panel.hidden; } };
}
