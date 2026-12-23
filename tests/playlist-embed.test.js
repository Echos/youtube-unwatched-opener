// プレイリストパネルへの保存ダイアログの埋め込みが、今の動画の保存ボタン・畳まれた保存・
// 画面遷移の途中でも正しく動くことを確かめる。content.js をそのまま読み込み、DOM は必要な分だけ真似る
// 実行: node --test tests/
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const CONTENT_SRC = fs.readFileSync(path.join(__dirname, '..', 'content.js'), 'utf8');
const WATCH_METADATA = 'ytd-watch-flexy:not([hidden]) ytd-watch-metadata';

function loadContentScript() {
  const observers = new Set();
  const single = {};
  const lists = {};
  const log = [];
  const document = {
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
    getElementById: () => null,
    querySelector: (sel) => single[sel] || null,
    querySelectorAll: (sel) => lists[sel] || [],
    contains: () => true,
    createElement: () => ({ style: {}, appendChild() {}, setAttribute() {}, classList: { add() {} } }),
    documentElement: { setAttribute() {}, appendChild() {} },
    head: { appendChild() {} },
    body: { appendChild() {}, click: () => log.push('body') },
    activeElement: null,
    visibilityState: 'visible'
  };
  const context = {
    document,
    location: { pathname: '/watch', search: '?v=new', href: 'https://www.youtube.com/watch?v=new' },
    history: { pushState() {}, replaceState() {} },
    browserAPI: {
      storage: { sync: { get: () => new Promise(() => {}) }, onChanged: { addListener() {} } },
      runtime: { onMessage: { addListener() {} }, getURL: (f) => f, sendMessage: () => Promise.resolve() }
    },
    MutationObserver: class {
      constructor(fn) { this.fn = fn; }
      observe() { observers.add(this); }
      disconnect() { observers.delete(this); }
    },
    getComputedStyle: () => ({ opacity: '1', display: 'block', visibility: 'visible' }),
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 0,
    clearInterval() {},
    localStorage: { getItem: () => null, setItem() {} },
    URLSearchParams,
    console: { log() {}, warn() {}, error() {} },
    addEventListener() {}
  };
  context.window = context;
  vm.createContext(context);
  vm.runInContext(CONTENT_SRC, context, { filename: 'content.js' });
  observers.clear();
  return {
    context,
    single,
    lists,
    log,
    fn: (name) => vm.runInContext(name, context),
    set: (name, value) => { context.__value = value; vm.runInContext(`${name} = __value`, context); },
    mutate: () => [...observers].forEach(o => o.fn([])),
    flush: () => new Promise(resolve => setImmediate(resolve))
  };
}

function element(log, text, { visible = true, inDialog = false } = {}) {
  return {
    textContent: text,
    offsetWidth: visible ? 40 : 0,
    offsetHeight: visible ? 40 : 0,
    getAttribute: () => null,
    checkVisibility: () => visible,
    closest: () => (inDialog ? {} : null),
    querySelector: () => null,
    click: () => log.push(text)
  };
}

function watchMetadata(videoId) {
  return {
    videoId,
    getAttribute(name) { return name === 'video-id' ? this.videoId : null; },
    querySelector: () => ({})
  };
}

test('メニュー内の保存項目は、先頭の要素でなくても、表示中のものだけから選ぶ', () => {
  const env = loadContentScript();
  const selector = env.fn('SAVE_MENU_ITEM_SELECTOR');
  assert.ok(selector.split(', ').every(s => s.startsWith('ytd-popup-container ')), '題名や説明文は対象にしない');

  const target = element(env.log, ' 保存 ');
  env.lists[selector] = [
    element(env.log, '広告なしで視聴'),
    element(env.log, '保存', { visible: false }),
    element(env.log, '保存した動画', { inDialog: true }),
    element(env.log, 'オフライン保存'),
    target,
    element(env.log, '報告')
  ];
  assert.equal(env.fn('findSaveMenuItem()'), target);

  env.lists[selector] = [element(env.log, '報告')];
  assert.equal(env.fn('findSaveMenuItem()'), null);
});

test('保存が「…」メニューに畳まれている時は、メニューを開いて保存を押す', async () => {
  const env = loadContentScript();
  env.set('findDirectSaveButton', () => null);
  env.set('findPlaylistMenuButton', () => element(env.log, 'メニュー'));
  const done = env.fn('clickSaveButton')(() => true);
  assert.deepEqual(env.log, ['メニュー']);

  env.lists[env.fn('SAVE_MENU_ITEM_SELECTOR')] = [element(env.log, '広告なしで視聴'), element(env.log, '保存')];
  env.mutate();
  await done;
  assert.deepEqual(env.log, ['メニュー', '保存']);
});

