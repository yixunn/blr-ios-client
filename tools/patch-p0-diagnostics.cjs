'use strict';

// Offline only: the ID identifies the normalized Swift source, not an IPA.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { Script } = require('node:vm');

const BASELINE_SHA256 = 'd934ef50aed802d291cbfffdc54b7a35df2d00be40cd0debb3a14d83a8139b74';
const BUILD_PLACEHOLDER = '__BLR_P0_DIAGNOSTIC_BUILD_ID__';
const sha256 = text => createHash('sha256').update(text, 'utf8').digest('hex');

function unique(source, anchor) {
  const index = source.indexOf(anchor);
  if (index < 0 || index !== source.lastIndexOf(anchor)) throw new Error('Expected exactly one diagnostic anchor');
  return index;
}

function flowInitializer() {
  const factory = require('./p0-resource-flow.cjs');
  if (typeof factory !== 'function') throw new TypeError('Expected a resource flow factory');
  const js = factory.toString().replace(/\r\n?/g, '\n');
  // The Swift literal uses one # and strips four leading spaces on every line.
  if (js.includes('"""#') || js.includes('\\#') || js.includes('\0')) throw new Error('Unsafe Swift raw literal');
  return `      function readVisibility() {
        try { return document.visibilityState === 'visible' ? 'visible' : 'hidden'; }
        catch (_) { return 'hidden'; }
      }
      function unavailableFlow() {
        return {state: 'unavailable', elapsedMs: null, delta: {},
          events: {assetsState: 'unavailable', textureState: 'unavailable'}};
      }
      var readFlow = null;
      try {
        if (typeof window.top === 'undefined' || window === window.top) {
          readFlow = (
${js.split('\n').map(line => '    ' + line).join('\n')}
          )();
          // A hidden interval may fall entirely between two visible polls.
          document.addEventListener('visibilitychange', function () {
            if (readVisibility() !== 'visible') {
              try { readFlow(null, {}, Date.now(), 'hidden', 'unknown'); } catch (_) {}
            }
          });
        }
      } catch (_) { readFlow = null; }`;
}

// Rebuild this untrusted bridge subtree from its closed schema. No raw nested
// value (including an NSError description or a new flow field) is forwarded.
const PROBE_FILTER = `    private static func sanitizedProbe(_ raw: Any?) -> [String: Any]? {
        guard let input = raw as? [String: Any],
              (input["revision"] as? String) == "p0-1",
              (input["statSource"] as? String) == "cc.renderer.device._stats",
              let sourceStats = input["stats"] as? [String: Any],
              let sourceFlow = input["flow"] as? [String: Any] else { return nil }

        func allowedState(_ value: Any?, _ options: [String]) -> String? {
            guard let text = value as? String else { return nil }
            return options.first { $0 == text }
        }
        func safeInteger(_ value: Any?, signed: Bool = false) -> Int64? {
            // WebKit bridges both booleans and numbers as NSNumber.
            guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
            let n = number.doubleValue
            guard n.isFinite, abs(n) <= 9007199254740991, signed || n >= 0 else { return nil }
            return Int64(exactly: n)
        }

        let statStates = ["ok", "no_cc", "no_renderer", "no_device", "no_stats", "missing", "invalid", "error"]
        let flowStates = ["ok", "baseline", "reset", "unavailable"]
        let eventStates = flowStates + ["unsupported", "replaced", "reentrant", "inconsistent"]
        var stats: [String: String] = [:]
        for key in ["tex", "vb", "ib"] {
            stats[key] = allowedState(sourceStats[key], statStates)
        }
        var flow: [String: Any] = [:]
        if let state = allowedState(sourceFlow["state"], flowStates) { flow["state"] = state }
        if sourceFlow["elapsedMs"] is NSNull {
            flow["elapsedMs"] = NSNull()
        } else if let ms = safeInteger(sourceFlow["elapsedMs"]), ms > 0, ms <= 6500 {
            flow["elapsedMs"] = ms
        }
        if let values = sourceFlow["delta"] as? [String: Any] {
            var delta: [String: Int64] = [:]
            for key in ["assets", "files", "parsed", "textureStat", "vertexBytes", "indexBytes"] {
                delta[key] = safeInteger(values[key], signed: true)
            }
            flow["delta"] = delta
        }
        if let values = sourceFlow["events"] as? [String: Any] {
            var events: [String: Any] = [:]
            for key in ["assetsState", "textureState"] {
                if let state = allowedState(values[key], eventStates) { events[key] = state }
            }
            for key in ["assetsAdded", "assetsRemoved", "textureDataCalls", "textureImageCalls", "textureDestroyCalls"] {
                if let count = safeInteger(values[key]) { events[key] = count }
            }
            flow["events"] = events
        }
        return ["revision": "p0-1", "statSource": "cc.renderer.device._stats", "stats": stats, "flow": flow]
    }
`;

