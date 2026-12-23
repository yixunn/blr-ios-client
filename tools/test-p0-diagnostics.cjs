#!/usr/bin/env node
'use strict';
// Run only the Swift-embedded diagnostic probe. Native record wiring is checked
// as source, not as a substitute for an iOS build or an exported device log.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createHash } = require('node:crypto');
const hash = s => createHash('sha256').update(s, 'utf8').digest('hex');
const originalHash = 'd934ef50aed802d291cbfffdc54b7a35df2d00be40cd0debb3a14d83a8139b74';
const canary = 'QA_PRIVATE_MARKER_712';
const throwing = () => { throw new Error(canary); };
const plain = value => JSON.parse(JSON.stringify(value));
const keys = obj => Object.keys(obj).sort();

function script(swift, name = 'GameDiagnosticProbe') {
  const header = `enum ${name} {\n    static let script = #"""\n`;
  const i = swift.indexOf(header), end = swift.indexOf('\n    """#', i);
  assert.ok(i !== -1 && swift.lastIndexOf(header) === i && end > i + header.length);
  const raw = swift.slice(i + header.length, end);
  assert.doesNotMatch(raw, /^(?!    |$)/m);
  assert.ok(!raw.includes('\\#') && !raw.includes('"""#'));
  return raw.replace(/^    /gm, '');
}

function engine(stats = { tex: 64, vb: 8, ib: 4 }) {
  const scene = { name: 'qa_scene', children: [] };
  return { director: { getScene: () => scene }, renderer: { device: { _stats: stats } },
    assetManager: { assets: { count: 5 }, files: { count: 6 }, parsed: { count: 7 } } };
}

function fixture(js, cc, start = 1700000000000, subframe = false) {
  let now = start, contexts = 0, timers = 0, output = 0, identity = 0;
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }
  const posts = [], events = [], documentEvents = [];
  const timer = () => { timers++; };
  const canvas = { width: 200, height: 100, getBoundingClientRect: () => ({ width: 100, height: 50 }),
    getContext() { contexts++; return {}; } };
  const document = { visibilityState: 'visible', readyState: 'loading',
    addEventListener(name, cb) { documentEvents.push([name, cb]); },
    querySelectorAll: () => [canvas], createElement() { contexts++; return canvas; } };
  const player = { scData: { info: { serv_info: { is_merged: canary } } } };
  for (const key of ['uid', 'name', 'token', 'rid']) {
    Object.defineProperty(player, key, { get() { identity++; return canary; } });
  }
  const c = { URL, Date: Clock, performance: { now: () => now - start }, cc, document,
    location: { href: `https://qa.invalid/index.html?token=${canary}#${canary}` },
    innerWidth: 100, innerHeight: 50, devicePixelRatio: 2,
    addEventListener(name, cb) { events.push([name, cb]); },
    __require(name) { return name === 'GameModel' ? { default: { PlayerModel: { playerInfo: player } } } : {}; },
    webkit: { messageHandlers: { blr: { postMessage(value) { posts.push(plain(value)); } } } },
    console: new Proxy({}, { get: () => () => { output++; } }),
    localStorage: { getItem: () => null }, setTimeout: timer, setInterval: timer, requestAnimationFrame: timer };
  c.window = c;
  c.top = subframe ? {} : c;
  vm.createContext(c);
  function safe() {
    assert.deepEqual([contexts, timers, output, identity], [0, 0, 0, 0]);
    assert.ok(!JSON.stringify(posts).includes(canary), 'sensitive bridge value');
  }
  function inject() { vm.runInContext(js, c, { timeout: 2000 }); safe(); }
  inject();
  function read(ms = 3000) {
    now += ms;
    const value = c.__blrSample();
    safe();
    assert.ok(!JSON.stringify(value).includes(canary), 'sensitive sample value');
    assert.equal(value.kind, 'SAMPLE');
    assert.equal(value.docID, posts[0].docID);
    return plain(value);
  }
  return { c, read, inject, safe, events, documentEvents, posts };
}

