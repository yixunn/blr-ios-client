// Executes the real Swift-embedded script; fixtures model native event slots separately
// from JS property getters. These tests are not a WebKit/device end-to-end test.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const source = fs.readFileSync(path.join(__dirname, '../BLRiOSClient/GameWebView.swift'), 'utf8');
const match = source.match(/enum GameAutoReturn \{\s*static let script = #"""\n([\s\S]*?)\n    """#/);
assert.ok(match, 'embedded recovery script exists');
const script = match[1];
const RECOVERY = 'http://106.53.4.243:81/index.html?blr_auto=1';
const COLD = 'http://106.53.4.243:81/index.html';

function xhrClass() {
  const nativeSlots = new WeakMap();
  return class NativeSlotXHR {
    constructor() { this.events = new Map(); this.readyState = 0; this.status = 0; }
    get onreadystatechange() { return nativeSlots.get(this) || null; }
    set onreadystatechange(fn) { nativeSlots.set(this, fn); }
    open(method, url) { this.method = method; this.url = url; this.readyState = 1; }
    addEventListener(type, listener) {
      if (!this.events.has(type)) this.events.set(type, new Set());
      this.events.get(type).add(listener);
    }
    removeEventListener(type, listener) { this.events.get(type)?.delete(listener); }
    finish(status = 200) {
      this.status = status; this.readyState = 4;
      // Native dispatch must not look up this.onreadystatechange through a JS getter.
      const native = nativeSlots.get(this);
      if (native) native.call(this, { type: 'readystatechange' });
      for (const type of ['readystatechange', 'load', 'loadend']) {
        for (const listener of [...(this.events.get(type) || [])]) {
          if (typeof listener === 'function') listener.call(this, { type });
          else listener.handleEvent({ type });
        }
      }
    }
  };
}
function boot(url = RECOVERY, channel = 'htsdk') {
  const XHR = xhrClass();
  const descriptor = Object.getOwnPropertyDescriptor(XHR.prototype, 'onreadystatechange');
  const add = XHR.prototype.addEventListener;
  const messages = [], intervals = [], timeouts = [], stored = new Map();
  const gameLogic = { default: { ServerMgr: { socket: { connected: false } } } };
  const gameModel = { default: { PlayerModel: { playerInfo: null } } };
  let now = 100000, sceneName = 'scenes_login';
  const sandbox = {
    XMLHttpRequest: XHR, URL, console,
    Date: class extends Date { static now() { return now; } },
    location: { href: url },
    __require: name => {
      if (name === 'GameSetting') return { default: { deviceInfo: { channel } } };
      if (name === 'GameLogic') return gameLogic;
      if (name === 'GameModel') return gameModel;
      throw new Error('Unexpected module: ' + name);
    },

    webkit: { messageHandlers: { blr: { postMessage: m => messages.push(m) } } },
    setInterval: fn => { intervals.push({ fn, active: true }); return intervals.length - 1; },
    clearInterval: id => { if (intervals[id]) intervals[id].active = false; },
    setTimeout: (fn, ms) => { timeouts.push({ fn, ms, active: true }); return timeouts.length - 1; },
    clearTimeout: id => { if (timeouts[id]) timeouts[id].active = false; }
  };
  sandbox.window = sandbox;
  const context = vm.createContext(sandbox);
  vm.runInContext(script, context);
  return {
    sandbox, context, XHR, descriptor, add, messages, stored, intervals, timeouts, gameLogic, gameModel,
    tick(ms = 500) { now += ms; intervals.forEach(i => { if (i.active) i.fn(); }); },
    runTimeout(ms) {
      const timer = timeouts.find(t => t.active && t.ms === ms);
      assert.ok(timer, 'active timeout of ' + ms + 'ms exists');
      timer.active = false; timer.fn();
    },
    kinds() { return messages.map(m => m.kind); },
    count(kind) { return messages.filter(m => m.kind === kind).length; },
    install(view) {
      sandbox.cc = {
        sys: { localStorage: { getItem: k => stored.get(k) ?? null } },
        director: { getScene: () => ({ name: sceneName, children: [
          { children: [{ getComponent: name => name === 'LoginScenes' ? view : null }] }
        ] }) }
      };
    },
    setScene(name) { sceneName = name; }
  };
}
function ready(b, overrides = {}) {
  const calls = { login: 0, refresh: 0, enter: 0 };
  const model = {
    sdkuserdata: { uid: 'account-one' },
    serverData: { uid: 'account-one', code: 'private-code', auto_entry: true,
      serverlist: [{ servid: 12, sname: 'Realm 12' }, { servid: 42, sname: 'Realm 42', role: { level: 20 } }] },
    loginData: { servid: 12 },
    getStorageKey: () => 'account-one',
    login() { calls.login++; }
  };
  const view = {
    m_login: model, m_sdkSuss: true, p_togXieyi: { isChecked: true },
    p_btnLogin: { node: { active: true } }, p_btnServer: { interactable: true },
    getServerList() { calls.refresh++; },
    onLogin() { calls.enter++; calls.server = model.serverData.auto_entry ? -1 : model.loginData.servid; }
  };
  Object.assign(view, overrides);
  b.stored.set('account-one_serverid', '42');
  b.install(view);
  return { model, view, calls };
}
// Count actual tree reads; synthetic width is not a device scene-size measurement.
function searchTree(view, { width = 100000, loginIndex = -1, sparse = false, depth = 0 } = {}) {
  const counts = { children: 0, components: 0, maxIndex: -1 };
  function node(children, component = null) {
    return { children, getComponent(name) {
      counts.components++;
      assert.equal(name, 'LoginScenes');
      return component;
    } };
  }
  function children(items) {
    return new Proxy(items, { get(target, key, receiver) {
      if (typeof key === 'string' && /^[0-9]+$/.test(key)) counts.children++;
      return Reflect.get(target, key, receiver);
    } });
  }
  const leaf = node([]), login = node([], view);
  const wide = new Proxy(new Array(width), { get(target, key, receiver) {
    if (typeof key === 'string' && /^[0-9]+$/.test(key)) {
      counts.children++;
      counts.maxIndex = Math.max(counts.maxIndex, Number(key));
      return Number(key) === loginIndex ? login : sparse ? undefined : leaf;
    }
    return Reflect.get(target, key, receiver);
  } });
  let root = node(wide);
  for (let i = 0; i < depth; i++) root = node(children([root]));
  root.name = 'scenes_login';
  return { root, counts, setLoginIndex(index) { loginIndex = index; } };
}
let passed = 0;
async function test(name, fn) { await fn(); passed++; console.log('PASS', name); }
(async () => {
  await test('real ServerMgr socket getter exposes connection, not the manager itself', () => {
    const b = boot(); ready(b); b.tick();
    const socket = { _connected: true };
    Object.defineProperty(socket, 'connected', { get() { return this._connected; } });
    const manager = { _webSocket: socket };
    Object.defineProperty(manager, 'socket', { get() { return this._webSocket; } });
    Object.defineProperty(manager, 'connected', { get() { throw new Error('wrong manager path'); } });
    b.gameLogic.default.ServerMgr = manager;
    b.gameModel.default.PlayerModel.playerInfo = { servid: 42 };
    b.tick();
    assert.ok(b.messages.some(m => m.kind === 'AUTO_SOCKET' && m.message === 'connected=true'));
    assert.equal(b.count('AUTO_OBSERVE_ERROR'), 0);
    assert.equal(b.count('AUTO_OBSERVE_DONE'), 1);
  });
  await test('legacy setter defect reproduced using native dispatch slot', () => {
    const XHR = xhrClass(); let calls = 0;
    Object.defineProperty(XHR.prototype, 'onreadystatechange', {
      configurable: true, get() { return this.saved; }, set(fn) { this.saved = fn; }
    });
    const xhr = new XHR(); xhr.onreadystatechange = () => calls++; xhr.finish();
    assert.equal(calls, 0, 'replacing the descriptor without native setter loses registration');
    assert.equal(typeof xhr.onreadystatechange, 'function', 'a JS getter hides the registration failure');
  });
  await test('cold start installs no hooks and no timers', () => {
    const b = boot(COLD);
    assert.deepEqual(Object.getOwnPropertyDescriptor(b.XHR.prototype, 'onreadystatechange'), b.descriptor);
    assert.equal(b.messages.length, 0); assert.equal(b.timeouts.length, 0);
    const xhr = new b.XHR(); let calls = 0;
    xhr.onreadystatechange = () => calls++; xhr.finish(); assert.equal(calls, 1);
  });
  await test('recovery preserves native descriptor, add/remove identity and native callback', () => {
    const b = boot();
    assert.deepEqual(Object.getOwnPropertyDescriptor(b.XHR.prototype, 'onreadystatechange'), b.descriptor);
    assert.equal(b.XHR.prototype.addEventListener, b.add);
    const xhr = new b.XHR(); let calls = 0, removed = 0, objectCalls = 0;
    const listener = () => removed++;
    xhr.open('POST', '/sdk/htsdk/servers?token=secret');
    xhr.onreadystatechange = () => calls++;
    xhr.addEventListener('load', listener); xhr.removeEventListener('load', listener);
    xhr.addEventListener('load', { handleEvent() { objectCalls++; } });
    xhr.finish();
    assert.equal(calls, 1); assert.equal(removed, 0); assert.equal(objectCalls, 1);
    assert.equal(b.count('XHR_DONE'), 1);
  });
  await test('JSON, text, malformed, nested and failed responses remain unchanged', () => {
    const b = boot();
    for (const payload of [{ auto_entry: false, serverlist: [{ servid: 42 }] },
      { data: { auto_entry: true, serverlist: [] } }, '{broken', 'plain']) {
      const xhr = new b.XHR();
      xhr.response = payload; xhr.responseText = typeof payload === 'string' ? payload : JSON.stringify(payload);
      const before = JSON.stringify(payload), text = xhr.responseText;
      xhr.open('POST', '/sdk/h5/servers'); xhr.finish(500);
      assert.equal(xhr.response, payload); assert.equal(JSON.stringify(payload), before);
      assert.equal(xhr.responseText, text);
    }
  });
  await test('asset traffic does not consume API log budget; credentials are removed', () => {
    const b = boot();
    for (let i = 0; i < 150; i++) new b.XHR().open('GET', '/assets/main/' + i + '.json');
    new b.XHR().open('POST', 'https://name:password@example.com/sdk/h5/servers?uid=secret#private');
    assert.equal(b.count('XHR_OPEN'), 1);
    const text = JSON.stringify(b.messages);
    assert.ok(!/password|secret|private|name:/.test(text));
    assert.ok(text.includes('/sdk/h5/servers'));
  });
  await test('server endpoint remains observable after API budget exhausts', () => {
    const b = boot();
    for (let i = 0; i < 110; i++) new b.XHR().open('GET', '/config');
    new b.XHR().open('POST', '/sdk/h5/servers');
    assert.equal(b.count('XHR_OPEN'), 101);
  });
  await test('enter endpoint records bounded HTTP status without reading response data', () => {
    const b = boot();
    const xhr = new b.XHR();
    Object.defineProperty(xhr, 'response', { get() { throw new Error('response must not be read'); } });
    Object.defineProperty(xhr, 'responseText', { get() { throw new Error('responseText must not be read'); } });
    xhr.open('POST', '/user/enter?token=credential&uid=private#fragment'); xhr.finish(201);
    assert.equal(b.count('AUTO_ENTER_HTTP'), 1);
    assert.equal(b.messages.find(m => m.kind === 'AUTO_ENTER_HTTP').message, 'status=201');
    assert.ok(!JSON.stringify(b.messages).includes('credential'));
    assert.ok(!JSON.stringify(b.messages).includes('private'));
    for (let i = 0; i < 12; i++) { const retry = new b.XHR(); retry.open('POST', '/user/enter'); retry.finish(i === 0 ? 0 : 500); }
    assert.equal(b.count('AUTO_ENTER_HTTP'), 10, 'enter observation is capped at ten requests');
  });
  await test('watch endpoints report status-only at loadend without reading response data', () => {
    const b = boot();
    const make = (url) => {
      const x = new b.XHR();
      Object.defineProperty(x, 'response', { get() { throw new Error('response must not be read'); } });
      Object.defineProperty(x, 'responseText', { get() { throw new Error('responseText must not be read'); } });
      Object.defineProperty(x, 'getAllResponseHeaders', { value() { throw new Error('headers must not be read'); } });
      x.open('POST', url);
      return x;
    };
    assert.equal(b.count('XHR_WATCH'), 0, 'nothing reported before loadend');
    const find = make('/user/find_phone?token=credential&uid=private#frag');
    find.finish(200);
    const reported = b.messages.filter(m => m.kind === 'XHR_WATCH');
    assert.equal(reported.length, 1);
    assert.match(reported[0].message, /^status=200 .*\/user\/find_phone$/);
    assert.ok(!JSON.stringify(b.messages).includes('credential'));
    assert.ok(!JSON.stringify(b.messages).includes('private'));
    assert.equal(find.events.get('loadend').size, 0, 'watch listener removed after fire');
    make('/user/reconnect').finish(500);
    make('/sync_xcx').finish(0);
    make('/dev/servers').finish(201);
    make('/assets/main/1.json').finish(200);
    assert.equal(b.count('XHR_WATCH'), 3, 'find_phone/reconnect/sync_xcx watched; servers and assets are not');
    const watchMsgs = b.messages.filter(m => m.kind === 'XHR_WATCH').map(m => m.message);
    assert.equal(watchMsgs.length, 3);
    assert.match(watchMsgs[0], /^status=200 .*\/user\/find_phone$/);
    assert.match(watchMsgs[1], /^status=500 .*\/user\/reconnect$/);
    assert.match(watchMsgs[2], /^status=0 .*\/sync_xcx$/);
  });
  await test('HTTP success alone never confirms socket or target server', () => {
    const b = boot(); ready(b); b.tick();
    const xhr = new b.XHR(); xhr.open('POST', '/user/enter'); xhr.finish(200); b.tick();
    assert.equal(b.count('AUTO_ENTER_HTTP'), 1);
    assert.equal(b.count('AUTO_OBSERVE_DONE'), 0);
  });
  await test('reused XHR reports each completed enter once and removes listeners', () => {
    const b = boot(); const xhr = new b.XHR();
    for (const status of [201, 500, 0]) {
      xhr.open('POST', '/user/enter'); xhr.finish(status);
      assert.equal(xhr.events.get('loadend').size, 0);
    }
    assert.deepEqual(b.messages.filter(m => m.kind === 'AUTO_ENTER_HTTP').map(m => m.message),
      ['status=201', 'status=500', 'status=0']);
    xhr.open('GET', '/user/enter-extra'); xhr.finish();
    assert.equal(b.count('AUTO_ENTER_HTTP'), 3);
  });
  await test('large enter response and credential headers remain untouched and unlogged', () => {
    const b = boot(); const xhr = new b.XHR();
    const body = 'private-response-'.repeat(262144);
    xhr.response = body; xhr.responseText = body;
    xhr.getAllResponseHeaders = () => { throw new Error('headers must not be read'); };
    xhr.getResponseHeader = xhr.getAllResponseHeaders;
    xhr.open('POST', '/user/enter'); xhr.finish(500);
    assert.equal(xhr.response, body); assert.equal(xhr.responseText, body);
    assert.equal(b.messages.find(m => m.kind === 'AUTO_ENTER_HTTP').message, 'status=500');
    assert.ok(!JSON.stringify(b.messages).includes('private-response'));
  });
  await test('sdkuserdata absent: no server query, no fabricated SDK success', () => {
    const b = boot(); const { model, view, calls } = ready(b);
    model.sdkuserdata = null; model.serverData = null; view.m_sdkSuss = false;
    b.tick(); b.tick(5500); b.tick(5500);
    assert.equal(calls.login, 1); assert.equal(calls.refresh, 0); assert.equal(calls.enter, 0);
    assert.equal(view.m_sdkSuss, false); assert.equal(b.count('AUTO_FALLBACK_ERROR'), 0);
  });
  await test('authenticated but no list: wait then refresh once, not per tick', () => {
    const b = boot(); const { model, calls } = ready(b); model.serverData = null;
    b.tick(); assert.equal(calls.refresh, 0); b.tick(5500); b.tick(5500);
    assert.equal(calls.refresh, 1); assert.equal(calls.enter, 0);
  });
  await test('SDK verification flag is required even with identity and list', () => {
    const b = boot(); const { view, calls } = ready(b, { m_sdkSuss: false });
    b.tick(); assert.equal(calls.enter, 0); assert.equal(view.m_sdkSuss, false);
    view.m_sdkSuss = true; b.tick(); assert.equal(calls.enter, 1);
  });
  await test('exact stored server is submitted once with servid != -1', () => {
    const b = boot(); const { calls, model } = ready(b);
    b.tick(); b.tick(); b.tick();
    assert.equal(calls.enter, 1); assert.equal(calls.server, 42);
    assert.equal(model.serverData.auto_entry, false); assert.equal(b.count('AUTO_FALLBACK'), 1);
    assert.equal(b.count('AUTO_SCENE'), 0, 'submit is not reported as connected');
  });
  await test('no saved server does not select recommendation or create a new role', () => {
    const b = boot(); const { calls } = ready(b); b.stored.clear(); b.tick();
    assert.equal(calls.enter, 0); assert.equal(b.count('AUTO_BLOCKED'), 1);
  });
  await test('removed saved server does not silently change server', () => {
    const b = boot(); const { calls } = ready(b); b.stored.set('account-one_serverid', '999'); b.tick();
    assert.equal(calls.enter, 0); assert.equal(b.count('AUTO_BLOCKED'), 1);
  });
  await test('storage lookup is scoped to authenticated account, not unrelated UID', () => {
    const b = boot(); const { model, calls } = ready(b);
    model.getStorageKey = () => 'another-account'; b.tick(); assert.equal(calls.enter, 0);
  });
  await test('non-htsdk requires existing consent and never changes the checkbox', () => {
    const b = boot(RECOVERY, 'other-sdk'); const { view, calls } = ready(b);
    view.p_togXieyi.isChecked = false; b.tick();
    assert.equal(calls.enter, 0); assert.equal(view.p_togXieyi.isChecked, false);
    view.p_togXieyi.isChecked = true; b.tick(); assert.equal(calls.enter, 1);
  });
  await test('dev channel follows its real readiness rules without SDK identity', () => {
    const b = boot(RECOVERY, 'dev'); const { model, calls } = ready(b, { m_sdkSuss: false });
    model.sdkuserdata = null; b.tick(); assert.equal(calls.enter, 1); assert.equal(calls.login, 0);
  });
  await test('manual server selector has precedence over automatic recovery', () => {
    const b = boot(); const { calls } = ready(b, { p_nodeServerList: { active: true } });
    b.tick(); assert.equal(calls.enter, 0); assert.equal(b.count('AUTO_BLOCKED'), 1);
  });
  await test('empty server list remains pending and does not enter', () => {
    const b = boot(); const { model, calls } = ready(b); model.serverData.serverlist = [];
    b.tick(); assert.equal(calls.enter, 0); assert.equal(b.count('AUTO_WAIT'), 1);
  });
  await test('login rejection is recorded and does not trigger duplicate submit', async () => {
    const b = boot(); const { calls } = ready(b, { onLogin() { calls.enter++; return Promise.reject(new Error('secret')); } });
    b.tick(); await Promise.resolve(); b.tick();
    assert.equal(calls.enter, 1); assert.equal(b.count('AUTO_FALLBACK_ERROR'), 1);
    assert.ok(!JSON.stringify(b.messages).includes('secret'));
  });
  await test('scene transition is observed independently and never treated as connection success', () => {
    const b = boot(); ready(b); b.tick();
    b.setScene('scenes_main'); b.tick();
    assert.equal(b.count('AUTO_SCENE'), 1);
    assert.equal(b.messages.find(m => m.kind === 'AUTO_SCENE').message, 'scene=scenes_main');
    assert.equal(b.count('AUTO_OBSERVE_DONE'), 0);
    assert.equal(b.count('AUTO_TIMEOUT'), 0, 'monitor remains active after leaving login');
  });
  await test('connected socket and matching actual role server complete observation', () => {
    const b = boot(); const { view } = ready(b); b.tick();
    b.setScene('scenes_main');
    b.gameModel.default.PlayerModel.playerInfo = { servid: 42, server_name: 'Realm 42' };
    b.tick();
    assert.equal(b.count('AUTO_SCENE'), 1);
    assert.equal(b.count('AUTO_SOCKET'), 1);
    assert.equal(b.count('AUTO_SERVER_OBS'), 1);
    assert.equal(b.messages.find(m => m.kind === 'AUTO_SERVER_MATCH').message, 'match=true target=42 actual=42');
    assert.equal(b.count('AUTO_OBSERVE_DONE'), 0, 'server match without a connected socket is insufficient');
    b.gameLogic.default.ServerMgr.socket.connected = true; b.tick();
    assert.equal(b.messages.find(m => m.kind === 'AUTO_SOCKET').message, 'connected=false');
    assert.equal(b.messages.filter(m => m.kind === 'AUTO_SOCKET').at(-1).message, 'connected=true');
    assert.equal(b.count('AUTO_OBSERVE_DONE'), 1);
    assert.equal(b.intervals[0].active, false, 'completed observer stops polling');
  });
  await test('nested player server name is preserved and can confirm the name fallback', () => {
    const b = boot(); ready(b); b.tick();
    b.gameModel.default.PlayerModel.playerInfo = { scData: { info: { serv_info: { sname: 'Realm 42' } } } };
    b.gameLogic.default.ServerMgr.socket.connected = true; b.tick();
    assert.ok(b.messages.some(m => m.kind === 'AUTO_SERVER_OBS' && m.message === 'actualId=unknown actualName=Realm 42'));
    assert.equal(b.count('AUTO_OBSERVE_DONE'), 1);
    assert.ok(b.timeouts.every(t => !t.active), 'all recovery timers are cleared');
    b.tick(); assert.equal(b.count('AUTO_OBSERVE_DONE'), 1);
  });
  await test('unchanged observations are de-duplicated and ID mismatch overrides equal names', () => {
    const b = boot(); ready(b); b.tick();
    b.gameModel.default.PlayerModel.playerInfo = { servid: 99, server_name: 'Realm 42' };
    b.tick(); b.tick(); b.tick();
    assert.equal(b.count('AUTO_SOCKET'), 1); assert.equal(b.count('AUTO_SERVER_OBS'), 1);
    assert.equal(b.count('AUTO_SERVER_MATCH'), 1);
    assert.ok(b.messages.some(m => m.kind === 'AUTO_SERVER_MATCH' && m.message === 'match=false target=42 actual=99'));
    assert.equal(b.count('AUTO_OBSERVE_DONE'), 0);
  });
  await test('server names retain letters and sanitize only line separators and pipe', () => {
    const b = boot(); const { model } = ready(b);
    model.serverData.serverlist[1].sname = 'Northern Realm\r\n|42'; b.tick();
    b.gameModel.default.PlayerModel.playerInfo = { server_name: 'Northern Realm\r\n|42' };
    b.tick();
    assert.ok(b.messages.some(m => m.kind === 'AUTO_SERVER_OBS' && m.message === 'actualId=unknown actualName=Northern Realm___42'));
  });
  await test('unavailable socket is not treated as connected', () => {
    const b = boot(); ready(b); b.tick();
    delete b.gameLogic.default.ServerMgr.socket.connected;
    b.gameModel.default.PlayerModel.playerInfo = { scData: { info: { servid: 42 } } };
    b.tick(); b.tick();
    assert.ok(b.messages.some(m => m.kind === 'AUTO_SOCKET' && m.message === 'unavailable'));
    assert.equal(b.count('AUTO_OBSERVE_DONE'), 0);
  });
  await test('realm timeout reflects current socket even after a late disconnect', () => {
    for (const connected of [true, false]) {
      const b = boot(); ready(b); b.tick();
      b.setScene('scenes_main');
      b.gameLogic.default.ServerMgr.socket.connected = true;
      b.gameModel.default.PlayerModel.playerInfo = { servid: 99 };
      b.tick(); b.gameLogic.default.ServerMgr.socket.connected = connected;
      b.runTimeout(60000);
      assert.equal(b.count('AUTO_OBSERVE_DONE'), 0);
      assert.equal(b.messages.find(m => m.kind === 'AUTO_TIMEOUT').message, connected ?
        'main connected; target server unverified' : 'submitted; connection or target server not confirmed');
    }
  });
  await test('actual server mismatch remains explicit and observation times out', () => {
    const b = boot(); ready(b); b.tick();
    b.setScene('scenes_main');
    b.gameLogic.default.ServerMgr.socket.connected = true;
    b.gameModel.default.PlayerModel.playerInfo = { servid: 99, server_name: 'Other Realm' };
    b.tick();
    assert.ok(b.messages.some(m => m.kind === 'AUTO_SERVER_MATCH' && m.message === 'match=false target=42 actual=99'));
    assert.equal(b.count('AUTO_OBSERVE_DONE'), 0);
    b.runTimeout(60000);
    assert.equal(b.count('AUTO_TIMEOUT'), 1);
    assert.equal(b.intervals[0].active, false);
  });
  await test('read-only getter errors are de-duplicated and do not disrupt recovery loop', () => {
    const b = boot(); ready(b); b.tick();
    Object.defineProperty(b.gameLogic.default.ServerMgr.socket, 'connected', { get() { throw new TypeError('private detail'); } });
    b.tick(); b.tick(); b.tick();
    assert.equal(b.count('AUTO_OBSERVE_ERROR'), 1);
    assert.equal(b.count('AUTO_FALLBACK_ERROR'), 0);
    assert.equal(b.intervals[0].active, true);
    assert.ok(!JSON.stringify(b.messages).includes('private detail'));
  });
  await test('timeout stops recovery with explicit pending status', () => {
    const b = boot(); const { model, calls } = ready(b); model.sdkuserdata = null;
    b.tick(); b.timeouts.find(t => t.ms === 60000).fn(); b.tick(10000);
    assert.equal(b.count('AUTO_TIMEOUT'), 1); assert.equal(calls.login, 0);
  });
  await test('script idempotency does not double-wrap XHR or emit duplicate READY', () => {
    const b = boot(); const open = b.XHR.prototype.open;
    vm.runInContext(script, b.context);
    assert.equal(b.XHR.prototype.open, open); assert.equal(b.count('AUTO_ENTRY_READY'), 1);
  });
  await test('original realm and explicit merge mapping confirm merged target without switching realms', () => {
    const b = boot(); const { calls } = ready(b); b.tick();
    b.gameLogic.default.ServerMgr.socket.connected = true;
    b.gameModel.default.PlayerModel.playerInfo = { scData: { info: {
      servid: 12, role_servid: '42', serv_info: { is_merged: 1, merge_list: [12, '42'] }
    } } };
    b.tick();
    assert.equal(calls.enter, 1);
    assert.equal(b.count('AUTO_OBSERVE_DONE'), 1);
    assert.ok(b.messages.some(m => m.kind === 'AUTO_OBSERVE_DONE' && m.message.includes('via=original-role-merge')));
    assert.ok(b.messages.some(m => m.kind === 'AUTO_SERVER_CONTEXT' && m.message.includes('role=42 merged=true mergeType=number mergeValue=1 truncated=false mergeIds=12,42')));
  });
  await test('merge membership alone or an unrelated original role cannot certify the target', () => {
    for (const [role, merged, ids] of [[undefined, true, [12,42]], [99, true, [12,42]],
      [42, false, [12,42]], [42, 'false', [12,42]], [42, true, [42]], [42, true, [12]]]) {
      const b = boot(); ready(b); b.tick(); b.gameLogic.default.ServerMgr.socket.connected = true;
      b.gameModel.default.PlayerModel.playerInfo = { servid: 12, role_servid: role,
        scData: { info: { serv_info: { is_merged: merged, merge_list: ids } } } };
      b.tick(); assert.equal(b.count('AUTO_OBSERVE_DONE'), 0);
      assert.ok(b.messages.some(m => m.kind === 'AUTO_SERVER_MATCH' && m.message.includes('match=false')));
    }
  });
  await test('merge context changes are observed even when the actual realm ID is unchanged', () => {
    const b = boot(); ready(b); b.tick(); b.gameLogic.default.ServerMgr.socket.connected = true;
    const info = { servid: 12, role_servid: 42, serv_info: { is_merged: true, merge_list: [12] } };
    b.gameModel.default.PlayerModel.playerInfo = { scData: { info } }; b.tick(); b.tick();
    assert.equal(b.count('AUTO_SERVER_CONTEXT'), 1); assert.equal(b.count('AUTO_OBSERVE_DONE'), 0);
    info.serv_info.merge_list.push(42); b.tick();
    assert.equal(b.count('AUTO_SERVER_CONTEXT'), 2); assert.equal(b.count('AUTO_SERVER_MATCH'), 2);
    assert.equal(b.count('AUTO_OBSERVE_DONE'), 1);
  });
  await test('oversize and malformed merge metadata remain bounded and do not certify a mismatch', () => {
    for (const ids of [[12,42,...Array(200).fill('invalid')], { 0:12, 1:42 }, ['12token=secret',42]]) {
      const b = boot(); ready(b); b.tick(); b.gameLogic.default.ServerMgr.socket.connected = true;
      b.gameModel.default.PlayerModel.playerInfo = { servid: 12, role_servid: 42,
        scData: { info: { serv_info: { is_merged: true, merge_list: ids } } } };
      b.tick(); assert.equal(b.count('AUTO_OBSERVE_DONE'), 0);
      assert.ok(!JSON.stringify(b.messages).includes('secret'));
      assert.ok(b.messages.find(m => m.kind === 'AUTO_SERVER_CONTEXT').message.length < 2500);
    }
  });
  await test('manager connected flag never substitutes for an unavailable real socket', () => {
    const b = boot(); ready(b); b.tick(); b.gameLogic.default.ServerMgr = { connected: true };
    b.gameModel.default.PlayerModel.playerInfo = { servid: 42 }; b.tick();
    assert.equal(b.count('AUTO_OBSERVE_DONE'), 0);
    assert.ok(b.messages.some(m => m.kind === 'AUTO_SOCKET' && m.message === 'unavailable'));
  });
  await test('actual diagnostic and recovery scripts capture the submitted realm before onLogin', () => {
    const b = boot();
    const diagnostic = source.match(/enum GameDiagnosticProbe \{\s*static let script = #"""\n([\s\S]*?)\n    """#/)[1];
    b.sandbox.document = {addEventListener() {}, querySelectorAll() { return []; }, readyState: 'complete'};
    b.sandbox.addEventListener = () => {};
    const proxy = {sendGetWebSocketUrl(options) { assert.equal(options.data.servid, 42); return 'original-result'; }};
    b.gameLogic.default.LoginProxy = proxy;
    vm.runInContext(diagnostic, b.context);
    const {model, calls} = ready(b, {onLogin() {
      calls.enter++;
      return proxy.sendGetWebSocketUrl({data: {servid: model.loginData.servid}});
    }});
    b.tick();
    assert.equal(calls.enter, 1);
    assert.equal(b.count('ENTER_SERVER_PARAM'), 1);
    assert.equal(b.messages.find(m => m.kind === 'ENTER_SERVER_PARAM').message, 'servid=42');
    assert.equal(b.count('AUTO_FALLBACK_ERROR'), 0);
  });
  await test('raw merge flag types remain distinguishable without leaking arbitrary strings', () => {
    for (const [value, expected] of [[undefined, 'undefined mergeValue=other'], [false, 'boolean mergeValue=false'],
      [0, 'number mergeValue=0'], ['false', 'string mergeValue=false'], ['token=private', 'string mergeValue=other']]) {
      const b = boot(); ready(b); b.tick();
      b.gameModel.default.PlayerModel.playerInfo = {servid: 99, role_servid: 99,
        scData: {info: {serv_info: {is_merged: value, merge_list: [11, 99]}}}};
      b.tick();
      const context = b.messages.find(m => m.kind === 'AUTO_SERVER_CONTEXT').message;
      assert.ok(context.includes('mergeType=' + expected));
      assert.ok(!context.includes('private'));
      assert.equal(b.count('AUTO_OBSERVE_DONE'), 0);
    }
  });
  await test('submitted recovery observes without reading any scene components or children', () => {
    const b = boot(); const { calls } = ready(b); b.tick();
    let reads = 0;
    b.sandbox.cc.director.getScene = () => ({ name: 'scenes_main',
      getComponent() { reads++; throw new Error('submitted component access'); },
      get children() { reads++; throw new Error('submitted children access'); }
    });
    b.tick(); b.tick();
    assert.equal(reads, 0);
    assert.equal(calls.enter, 1);
    assert.equal(b.count('AUTO_SCENE'), 1);
    assert.equal(b.count('AUTO_SOCKET'), 1);
    assert.equal(b.count('AUTO_FALLBACK_ERROR'), 0);
    assert.equal(b.count('AUTO_OBSERVE_DONE'), 0);
    b.runTimeout(60000);
    assert.equal(b.count('AUTO_TIMEOUT'), 1);
  });
  await test('pre-submit wide-tree search is bounded and resumes beyond the first tick', () => {
    const b = boot(); const { view, calls } = ready(b);
    const tree = searchTree(view);
    b.sandbox.cc.director.getScene = () => tree.root;
    b.tick();
    assert.equal(tree.counts.children, 255);
    assert.equal(tree.counts.components, 256);
    const first = { ...tree.counts };
    b.tick();
    assert.ok(tree.counts.children - first.children <= 256);
    assert.ok(tree.counts.components - first.components <= 256);
    assert.ok(tree.counts.maxIndex > first.maxIndex, 'resume rather than starve the later children');
    assert.equal(calls.enter, 0);
    assert.equal(b.count('AUTO_FALLBACK_ERROR'), 0);
  });
  await test('pre-submit sparse and null candidates consume the same bounded budget', () => {
    const b = boot(); const { view, calls } = ready(b);
    const tree = searchTree(view, { sparse: true });
    b.sandbox.cc.director.getScene = () => tree.root;
    b.tick();
    assert.equal(tree.counts.children, 255);
    assert.equal(tree.counts.components, 1);
    const first = tree.counts.children;
    b.tick();
    assert.ok(tree.counts.children - first <= 256);
    assert.ok(tree.counts.maxIndex > 254);
    assert.equal(calls.enter, 0);
  });
  await test('pre-submit depth-rejected candidates cannot bypass the per-tick budget', () => {
    const b = boot(); const { view, calls } = ready(b);
    const tree = searchTree(view, { depth: 8, loginIndex: 0 });
    b.sandbox.cc.director.getScene = () => tree.root;
    b.tick();
    assert.equal(tree.counts.children, 255);
    assert.equal(tree.counts.components, 9, 'only depths zero through eight inspect components');
    const first = tree.counts.children;
    b.tick();
    assert.ok(tree.counts.children - first <= 256);
    assert.equal(tree.counts.components, 9);
    assert.equal(calls.enter, 0);
  });
  await test('candidate 256 is eligible immediately and candidate 257 is found on a later tick', () => {
    for (const loginIndex of [254, 255]) {
      const b = boot(); const { view, calls } = ready(b);
      const tree = searchTree(view, { width: 1000, loginIndex });
      b.sandbox.cc.director.getScene = () => tree.root;
      b.tick();
      assert.equal(calls.enter, loginIndex === 254 ? 1 : 0);
      assert.equal(tree.counts.children, 255);
      assert.equal(tree.counts.components, 256);
      b.tick(); b.tick();
      assert.equal(calls.enter, 1);
      assert.equal(calls.server, 42);
      assert.equal(b.count('AUTO_FALLBACK_ERROR'), 0);
    }
  });
  await test('nested lookup advances across several ticks without exceeding the read budget', () => {
    const b = boot(); const { view, calls } = ready(b);
    const tree = searchTree(view, { width: 4096, loginIndex: 2048, depth: 7 });
    b.sandbox.cc.director.getScene = () => tree.root;
    let ticks = 0;
    while (!calls.enter && ticks < 12) {
      const before = { ...tree.counts };
      b.tick(); ticks++;
      assert.ok(tree.counts.children - before.children <= 256);
      assert.ok(tree.counts.components - before.components <= 256);
      assert.equal(b.count('AUTO_FALLBACK_ERROR'), 0);
    }
    assert.ok(ticks > 2, 'the login component is beyond several batches');
    assert.equal(calls.enter, 1);
    assert.equal(calls.server, 42);
    assert.equal(tree.counts.maxIndex, 2048);
    const after = { ...tree.counts };
    b.tick(); assert.deepEqual(tree.counts, after, 'submitted recovery no longer scans');
  });
  await test('recovery lookup preserves the depth-eight boundary', () => {
    for (const depth of [7, 8]) {
      const b = boot(); const { view, calls } = ready(b);
      const tree = searchTree(view, { width: 1, loginIndex: 0, depth });
      b.sandbox.cc.director.getScene = () => tree.root;
      b.tick(); b.tick();
      assert.equal(calls.enter, depth === 7 ? 1 : 0);
      assert.equal(b.count('AUTO_FALLBACK_ERROR'), 0);
    }
  });
  await test('completed search starts fresh when a login component appears later', () => {
    const b = boot(); const { view, calls } = ready(b);
    const tree = searchTree(view, { width: 1 });
    b.sandbox.cc.director.getScene = () => tree.root;
    b.tick(); assert.equal(calls.enter, 0);
    tree.setLoginIndex(0);
    b.tick(); assert.equal(calls.enter, 1);
  });
  await test('scene replacement abandons the pending search of the old scene', () => {
    const b = boot(); const { view, calls } = ready(b);
    const old = searchTree(view, { width: 1000, loginIndex: 255 });
    const replacement = searchTree(view, { width: 1, loginIndex: 0 });
    b.sandbox.cc.director.getScene = () => old.root;
    b.tick(); const reads = old.counts.children;
    b.sandbox.cc.director.getScene = () => replacement.root;
    b.tick();
    assert.equal(old.counts.children, reads);
    assert.equal(calls.enter, 1);
  });
  await test('missing scene clears the cursor before the same root becomes available again', () => {
    const b = boot(); const { view, calls } = ready(b);
    const tree = searchTree(view, { width: 1000, loginIndex: 255 });
    b.sandbox.cc.director.getScene = () => tree.root;
    b.tick(); assert.equal(calls.enter, 0);
    b.sandbox.cc.director.getScene = () => null;
    b.tick(); tree.setLoginIndex(0);
    b.sandbox.cc.director.getScene = () => tree.root;
    b.tick();
    assert.equal(calls.enter, 1);
    assert.equal(tree.counts.maxIndex, 254, 'restart at the current root rather than the old cursor');
  });
  await test('detached subtree cannot provide a stale login component on the next tick', () => {
    const b = boot(); const { view, calls } = ready(b);
    const old = searchTree(view, { width: 1000, loginIndex: 255 });
    const root = { name: 'scenes_login', children: [old.root] };
    b.sandbox.cc.director.getScene = () => root;
    b.tick(); assert.equal(calls.enter, 0);
    const reads = old.counts.children;
    root.children = [];
    b.tick();
    assert.equal(calls.enter, 0);
    assert.equal(old.counts.children, reads, 'never continue through the detached node');
    root.children = [{ getComponent() { return view; } }];
    b.tick(); assert.equal(calls.enter, 1);
  });
  await test('in-place child replacement validates the parent before touching a detached subtree', () => {
    const b = boot(); const { view, calls } = ready(b);
    const tree = searchTree(view, { width: 1000, loginIndex: 255 });
    const children = tree.root.children;
    let detached = false, staleReads = 0;
    Object.defineProperty(tree.root, 'children', { get() {
      if (detached) { staleReads++; throw new Error('detached children access'); }
      return children;
    } });
    const root = { name: 'scenes_login', children: [tree.root] };
    b.sandbox.cc.director.getScene = () => root;
    b.tick(); assert.equal(calls.enter, 0);
    const reads = tree.counts.children;
    root.children[0] = { getComponent() { return view; } };
    detached = true;
    b.tick();
    assert.equal(staleReads, 0, 'check the current parent edge before dereferencing its old child');
    assert.equal(tree.counts.children, reads);
    assert.equal(calls.enter, 1);
    assert.equal(b.count('AUTO_FALLBACK_ERROR'), 0);
  });
  await test('pending lookup restarts when its child list is replaced or changes length', () => {
    for (const replace of [true, false]) {
      const b = boot(); const { view, calls } = ready(b);
      const items = new Array(1000).fill(null);
      let reads = 0;
      const children = new Proxy(items, { get(target, key, receiver) {
        if (typeof key === 'string' && /^[0-9]+$/.test(key)) reads++;
        return Reflect.get(target, key, receiver);
      } });
      const root = { name: 'scenes_login', children };
      b.sandbox.cc.director.getScene = () => root;
      b.tick(); assert.equal(reads, 255); assert.equal(calls.enter, 0);
      const login = { getComponent() { return view; } };
      if (replace) {
        const replacement = items.slice(); replacement[0] = login;
        root.children = replacement;
      } else {
        items[0] = login; items.length = 1;
      }
      b.tick();
      assert.equal(calls.enter, 1);
      assert.equal(b.count('AUTO_FALLBACK_ERROR'), 0);
    }
  });
  await test('cyclic lookup stays bounded and readiness timeout stops all further tree access', () => {
    const b = boot(); const { calls } = ready(b);
    let reads = 0, checks = 0;
    const root = { name: 'scenes_login', getComponent() { checks++; return null; } };
    root.children = new Proxy(new Array(100000), { get(target, key, receiver) {
      if (typeof key === 'string' && /^[0-9]+$/.test(key)) {
        reads++;
        if (reads > 2048) throw new RangeError('fixture fuse: unbounded cyclic traversal');
        return root;
      }
      return Reflect.get(target, key, receiver);
    } });
    b.sandbox.cc.director.getScene = () => root;
    for (let i = 0; i < 3; i++) {
      const before = { reads, checks }; b.tick();
      assert.ok(reads - before.reads <= 256);
      assert.ok(checks - before.checks <= 256);
    }
    assert.equal(calls.enter, 0);
    assert.equal(b.count('AUTO_FALLBACK_ERROR'), 0);
    b.runTimeout(60000);
    const before = { reads, checks }; b.tick();
    assert.deepEqual({ reads, checks }, before);
    assert.equal(b.intervals[0].active, false);
  });
  await test('Swift wiring, version and event allowlist match v6 observation contract', () => {
    assert.ok(source.includes('static let diagnosticVersion = "autoreturn6"'));
    assert.ok(source.includes('Coordinator.gameURL(dpr: dpr, autoReturn: true)'));
    for (const event of ['AUTO_WAIT', 'AUTO_SDK_LOGIN', 'AUTO_SERVER_REFRESH', 'AUTO_TIMEOUT', 'AUTO_SCENE', 'XHR_DONE',
      'XHR_WATCH', 'AUTO_ENTER_HTTP', 'AUTO_SOCKET', 'AUTO_SERVER_OBS', 'AUTO_SERVER_CONTEXT', 'AUTO_SERVER_MATCH', 'AUTO_OBSERVE_ERROR', 'AUTO_OBSERVE_DONE']) {
      assert.ok(source.includes('"' + event + '"'), event + ' allowed in native telemetry');
    }
    assert.ok(source.includes('blr-diag6-'));
    assert.ok(source.includes('never read response, responseText, headers, or request credentials'));
    assert.ok(!script.includes("Object.defineProperty(proto, 'onreadystatechange'"));
    assert.ok(!script.includes('item.auto_entry = true'));
    assert.ok(!script.includes('view.m_sdkSuss = true'));
  });
  console.log('ALL_PASS', passed);
})().catch(error => { console.error(error); process.exitCode = 1; });