function applyPatch(source) {
  if (typeof source !== 'string' || sha256(source) !== BASELINE_SHA256) {
    throw new Error('GameWebView.swift baseline SHA-256 mismatch; refusing unknown or patched input');
  }
  let text = source;
  function swap(before, after) {
    const pos = unique(text, before);
    text = text.slice(0, pos) + after + text.slice(pos + before.length);
  }

  swap('    static let diagnosticVersion = "autoreturn6"',
    `    static let diagnosticVersion = "diag7-p0"
    static let buildID = "${BUILD_PLACEHOLDER}"`);
  swap('            "ios": UIDevice.current.systemVersion,',
    `            "ios": UIDevice.current.systemVersion,
            "bundleVersion": Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "unknown",
            "bundleShortVersion": Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "unknown",`);
  swap(`        let record: [String: Any] = ["version": Self.diagnosticVersion, "session": sessionID,
            "at": ISO8601DateFormatter().string(from: Date()), "event": Self.scrub(event),`,
    `        let now = Date()
        let record: [String: Any] = ["version": Self.diagnosticVersion, "buildID": Self.buildID, "session": sessionID,
            "at": ISO8601DateFormatter().string(from: now), "timeMs": Int64((now.timeIntervalSince1970 * 1000).rounded(.down)),
            "event": Self.scrub(event),`);
  swap('"blr-diag6-', '"blr-diag7-');

  // Navigation invalidates polls and push samples. Only a new main-frame PAGE
  // can authorize a document. The termination callback must snapshot before detach.
  swap('    private var lastSample: [String: Any] = [:]',
    `    private var lastSample: [String: Any] = [:]
    private var sampleDocumentID: String?`);
  swap('        generation += 1',
    `        generation += 1
        sampleDocumentID = nil
        lastSample = [:]`);
  swap('import WebKit\nimport os', 'import WebKit\nimport CoreFoundation\nimport os');
  const receive = '    func receive(_ packet: [String: Any], mainFrame: Bool) {';
  swap(receive, PROBE_FILTER + '\n' + receive);
  swap('"storageError", "realm", "resources"]', '"storageError", "realm", "resources", "probe"]');
  swap('        var detail = packet.filter { fields.contains($0.key) }',
    `        var detail = packet.filter { fields.contains($0.key) }
        let rawProbe = detail.removeValue(forKey: "probe")
        if mainFrame, kind == "SAMPLE", let doc = sampleDocumentID, !doc.isEmpty,
           (packet["docID"] as? String) == doc, let probe = Self.sanitizedProbe(rawProbe) {
            detail["probe"] = probe
        }`);
  swap(`        if kind == "SAMPLE", mainFrame {
            lastSample = detail`,
    `        if kind == "PAGE", mainFrame {
            sampleDocumentID = packet["docID"] as? String
            lastSample = [:]
        }
        if kind == "SAMPLE", mainFrame {
            guard let doc = sampleDocumentID, !doc.isEmpty, (packet["docID"] as? String) == doc else { return }
            lastSample = detail`);
  swap(`                Telemetry.shared.detach(webView)
                Telemetry.shared.recordKill()`,
    `                Telemetry.shared.recordKill()
                Telemetry.shared.detach(webView)`);

  // Use exactly the flow window's timestamp for this sample, even if hooks take time.
  swap('      function packet(kind, fields) {', '      function packet(kind, fields, nowMs) {');
  swap('        result.at = new Date().toISOString();',
    "        result.at = (typeof nowMs === 'number' ? new Date(nowMs) : new Date()).toISOString();");
  swap('      function resourceSnapshot(cc) {', `${flowInitializer()}
      function resourceSnapshot(cc, states, ccError) {`);
  const start = unique(text, '        function count(label, cache) {');
  const end = unique(text, '        // Never enumerate assets');
  if (end <= start) throw new Error('Invalid counter boundaries');
  swap(text.slice(start, end), `        function count(manager, label, fallback) {
          try {
            var cache = manager[label];
            if ((cache === null || cache === undefined) && fallback) cache = manager[fallback];
            if (cache === null || cache === undefined) return;
            var value = cache.count;
            if (Number.isSafeInteger(value) && value >= 0 && value <= 10000000) result[label] = value;
          } catch (_) { result[label] = null; }
        }
        try {
          var manager = cc && cc.assetManager;
          if (manager) {
            count(manager, 'assets');
            count(manager, 'files', '_files');
            count(manager, 'parsed', '_parsed');
          }
        } catch (_) { result.error = 'unavailable'; }
        // Optional engine counters, not resident memory. Never infer zeros.
        var stats;
        function unavailable(reason) {
          states.tex = states.vb = states.ib = reason;
        }
        function counter(key, label) {
          try {
            var value = stats[key];
            if (value === undefined) states[key] = 'missing';
            else if (!Number.isSafeInteger(value) || value < 0) states[key] = 'invalid';
            else { result[label] = value; states[key] = 'ok'; }
          } catch (_) { states[key] = 'error'; }
        }
        try {
          if (ccError) unavailable('error');
          else if (!cc) unavailable('no_cc');
          else {
            var renderer = cc.renderer, device = renderer && renderer.device;
            stats = device && device._stats;
            if (!renderer) unavailable('no_renderer');
            else if (!device) unavailable('no_device');
            else if (!stats) unavailable('no_stats');
            else {
              counter('tex', 'textureStat');
              counter('vb', 'vertexBytes');
              counter('ib', 'indexBytes');
            }
          }
        } catch (_) { unavailable('error'); }
`);
  swap('          var cocos = {eligibleDPR: null}, cc = window.cc;',
    `          var cocos = {eligibleDPR: null}, cc, ccError = false;
          try { cc = window.cc; } catch (_) { ccError = true; }`);
  swap("          return packet('SAMPLE', {dpr: Number(window.devicePixelRatio),",
    `          var realm = realmSnapshot(cc), visibility = readVisibility();
          var probe = {revision: 'p0-1', statSource: 'cc.renderer.device._stats', stats: {}, flow: null};
          var resources = resourceSnapshot(cc, probe.stats, ccError);
          var nowMs = Date.now();
          try {
            if (typeof readFlow === 'function') {
              probe.flow = readFlow(cc, resources, nowMs, visibility, realm.scene);
            }
          } catch (_) {}
          if (!probe.flow) probe.flow = unavailableFlow();
          return packet('SAMPLE', {dpr: Number(window.devicePixelRatio),`);
  swap(`            cocos: cocos, realm: realmSnapshot(cc), resources: resourceSnapshot(cc),
            ready: document.readyState, visibility: document.visibilityState});`,
    `            cocos: cocos, realm: realm, resources: resources, probe: probe,
            ready: document.readyState, visibility: visibility}, nowMs);`);

  const buildID = 'p0-' + sha256(text).slice(0, 16);
  swap(BUILD_PLACEHOLDER, buildID);
  unique(text, buildID);
  const header = 'enum GameDiagnosticProbe {\n    static let script = #"""\n';
  const begin = unique(text, header) + header.length;
  const close = text.indexOf('\n    """#', begin);
  if (close < begin) throw new Error('Missing diagnostic probe terminator');
  const raw = text.slice(begin, close);
  if (/^(?!    |$)/m.test(raw) || raw.includes('\\#') || raw.includes('"""#')) {
    throw new Error('Invalid Swift multiline probe');
  }
  new Script(raw.replace(/^    /gm, ''), { filename: 'GameDiagnosticProbe.js', displayErrors: false });
  return text;
}