function negative(base) {
  assert.equal(hash(base), originalHash);
  assert.match(base, /static let diagnosticVersion = "autoreturn6"/);
  assert.ok(!base.includes('"buildID"') && !base.includes('"probe"'));
  assert.ok(base.includes('"blr-diag6-'));
  const js = script(base), cc = engine({ vb: 0, ib: 512 });
  const f = fixture(js, cc);
  const absent = f.read();
  assert.equal(absent.probe, undefined);
  assert.equal(absent.resources.vertexBytes, 0);
  assert.ok(!('textureStat' in absent.resources));
  Object.defineProperty(cc.renderer.device._stats, 'tex', { get: throwing });
  const broken = f.read();
  assert.deepEqual(broken.resources, absent.resources);
  assert.equal(broken.probe, undefined);
  cc.assetManager = { _files: { count: 12 }, _parsed: { count: 3 } };
  delete cc.renderer;
  assert.deepEqual(f.read().resources, {});
  return 'autoreturn6; no buildID/probe; missing tex and throwing tex indistinguishable; private caches omitted';
}

function nativeWiring(base, candidate) {
  assert.match(candidate, /static let diagnosticVersion = "diag7-p0"/);
  const buildID = /static let buildID = "(p0-[a-f0-9]{16})"/.exec(candidate)?.[1];
  assert.ok(buildID && !candidate.includes('"blr-diag6-'));
  assert.ok(candidate.includes('appendingPathComponent("blr-diag7-'));
  const record = /let record: \[String: Any\] = \[([\s\S]*?)\]\s*guard var data = try\? JSONSerialization.data\(withJSONObject: record/.exec(candidate)?.[1];
  assert.ok(record && record.includes('"version": Self.diagnosticVersion') && record.includes('"buildID": Self.buildID'));
  assert.ok(record.includes('"detail": clean(detail)') && record.includes('"timeMs":'));
  const fields = text => JSON.parse(/let fields = (\[[^\]]+\])/.exec(text)[1]);
  assert.deepEqual(fields(candidate).sort(), [...fields(base), 'probe'].sort());
  assert.ok(candidate.includes('var detail = packet.filter { fields.contains($0.key) }'));
  assert.ok(candidate.includes('data.count > 65536'));
  assert.match(candidate, /if kind == "SAMPLE", mainFrame \{[^{}]*?packet\["docID"\][^\n]*?== doc else \{ return \}\s+lastSample = detail[\s\S]*?persist\(kind, detail: detail\)/);
  assert.match(candidate, /if kind == "PAGE", mainFrame \{\s*sampleDocumentID = packet\["docID"\] as\? String\s*lastSample = \[:\]/);
  assert.match(candidate, /generation \+= 1\s*sampleDocumentID = nil\s*lastSample = \[:\]/);
  assert.match(candidate, /Telemetry.shared.recordKill\(\)\s*Telemetry.shared.detach\(webView\)/);
  assert.ok(candidate.includes('expectedGeneration == self.generation'));
  assert.ok(candidate.includes('source: GameDiagnosticProbe.script, injectionTime: .atDocumentStart, forMainFrameOnly: false'));
  assert.deepEqual(candidate.match(/Timer\.scheduledTimer[^\n]*/g), base.match(/Timer\.scheduledTimer[^\n]*/g));
  assert.equal(hash(script(candidate, 'GameAutoReturn')), hash(script(base, 'GameAutoReturn')));
  return buildID;
}

// Swift source checks only: establish removal before authorization, one narrow
// reinsertion path, and closed nested field lists before the native log sink.
function nativePrivacy(candidate) {
  const section = (start, end) => {
    const i = candidate.indexOf(start), j = candidate.indexOf(end, i);
    assert.ok(i >= 0 && i === candidate.lastIndexOf(start) && j > i);
    return candidate.slice(i, j).replace(/\/\/[^\n]*/g, '').replace(/\s+/g, ' ');
  };
  const receive = section('func receive(_ packet:', 'private func persist(');
  const guard = 'var detail = packet.filter { fields.contains($0.key) } let rawProbe = detail.removeValue(forKey: "probe") ' +
    'if mainFrame, kind == "SAMPLE", let doc = sampleDocumentID, !doc.isEmpty, ' +
    '(packet["docID"] as? String) == doc, let probe = Self.sanitizedProbe(rawProbe) { detail["probe"] = probe }';
  assert.ok(receive.includes(guard));
  assert.equal(receive.match(/"probe"/g)?.length, 3); // fields, removal, guarded insertion
  assert.equal(receive.match(/rawProbe/g)?.length, 2);
  assert.ok(receive.indexOf(guard) < receive.indexOf('JSONSerialization.data(withJSONObject: detail)'));
  assert.ok(receive.indexOf(guard) < receive.indexOf('lastSample = detail'));
  assert.ok(!receive.includes('detail: packet'));
  const filter = section('private static func sanitizedProbe(', 'func receive(_ packet:');
  for (const required of [
    '(input["revision"] as? String) == "p0-1"', '(input["statSource"] as? String) == "cc.renderer.device._stats"',
    'return options.first { $0 == text }', 'CFGetTypeID(number) != CFBooleanGetTypeID()',
    'n.isFinite, abs(n) <= 9007199254740991, signed || n >= 0', 'return Int64(exactly: n)',
    'let statStates = ["ok", "no_cc", "no_renderer", "no_device", "no_stats", "missing", "invalid", "error"]',
    'let flowStates = ["ok", "baseline", "reset", "unavailable"]',
    'let eventStates = flowStates + ["unsupported", "replaced", "reentrant", "inconsistent"]',
    'for key in ["tex", "vb", "ib"] { stats[key] = allowedState(sourceStats[key], statStates) }',
    'if let state = allowedState(sourceFlow["state"], flowStates) { flow["state"] = state }',
    'flow["elapsedMs"] = NSNull()', 'safeInteger(sourceFlow["elapsedMs"]), ms > 0, ms <= 6500',
    'for key in ["assets", "files", "parsed", "textureStat", "vertexBytes", "indexBytes"] { delta[key] = safeInteger(values[key], signed: true) }',
    'for key in ["assetsState", "textureState"] { if let state = allowedState(values[key], eventStates) { events[key] = state } }',
    'for key in ["assetsAdded", "assetsRemoved", "textureDataCalls", "textureImageCalls", "textureDestroyCalls"] { if let count = safeInteger(values[key]) { events[key] = count } }',
    'flow["delta"] = delta', 'flow["events"] = events',
    'return ["revision": "p0-1", "statSource": "cc.renderer.device._stats", "stats": stats, "flow": flow]'
  ]) assert.ok(filter.includes(required));
  assert.doesNotMatch(filter, /return (?:input|raw|sourceStats|sourceFlow|values)\b|\] = (?:input|raw|sourceStats|sourceFlow|values)\b/);
}

function checkProbe(packet) {
  assert.deepEqual(keys(packet.probe), ['flow', 'revision', 'statSource', 'stats']);
  const p = packet.probe;
  assert.equal(p.revision, 'p0-1');
  assert.equal(p.statSource, 'cc.renderer.device._stats');
  assert.deepEqual(keys(p.stats), ['ib', 'tex', 'vb']);
  assert.deepEqual(keys(p.flow), ['delta', 'elapsedMs', 'events', 'state']);
  assert.equal(typeof p.flow.events.assetsState, 'string');
  assert.equal(typeof p.flow.events.textureState, 'string');
  return p;
}

function statsTests(js) {
  for (const [cc, reason] of [[undefined, 'no_cc'], [{}, 'no_renderer'], [{ renderer: {} }, 'no_device'],
    [{ renderer: { device: {} } }, 'no_stats'], [engine({}), 'missing']]) {
    const p = fixture(js, cc).read();
    assert.deepEqual(checkProbe(p).stats, { tex: reason, vb: reason, ib: reason });
    assert.ok(!('textureStat' in p.resources) && !('vertexBytes' in p.resources) && !('indexBytes' in p.resources));
  }
  const stats = { tex: 0, vb: 0, ib: 0, extra: canary };
  const f = fixture(js, engine(stats)), first = f.read();
  assert.deepEqual(checkProbe(first).stats, { tex: 'ok', vb: 'ok', ib: 'ok' });
  assert.deepEqual(first.resources, { assets: 5, files: 6, parsed: 7, textureStat: 0, vertexBytes: 0, indexBytes: 0 });
  for (const value of [null, NaN, Infinity, -1, 1.5, '0', canary, 2 ** 53]) {
    stats.tex = value;
    const p = f.read();
    assert.deepEqual(p.probe.stats, { tex: 'invalid', vb: 'ok', ib: 'ok' });
    assert.ok(!('textureStat' in p.resources));
  }
  for (const [key, label] of [['tex', 'textureStat'], ['vb', 'vertexBytes'], ['ib', 'indexBytes']]) {
    const cc = engine();
    Object.defineProperty(cc.renderer.device._stats, key, { get: throwing });
    const p = fixture(js, cc).read();
    assert.deepEqual(p.probe.stats, { tex: 'ok', vb: 'ok', ib: 'ok', [key]: 'error' });
    const expected = { assets: 5, files: 6, parsed: 7, textureStat: 64, vertexBytes: 8, indexBytes: 4 };
    delete expected[label];
    assert.deepEqual(p.resources, expected);
  }
  for (const key of ['cc', 'renderer', 'device', '_stats']) {
    const cc = engine(), f = fixture(js, cc);
    const target = { cc: f.c, renderer: cc, device: cc.renderer, _stats: cc.renderer.device }[key];
    // Define the global getter inside the document, not on Node's context proxy.
    if (key === 'cc') {
      vm.runInContext(`Object.defineProperty(window, 'cc', {get() { throw Error('${canary}'); }})`, f.c);
    } else Object.defineProperty(target, key, { get: throwing });
    const p = f.read();
    assert.deepEqual(p.probe.stats, { tex: 'error', vb: 'error', ib: 'error' });
    if (key !== 'cc') assert.equal(p.resources.assets, 5);
  }
}

function caches(js) {
  const cc = engine(), manager = cc.assetManager = { assets: { count: 0 }, _files: { count: 12 }, _parsed: { count: 3 } };
  const f = fixture(js, cc);
  const first = f.read();
  assert.deepEqual([first.resources.assets, first.resources.files, first.resources.parsed], [0, 12, 3]);
  manager._files.count++; manager._parsed.count--;
  const delta = f.read().probe.flow.delta;
  assert.deepEqual([delta.files, delta.parsed], [1, -1]);
  let privateReads = 0;
  for (const key of ['files', 'parsed']) {
    manager[key] = { count: 0 };
    Object.defineProperty(manager, '_' + key, { get() { privateReads++; return throwing(); } });
  }
  const publicCounts = f.read().resources;
  assert.deepEqual([publicCounts.files, publicCounts.parsed, privateReads], [0, 0, 0]);
  manager.files.count = 33; manager.parsed.count = 22;
  const next = f.read().resources;
  assert.deepEqual([next.files, next.parsed, privateReads], [33, 22, 0]);
}

function flowTests(js) {
  const cc = engine(), f = fixture(js, cc);
  function take(state, delta = {}, ms = 3000) {
    const flow = checkProbe(f.read(ms)).flow;
    assert.equal(flow.state, state);
    assert.equal(flow.elapsedMs, state === 'ok' ? ms : null);
    assert.deepEqual(flow.delta, delta);
  }
  const flat = { assets: 0, files: 0, parsed: 0, textureStat: 0, vertexBytes: 0, indexBytes: 0 };
  take('baseline');
  cc.assetManager.assets.count += 4; cc.renderer.device._stats.tex += 32;
  take('ok', { ...flat, assets: 4, textureStat: 32 });
  cc.assetManager.assets.count -= 2; cc.renderer.device._stats.tex -= 8;
  take('ok', { ...flat, assets: -2, textureStat: -8 });
  take('ok', flat, 6500);
  const partial = { ...flat }; delete partial.textureStat;
  delete cc.renderer.device._stats.tex;
  take('ok', partial);
  cc.renderer.device._stats.tex = 0;
  take('ok', partial);
  take('ok', flat);
  take('reset', {}, 6501);
  take('ok', flat);
  f.c.document.visibilityState = 'hidden'; take('reset');
  f.c.document.visibilityState = 'visible'; take('baseline');
  take('ok', flat);
  cc.director.getScene().name = 'qa_other'; take('reset');
  take('ok', flat);
  f.c.cc = undefined; take('unavailable');
  f.c.cc = cc; take('baseline');
  f.c.cc = engine(); take('reset');
  const reload = fixture(js, engine(), 1700000100000);
  assert.notEqual(reload.posts[0].docID, f.posts[0].docID);
  const fresh = checkProbe(reload.read()).flow;
  assert.deepEqual([fresh.state, fresh.elapsedMs, fresh.delta], ['baseline', null, {}]);
}

function clockTests(js) {
  const f = fixture(js, engine());
  // Make the Date constructor and Date.now() disagree to detect a second
  // wall-clock read between flow computation and packet serialization.
  let clock = 1700000010000, reads = 0;
  f.c.Date.now = () => { reads++; return clock; };
  for (const [ms, state] of [[0, 'baseline'], [1, 'ok'], [6500, 'ok'], [6501, 'reset'],
    [0, 'reset'], [-12, 'reset'], [3000, 'ok']]) {
    clock += ms;
    reads = 0;
    const sample = f.read(), flow = checkProbe(sample).flow;
    assert.equal(reads, 1);
    assert.equal(Date.parse(sample.at), clock);
    assert.equal(flow.state, state);
    assert.equal(flow.elapsedMs, state === 'ok' ? ms : null);
    if (state !== 'ok') assert.deepEqual(flow.delta, {});
  }
}

function bridge(js) {
  const cc = engine();
  class Cache { constructor() { this.count = 3; } add() { this.count++; } remove() { this.count--; } clear() { this.count = 0; } }
  cc.AssetManager = { Cache }; cc.assetManager.assets = new Cache();
  const f = fixture(js, cc), fn = f.c.__blrSample;
  assert.equal(f.posts.length, 1);
  assert.equal(f.posts[0].kind, 'PAGE');
  const ready = f.documentEvents.filter(([event]) => event === 'DOMContentLoaded');
  assert.equal(ready.length, 1);
  ready[0][1]();
  assert.equal(f.posts[1].kind, 'SAMPLE');
  assert.equal(checkProbe(f.posts[1]).flow.state, 'baseline');
  const wrapped = Cache.prototype.add, counts = [f.events.length, f.documentEvents.length, f.posts.length];
  f.inject();
  assert.equal(f.c.__blrSample, fn);
  assert.deepEqual([f.events.length, f.documentEvents.length, f.posts.length], counts);
  cc.assetManager.assets.add(canary);
  const next = f.read();
  assert.equal(Cache.prototype.add, wrapped);
  assert.equal(next.probe.flow.events.assetsAdded, 1);
  assert.equal(next.probe.flow.delta.assets, 1);
  class ChildCache { constructor() { this.count = 1; } add() { this.count++; } remove() { this.count--; } clear() { this.count = 0; } }
  class ChildTexture { initWithData() {} handleLoadedTexture() {} destroy() {} }
  const childCC = engine();
  childCC.AssetManager = { Cache: ChildCache }; childCC.assetManager.assets = new ChildCache();
  childCC.Texture2D = ChildTexture;
  const originals = [ChildCache, ChildTexture].map(Type => Object.getOwnPropertyDescriptors(Type.prototype));
  const child = fixture(js, childCC, 1700000100000, true);
  for (let i = 0; i < 2; i++) {
    childCC.assetManager.assets.add(canary);
    new ChildTexture().destroy();
    assert.deepEqual(checkProbe(child.read()).flow, { state: 'unavailable', elapsedMs: null, delta: {},
      events: { assetsState: 'unavailable', textureState: 'unavailable' } });
    assert.deepEqual([ChildCache, ChildTexture].map(Type => Object.getOwnPropertyDescriptors(Type.prototype)), originals);
  }
  assert.equal([...child.events, ...child.documentEvents].filter(([e]) => e === 'visibilitychange').length, 0);
  // No hidden poll: the visibility event itself must sever the previous window.
  const visibility = f.documentEvents.filter(([e]) => e === 'visibilitychange');
  assert.equal(visibility.length, 1);
  f.c.document.visibilityState = 'hidden'; visibility[0][1]();
  cc.assetManager.assets.add(canary);
  f.c.document.visibilityState = 'visible'; visibility[0][1]();
  const resumed = checkProbe(f.read()).flow;
  assert.deepEqual([resumed.state, resumed.elapsedMs, resumed.delta], ['baseline', null, {}]);
  assert.equal(resumed.events.assetsAdded, undefined);
  assert.equal(checkProbe(f.read()).flow.events.assetsAdded, 0);
  f.safe();
}

function runTests(base, candidate) {
  const js = script(candidate);
  let buildID;
  const groups = { nativeWiring: () => { buildID = nativeWiring(base, candidate); },
    nativePrivacy: () => nativePrivacy(candidate), statsTests: () => statsTests(js),
    caches: () => caches(js), flowTests: () => flowTests(js), clockTests: () => clockTests(js), bridge: () => bridge(js) };
  const failures = [], passed = [];
  for (const [name, run] of Object.entries(groups)) {
    try { run(); passed.push(name); } catch (error) {
      // Report only our own test line, never arbitrary exception text or packet data.
      const line = /test-p0-diagnostics\.cjs:(\d+):/.exec(error?.stack || '')?.[1];
      failures.push(name + ':' + (line || 'unknown'));
    }
  }
  if (failures.length) throw new Error(`checks failed ${failures.join(', ')}; passed ${passed.join(', ')}`);
  return { passed, buildID, candidateSHA256: hash(candidate) };
}
module.exports = { runTests, negative };

function main() {
  const base = fs.readFileSync(path.join(__dirname, '../BLRiOSClient/GameWebView.swift'), 'utf8');
  console.log('P0 negative:', negative(base));
  if (process.argv[2] === '--baseline-only') return;
  const { applyPatch } = require('./patch-p0-diagnostics.cjs');
  const candidate = applyPatch(base);
  assert.equal(hash(applyPatch(base)), hash(candidate));
  assert.throws(() => applyPatch(candidate));
  assert.throws(() => applyPatch(base.replace('autoreturn6', 'autoreturn5')));
  assert.throws(() => applyPatch(base + '\n'));
  console.log('P0 candidate PASS:', JSON.stringify(runTests(base, candidate)));
}
if (require.main === module) {
  try { main(); } catch (error) {
    const report = /^checks failed [a-zA-Z0-9:,; ]+$/.test(error.message) ? error.message : 'setup or contract failure';
    console.error('P0 FAIL:', report);
    process.exitCode = 1;
  }
}
