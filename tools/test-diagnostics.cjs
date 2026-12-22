'use strict';
// Execute the actual injected source, not a reimplementation of the probe.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const test = require('node:test');
const source = fs.readFileSync(process.env.SOURCE_FILE || path.join(__dirname, '../BLRiOSClient/GameWebView.swift'), 'utf8');
const match = source.match(/enum GameDiagnosticProbe \{\s*static let script = #"""\n([\s\S]*?)\n    """#/);
assert.ok(match, 'document-start diagnostic probe must exist');
const script = match[1];

function fixture(options = {}) {
  const events = {}, documentEvents = {}, posts = [], intervals = [];
  const storage = new Map(options.stored ? [['blr_dpr', options.stored]] : []);
  const document = {
    readyState: 'loading', visibilityState: 'visible',
    addEventListener(name, callback) { documentEvents[name] = callback; },
    querySelectorAll() { return options.canvases || []; }
  };
  function WebSocket() { this.listeners = {}; }
  WebSocket.prototype.addEventListener = function (name, callback) { this.listeners[name] = callback; };
  Object.assign(WebSocket, {CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3});
  const c = {
    URL, Date, Math, Number, String, document, WebSocket,
    location: {href: options.url || 'http://game.example/index.html?blr_dpr=1&token=secret#private', pathname: '/index.html'},
    innerWidth: 400, innerHeight: 200, devicePixelRatio: 3,
    history: {pushState() { return 'push-result'; }, replaceState() { return 'replace-result'; }},
    addEventListener(name, callback) { events[name] = callback; },
    localStorage: {
      getItem(key) { if (options.storageThrows) throw new Error('storage denied'); return storage.get(key) || null; },
      setItem(key, value) { if (options.storageThrows) throw new Error('storage denied'); storage.set(key, value); }
    },
    webkit: {messageHandlers: {blr: {postMessage(value) { posts.push(value); }}}},
    setInterval(callback) { intervals.push(callback); }, setTimeout() {}
  };
  if (options.cocos) c.cc = options.cocos;
  if (options.require) c.__require = options.require;
  c.window = c;
  vm.createContext(c);
  vm.runInContext(script, c);
  return {c, events, documentEvents, posts, storage, intervals};
}

test('captures startup error and complete stack without URL query credentials', () => {
  const f = fixture();
  const stack = 'TypeError: undefined f.destroy\n at destroy (http://game.example/assets/main.js?token=secret:9:4)\n' + 'x'.repeat(3000);
  f.events.error({message: 'undefined f.destroy', error: {message: 'undefined f.destroy', stack}, filename: 'http://game.example/assets/main.js?token=secret', lineno: 9, colno: 4});
  const e = f.posts.at(-1);
  assert.equal(e.kind, 'JSERR'); assert.equal(e.line, 9); assert.equal(e.column, 4);
  assert.ok(e.stack.length > 3000); assert.ok(e.stack.includes('main.js'));
  assert.ok(!JSON.stringify(e).includes('secret')); assert.ok(!e.page.includes('?'));
});
test('promise rejection preserves error detail beyond old 44 character cutoff', () => {
  const f = fixture();
  const message = 'undefined is not an object (evaluating f.destroy) at settlement';
  f.events.unhandledrejection({reason: {message, stack: 'settle\nrelease\ndestroy'}});
  assert.equal(f.posts.at(-1).message, message);
  assert.equal(f.posts.at(-1).stack, 'settle\nrelease\ndestroy');
  assert.equal(f.posts.at(-1).kind, 'PREJ');
});
test('sampling distinguishes requested, stored and actual DPR with canvas CSS scale', () => {
  const f = fixture({stored: '1.25', canvases: [{width: 800, height: 400, getBoundingClientRect() { return {width: 400, height: 200}; }}]});
  const s = f.c.__blrSample();
  assert.equal(s.requested, '1'); assert.equal(s.stored, '1.25'); assert.equal(s.dpr, 3);
  assert.equal(s.canvases[0].scaleX, 2); assert.equal(s.canvases[0].width, 800);
});
test('sampling supports blocked storage, no canvas and missing Cocos', () => {
  const f = fixture({storageThrows: true});
  assert.equal(f.c.__blrSample().kind, 'SAMPLE');
  assert.equal(f.c.__blrSample().stored, '');
  assert.equal(f.c.__blrSample().canvases.length, 0);
});
test('samples Cocos-reported DPR and frame without creating graphics contexts', () => {
  const f = fixture({cocos: {view: {getDevicePixelRatio() { return 1.25; }, getFrameSize() { return {width: 800, height: 400}; }, getDesignResolutionSize() { return {width: 1280, height: 720}; }}}});
  assert.equal(f.c.__blrSample().cocos.dpr, 1.25);
  assert.equal(f.c.__blrSample().cocos.design.width, 1280);
  assert.ok(!script.includes('.getContext('));
});
test('resource and WebGL errors are observed without changing browser behavior', () => {
  const f = fixture();
  f.events.error({target: {tagName: 'IMG', src: 'https://game.example/texture.png?token=secret'}});
  assert.equal(f.posts.at(-1).kind, 'RESOURCE');
  let prevented = false;
  f.events.webglcontextlost({statusMessage: 'lost', preventDefault() { prevented = true; }});
  assert.equal(f.posts.at(-1).kind, 'WEBGL_LOST'); assert.equal(prevented, false);
});
test('probe is idempotent, does not inspect login keys or store error logs in localStorage', () => {
  const f = fixture(); const count = f.posts.length;
  vm.runInContext(script, f.c); assert.equal(f.posts.length, count);
  assert.ok(!script.includes('localStorage.setItem'));
  assert.ok(!script.includes("getItem('dev_check_pwd')"));
});
test('sensitive strings and URL userinfo are stripped while script paths survive', () => {
  const f = fixture();
  const s = f.c.__blrSafeText('token=secret password=hidden http://user:pass@game.example/main.js?a=secret#hidden');
  for (const value of ['secret', 'hidden', 'user:pass']) assert.ok(!s.includes(value));
  assert.ok(s.includes('game.example/main.js'));
});
test('DOMContentLoaded publishes a fresh sample rather than cached storage-only quality', () => {
  const f = fixture(); f.c.devicePixelRatio = 1.5; f.documentEvents.DOMContentLoaded();
  assert.equal(f.posts.at(-1).kind, 'SAMPLE'); assert.equal(f.posts.at(-1).dpr, 1.5);
});
test('DPR recovery script is preserved and executes URL priority through all recovery tiers', () => {
  const dprMatch = source.match(/let dprScript = WKUserScript\(\s*source: ("[^\n]+"),/);
  assert.ok(dprMatch); const dpr = JSON.parse(dprMatch[1]);
  for (const value of ['1.5', '1.25', '1']) {
    const f = fixture({stored: '1.5', url: 'http://game.example/index.html?blr_dpr=' + value});
    vm.runInContext(dpr, f.c);
    assert.equal(f.c.devicePixelRatio, Number(value)); assert.equal(f.storage.get('blr_dpr'), value);
  }
});
test('recovery DPR never increases a persisted lower rendering scale', () => {
  const match = source.match(/let dprScript = WKUserScript\(\s*source: ("[^\n]+"),/);
  assert.ok(match); const dpr = JSON.parse(match[1]);
  for (const [stored, requested, expected] of [
    ['1.25', '1.5', 1.25], ['1', '1.5', 1], ['1.5', '1.25', 1.25], ['0.75', '1', 0.75]
  ]) {
    const f = fixture({ stored, url: 'http://game.example/index.html?blr_dpr=' + requested });
    vm.runInContext(dpr, f.c);
    assert.equal(f.c.devicePixelRatio, expected);
    assert.equal(f.storage.get('blr_dpr'), String(expected));
  }
});
test('DPR URL cap survives blocked storage and rejects malformed scale values', () => {
  const match = source.match(/let dprScript = WKUserScript\(\s*source: ("[^\n]+"),/);
  const dpr = JSON.parse(match[1]);
  const blocked = fixture({ storageThrows: true, url: 'http://game.example/?blr_dpr=1.25' });
  vm.runInContext(dpr, blocked.c); assert.equal(blocked.c.devicePixelRatio, 1.25);
  for (const value of ['-1', '0', 'NaN', 'Infinity', '1.2oops', '5']) {
    const f = fixture({ stored: '1', url: 'http://game.example/?blr_dpr=' + value });
    vm.runInContext(dpr, f.c); assert.equal(f.c.devicePixelRatio, 1);
  }
  const invalid = fixture({ stored: 'Infinity', url: 'http://game.example/' });
  vm.runInContext(dpr, invalid.c); assert.equal(invalid.c.devicePixelRatio, 3);
});
test('native recovery tracks measured DPR independently of sample invalidation', () => {
  assert.ok(source.includes('private(set) var recoveryDPRCeiling: Double?'));
  assert.ok(source.includes('recoveryDPRCeiling = min(recoveryDPRCeiling ?? value, value)'));
  assert.ok(source.includes('ceiling: Telemetry.shared.recoveryDPRCeiling'));
  assert.ok(source.includes('let selected = min(tier, ceiling)'));
  const invalidate = source.slice(source.indexOf('func invalidateSample'), source.indexOf('func receive'));
  assert.ok(!invalidate.includes('recoveryDPRCeiling = nil'));
});
test('existing navigation and WebSocket observers retain behavior without storing raw URLs', () => {
  const spyMatch = source.match(/let spyScript = WKUserScript\(\s*source: """\n([\s\S]*?)\n            """,/);
  assert.ok(spyMatch); const f = fixture(); vm.runInContext(spyMatch[1], f.c);
  assert.equal(f.c.history.pushState({}, '', '/route?token=secret'), 'push-result');
  assert.ok(!f.posts.at(-1).includes('secret'));
  const socket = new f.c.WebSocket('wss://game.example/socket?token=secret');
  socket.listeners.close({code: 1006});
  assert.ok(f.posts.at(-1).includes('WS c=1006'));
  assert.equal(f.c.WebSocket.OPEN, 1);
});
test('uninitialized Cocos DPR is ineligible, then becomes eligible only with positive dimensions', () => {
  let initialized = false;
  const f = fixture({cocos: {view: {
    getDevicePixelRatio() { return initialized ? 1.25 : 1; },
    getFrameSize() { return initialized ? {width: 390, height: 844} : {width: 0, height: 0}; },
    getDesignResolutionSize() { return initialized ? {width: 750, height: 1334} : {width: 0, height: 0}; }
  }}});
  assert.equal(f.c.__blrSample().cocos.eligibleDPR, null);
  initialized = true;
  assert.equal(f.c.__blrSample().cocos.eligibleDPR, 1.25);
  assert.ok(source.includes('let dpr = cocos["eligibleDPR"] as? NSNumber'));
  assert.ok(!source.includes('let dpr = cocos["dpr"] as? NSNumber'));
});
test('invalid Cocos dimensions and rendering scale never become recovery limits', () => {
  for (const value of [0, -1, NaN, Infinity, '390', null]) {
    const f = fixture({cocos: {view: {
      getDevicePixelRatio() { return 1; },
      getFrameSize() { return {width: value, height: 844}; },
      getDesignResolutionSize() { return {width: 750, height: 1334}; }
    }}});
    assert.equal(f.c.__blrSample().cocos.eligibleDPR, null);
  }
  for (const value of [0, -1, NaN, Infinity, 5, '1']) {
    const f = fixture({cocos: {view: {
      getDevicePixelRatio() { return value; },
      getFrameSize() { return {width: 390, height: 844}; },
      getDesignResolutionSize() { return {width: 750, height: 1334}; }
    }}});
    assert.equal(f.c.__blrSample().cocos.eligibleDPR, null);
  }
});
test('cold start observes selected, outgoing and actual realms without requesting login', () => {
  let sceneName = 'scenes_login', requests = 0;
  const login = {loginData: {servid: 9101}};
  const player = {scData: {info: {servid: 9001, role_servid: 9001, serv_info: {is_merged: false, merge_list: [11, 9001]}}}};
  const proxy = {sendGetWebSocketUrl(options) { requests++; assert.equal(this, proxy); return options; }};
  const logic = {default: {LoginProxy: proxy, ServerMgr: {socket: {connected: true}}}};
  const f = fixture({url: 'http://game.example/index.html',
    cocos: {director: {getScene() { return {name: sceneName, getComponent() { return sceneName === 'scenes_login' ? {m_login: login} : null; }}; }}},
    require(name) { return name === 'GameLogic' ? logic : {default: {PlayerModel: {playerInfo: player}}}; }
  });
  assert.equal(f.c.__blrSample().realm.selected, '9101');
  assert.equal(requests, 0, 'observation never initiates authentication or entry');
  const data = {servid: 9101};
  for (const key of ['uid', 'code', 'token', 'deviceInfo']) Object.defineProperty(data, key, {get() { throw new Error('credential read'); }});
  const options = {data, onSuccess() {}, onFail() {}};
  assert.equal(proxy.sendGetWebSocketUrl(options), options);
  assert.equal(requests, 1);
  sceneName = 'scenes_main';
  const realm = f.c.__blrSample().realm;
  assert.equal(realm.selected, '9101'); assert.equal(realm.requested, '9101');
  assert.equal(realm.actual, '9001'); assert.equal(realm.role, '9001');
  assert.equal(realm.recovery, false); assert.equal(realm.connected, true);
  assert.equal(realm.mergeType, 'boolean'); assert.equal(realm.mergeValue, 'false');
  assert.deepEqual(Array.from(realm.mergeIds), ['11', '9001']);
  assert.equal(f.posts.filter(p => p.kind === 'ENTER_SERVER_PARAM').length, 1);
});
test('entry observer preserves this, all arguments, return values, callbacks and thrown errors', () => {
  let argsSeen, thisSeen;
  const marker = {}, failure = new Error('original failure');
  const proxy = {sendGetWebSocketUrl(...args) { thisSeen = this; argsSeen = args; if (args[1] === failure) throw failure; return marker; }};
  const f = fixture({require() { return {default: {LoginProxy: proxy}}; }});
  f.c.__blrInstallEnterProbe(); const wrapped = proxy.sendGetWebSocketUrl;
  f.c.__blrInstallEnterProbe(); assert.equal(proxy.sendGetWebSocketUrl, wrapped);
  const owner = {}, options = {data: {servid: -1}}, extra = {};
  assert.equal(wrapped.call(owner, options, extra), marker);
  assert.equal(thisSeen, owner); assert.equal(argsSeen[0], options); assert.equal(argsSeen[1], extra);
  assert.throws(() => wrapped.call(owner, options, failure), error => error === failure);
  const broken = {}; Object.defineProperty(broken, 'data', {get() { throw new Error('private'); }});
  assert.equal(wrapped.call(owner, broken), marker, 'probe getter errors do not block the original method');
  for (let i = 0; i < 30; i++) wrapped.call(owner, options);
  assert.equal(f.posts.filter(p => p.kind === 'ENTER_SERVER_PARAM').length, 10);
  assert.ok(!JSON.stringify(f.posts).includes('private'));
});
test('realm metadata is bounded, sanitizes arbitrary strings and never reads role identity', () => {
  const info = {servid: 9001, role_servid: 9001, serv_info: {is_merged: 'private-identity', merge_list: [9001, 'token=secret', ...Array(200).fill(11)]}};
  const player = {scData: {info}};
  for (const key of ['rid', 'name', 'uid', 'token']) Object.defineProperty(player, key, {get() { throw new Error('must not read identity'); }});
  const f = fixture({require(name) { return name === 'GameLogic' ? {default: {ServerMgr: {socket: {connected: true}}}} : {default: {PlayerModel: {playerInfo: player}}}; }});
  const realm = f.c.__blrSample().realm;
  assert.equal(realm.mergeType, 'string'); assert.equal(realm.mergeValue, 'other');
  assert.equal(realm.mergeTruncated, true); assert.ok(realm.mergeIds.length <= 128);
  assert.ok(!JSON.stringify(realm).includes('secret')); assert.ok(!JSON.stringify(realm).includes('private-identity'));
  for (const [value, type, expected] of [[undefined, 'undefined', 'other'], [null, 'null', 'other'], [0, 'number', '0'], ['1', 'string', '1'], [true, 'boolean', 'true']]) {
    info.serv_info.is_merged = value;
    const r = f.c.__blrSample().realm;
    assert.equal(r.mergeType, type); assert.equal(r.mergeValue, expected);
  }
});
test('renderer byte counters are optional, isolated and sampled afresh', () => {
  const stats = {tex: 134217728, vb: 0, ib: 512, extra: 'omit'};
  const f = fixture({cocos: {renderer: {device: {_stats: stats}}, assetManager: {assets: {count: 42}}}});
  const read = () => f.c.__blrSample().resources;
  assert.deepEqual({...read()}, {assets: 42, textureStat: 134217728, vertexBytes: 0, indexBytes: 512});
  stats.tex = 1024; assert.equal(read().textureStat, 1024);
  for (const invalid of [null, NaN, Infinity, -1, 1.5, '123', 2 ** 53]) {
    stats.tex = invalid; assert.equal(read().textureStat, undefined);
  }
  Object.defineProperty(stats, 'tex', {get() { throw Error('disposed'); }});
  assert.equal(read().indexBytes, 512);
  Object.defineProperty(f.c.cc, 'renderer', {get() { throw Error('not ready'); }});
  assert.deepEqual({...read()}, {assets: 42});
});
test('resource observation reads counts only, with no cache mutation or enumeration', () => {
  const cache = new Proxy({count: 123}, {
    get(target, key) { assert.equal(key, 'count'); return target.count; },
    ownKeys() { throw new Error('cache must not be enumerated'); },
    set() { throw new Error('cache must not be mutated'); }
  });
  const f = fixture({cocos: {assetManager: {assets: cache, files: {count: 12}, parsed: {count: 3}}}});
  const r = f.c.__blrSample().resources;
  assert.equal(r.assets, 123); assert.equal(r.files, 12); assert.equal(r.parsed, 3);
  for (const invalid of [-1, Infinity, '123', 10000001]) {
    f.c.cc.assetManager.files.count = invalid;
    assert.equal(f.c.__blrSample().resources.files, undefined);
  }
});
test('module/getter failure and cyclic scene traversal do not prevent sampling', () => {
  const cyclic = {name: 'scenes_login'}; cyclic.children = [cyclic];
  const f = fixture({cocos: {director: {getScene() { return cyclic; }}}, require() { throw new Error('private'); }});
  const sample = f.c.__blrSample();
  assert.equal(sample.kind, 'SAMPLE'); assert.equal(sample.realm.error, 'unavailable');
  assert.ok(!JSON.stringify(sample).includes('private'));
  assert.equal(f.c.__blrSample().kind, 'SAMPLE');
});
function sceneTraversalFixture({depth = 0, width = 100000, missing = false, targetIndex = -1} = {}) {
  const metrics = {childReads: 0, componentCalls: 0};
  const login = {m_login: {loginData: {servid: 9101}}};
  const leaf = {
    getComponent() { metrics.componentCalls++; return null; },
    children: []
  };
  const target = {getComponent() { metrics.componentCalls++; return login; }};
  const children = new Proxy({length: width}, {
    get(value, key) {
      if (key === 'length') return value.length;
      if (/^[0-9]+$/.test(String(key))) {
        metrics.childReads++;
        if (Number(key) === targetIndex) return target;
        return missing ? null : leaf;
      }
      return value[key];
    },
    set() { throw new Error('sampling must not mutate scene children'); }
  });
  let scene = {
    name: 'scenes_login',
    getComponent() { metrics.componentCalls++; return null; },
    children
  };
  for (let i = 0; i < depth; i++) {
    scene = {name: 'scenes_login', getComponent() { metrics.componentCalls++; return null; }, children: [scene]};
  }
  return {...fixture({cocos: {director: {getScene() { return scene; }}}}), metrics};
}

test('scene budget bounds ordinary wide trees at 256 examined candidates', () => {
  const f = sceneTraversalFixture();
  assert.equal(f.c.__blrSample().kind, 'SAMPLE');
  assert.equal(f.metrics.childReads, 255);
  assert.equal(f.metrics.componentCalls, 256);
});
test('scene budget charges children rejected by the depth limit', () => {
  for (const width of [1000, 100000]) {
    const f = sceneTraversalFixture({depth: 8, width});
    assert.equal(f.c.__blrSample().kind, 'SAMPLE');
    assert.equal(f.metrics.childReads, 247, 'depth-rejected children still consume the remaining budget');
    assert.equal(f.metrics.componentCalls, 9, 'components below depth 8 must not be inspected');
  }
});
test('scene budget charges null and sparse children instead of scanning their full width', () => {
  for (const width of [1000, 100000]) {
    const f = sceneTraversalFixture({missing: true, width});
    assert.equal(f.c.__blrSample().kind, 'SAMPLE');
    assert.equal(f.metrics.childReads, 255, 'null candidates must consume budget');
    assert.equal(f.metrics.componentCalls, 1);
  }
});
test('scene traversal still finds login at depth 8 but never inspects depth 9', () => {
  const allowed = sceneTraversalFixture({depth: 7, targetIndex: 0});
  assert.equal(allowed.c.__blrSample().realm.selected, '9101');
  assert.equal(allowed.metrics.childReads, 1);
  assert.equal(allowed.metrics.componentCalls, 9);
  const rejected = sceneTraversalFixture({depth: 8, targetIndex: 0});
  assert.equal(rejected.c.__blrSample().realm.selected, 'unknown');
  assert.equal(rejected.metrics.componentCalls, 9);
  assert.equal(rejected.metrics.childReads, 247);
});
test('scene budget includes the final permitted candidate and resets for each sample', () => {
  const allowed = sceneTraversalFixture({targetIndex: 254});
  assert.equal(allowed.c.__blrSample().realm.selected, '9101');
  assert.equal(allowed.metrics.componentCalls, 256);
  assert.equal(allowed.c.__blrSample().realm.selected, '9101');
  assert.equal(allowed.metrics.componentCalls, 512);
  const rejected = sceneTraversalFixture({targetIndex: 255});
  assert.equal(rejected.c.__blrSample().realm.selected, 'unknown');
  assert.equal(rejected.metrics.childReads, 255);
});
test('empty scene children preserve a valid sample with no child accesses', () => {
  const f = sceneTraversalFixture({width: 0});
  const sample = f.c.__blrSample();
  assert.equal(sample.kind, 'SAMPLE');
  assert.equal(sample.realm.selected, 'unknown');
  assert.equal(f.metrics.childReads, 0);
  assert.equal(f.metrics.componentCalls, 1);
});
test('cyclic scene references consume bounded work and still allow sampling', () => {
  const metrics = {childReads: 0, componentCalls: 0};
  const cyclic = {getComponent() { metrics.componentCalls++; return null; }};
  cyclic.children = new Proxy([cyclic], {
    get(children, key) {
      if (key === '0') metrics.childReads++;
      return children[key];
    }
  });
  const f = fixture({cocos: {director: {getScene() { return cyclic; }}}});
  assert.equal(f.c.__blrSample().kind, 'SAMPLE');
  assert.equal(metrics.childReads, 9);
  assert.equal(metrics.componentCalls, 9);
});

test('native baseline is account scoped and never treated as proof of character identity', () => {
  assert.ok(source.includes('Telemetry.shared.beginGameSession()'));
  assert.ok(!source.includes('accountScope'));
  const reset = source.slice(source.indexOf('func beginGameSession'), source.indexOf('private func observeRealm'));
  assert.ok(reset.includes('invalidateSample()'));
  assert.ok(reset.includes('currentWebView = nil'));
  assert.ok(source.includes('realmBaseline = nil'));
  assert.ok(source.includes('realmBaseline == nil, !isRecovery'));
  assert.ok(source.includes('scene == "scenes_main"'));
  assert.ok(source.includes('identity=unverified'));
  assert.ok(source.includes('"realm", "resources"'));
  assert.ok(source.includes('"secondsSinceMemoryWarning"'));
  assert.ok(source.includes('"pressureCount": pressureCount'));
});
test('Swift wiring removes late error listeners and storage-only polling', () => {
  assert.ok(source.includes('source: GameDiagnosticProbe.script, injectionTime: .atDocumentStart, forMainFrameOnly: false'));
  assert.ok(!source.includes("getItem('blr_last_error')"));
  assert.ok(source.includes('expectedGeneration == self.generation'));
  assert.ok(source.includes('lastSample\": lastSample'));
  assert.ok(source.includes('func exportLogs'));
  assert.equal((source.match(/window.addEventListener\('unhandledrejection'/g) || []).length, 1);
});