function emitExclusive(candidate) {
  const output = path.join(__dirname, 'GameWebView.p0.swift');
  const bytes = Buffer.from(candidate, 'utf8');
  try {
    fs.writeFileSync(output, bytes, { flag: 'wx' });
    return 'created';
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const info = fs.lstatSync(output);
    if (!info.isFile() || info.size !== bytes.length || !fs.readFileSync(output).equals(bytes)) {
      throw new Error('Output exists and is not an identical regular file; refusing overwrite');
    }
    return 'identical';
  }
}

module.exports = { applyPatch, BASELINE_SHA256, BUILD_PLACEHOLDER };

if (require.main === module) {
  try {
    const args = process.argv.slice(2);
    if (args.length > 1 || (args.length && args[0] !== '--emit')) throw new Error('Usage: patch-p0-diagnostics.cjs [--emit]');
    const source = fs.readFileSync(path.join(__dirname, '../BLRiOSClient/GameWebView.swift'), 'utf8');
    const candidate = applyPatch(source);
    const buildID = /static let buildID = "(p0-[a-f0-9]{16})"/.exec(candidate)[1];
    console.log(JSON.stringify({ mode: args.length ? emitExclusive(candidate) : 'memory-only',
      version: 'diag7-p0', buildID, baselineSHA256: BASELINE_SHA256, candidateSHA256: sha256(candidate),
      bytes: Buffer.byteLength(candidate), probeSyntax: 'compiled' }));
  } catch (error) {
    console.error(String(error.message).split('\n')[0].slice(0, 180));
    process.exitCode = 1;
  }
}