test('画面遷移の途中で前の動画の操作ボタンが残っている間は待ち、今の動画のものになったら進む', async () => {
  const env = loadContentScript();
  const metadata = env.single[WATCH_METADATA] = watchMetadata('old');
  let resolved = false;
  const waiting = env.fn('waitForWatchActions')('new', () => true).then(() => { resolved = true; });
  env.mutate();
  await env.flush();
  assert.equal(resolved, false, '前の動画のボタンでは進まない');

  metadata.videoId = 'new';
  env.mutate();
  await waiting;
  assert.equal(resolved, true);
});

test('待っている間に別の動画へ移ったら、待つのをやめる', async () => {
  const env = loadContentScript();
  env.single[WATCH_METADATA] = watchMetadata('old');
  let current = true;
  const waiting = env.fn('waitForWatchActions')('new', () => current);
  current = false;
  env.mutate();
  await assert.rejects(waiting, /cancelled/);
});

test('前の動画の保存ダイアログが後から開いたら、閉じてから今の動画の保存を押す', async () => {
  const env = loadContentScript();
  const metadata = env.single[WATCH_METADATA] = watchMetadata('old');
  let videoId = 'old';
  let dialog = null;
  const makeDialog = () => ({ querySelector: () => null, removeAttribute() {} });
  env.set('findOpenPlaylistDialog', () => dialog);
  env.set('findDirectSaveButton', () => element(env.log, `保存:${videoId}`));

  const oldEmbed = env.fn('findAndClickSaveButton')('old', () => videoId === 'old');
  const oldResult = assert.rejects(oldEmbed, /cancelled/);
  await env.flush();
  assert.deepEqual(env.log, ['保存:old']);

  videoId = metadata.videoId = 'new';
  const newEmbed = env.fn('findAndClickSaveButton')('new', () => true);
  env.mutate();
  await env.flush();
  assert.deepEqual(env.log, ['保存:old'], '前の応答が届くまで押さない');

  dialog = makeDialog();
  env.mutate();
  await oldResult;
  await env.flush();
  assert.deepEqual(env.log, ['保存:old', 'body'], '閉じ終わるまで押さない');

  dialog = null;
  env.mutate();
  await env.flush();
  assert.deepEqual(env.log, ['保存:old', 'body', '保存:new']);

  const newDialog = dialog = makeDialog();
  env.mutate();
  assert.equal(await newEmbed, newDialog);
});

test('パネルは動画ページの右列にだけ作る（一覧ページの #secondary には置かない）', async () => {
  const env = loadContentScript();
  let created = 0;
  env.set('initializeVideoPageFeatures', () => { created++; });
  env.single['#secondary'] = {};
  env.fn('requestPlaylistPanel')();
  env.fn('requestPlaylistPanel')();
  env.mutate();
  await env.flush();
  assert.equal(created, 0);

  env.single['ytd-watch-flexy #secondary'] = {};
  env.mutate();
  await env.flush();
  assert.equal(created, 1, '重複した依頼は1回にまとめる');
});

test('パネルを片付ける時は、YouTube の保存ダイアログも閉じる', () => {
  const env = loadContentScript();
  const removed = [];
  const dialog = { querySelector: () => null, removeAttribute: (name) => removed.push(name) };
  const wrapper = { style: { removeProperty: (name) => removed.push(name) } };
  const panel = {};
  env.fn('playlistPanelState').set(panel, { originalDialog: dialog, dialogWrapper: wrapper });
  env.fn('teardownPlaylistPanel')(panel);
  assert.deepEqual(env.log, ['body']);
  assert.deepEqual(removed, ['style', 'visibility', 'pointer-events']);
});

test('パネルの置き場所は、右列・1列表示・固定パネルの表示に合わせ、移動した時は一覧を写し直す', () => {
  const env = loadContentScript();
  const place = env.fn('placePlaylistPanel');
  const panel = { parentElement: null };
  const host = (name) => ({ name, prepend(el) { el.parentElement = this; env.log.push(name); } });
  env.single['ytd-watch-flexy #secondary'] = host('右列');
  env.fn('playlistPanelState').set(panel, { resync: () => env.log.push('写し直し') });

  place(panel);
  place(panel);
  assert.deepEqual(env.log, ['右列', '写し直し'], '同じ場所なら動かさない');

  env.log.length = 0;
  const single = 'ytd-watch-flexy[is-single-column] #below ytd-watch-metadata';
  env.single[single] = { after(el) { this.nextElementSibling = el; el.parentElement = {}; env.log.push('説明の下'); } };
  place(panel);
  place(panel);
  assert.deepEqual(env.log, ['説明の下', '写し直し']);

  env.log.length = 0;
  delete env.single[single];
  env.single['ytd-watch-flexy[using-fixed-panel] #secondary-inner'] = host('右列の内側');
  place(panel);
  assert.deepEqual(env.log, ['右列の内側', '写し直し']);
});
