import SwiftUI
import UIKit
import WebKit
import os

extension Notification.Name {
    static let blrManualReload = Notification.Name("blr.manual.reload")
}

struct AuthSession: Identifiable {
    let id = UUID()
    let uid: String
    let username: String
    let password: String
}

// MARK: - 运行观测（进程回收 / JS 错误 / 可用内存 / 统一事件流水）

final class Telemetry: ObservableObject {
    static let shared = Telemetry()
    static let diagnosticVersion = "autoreturn6"
    private let sessionID = UUID().uuidString
    private let logQueue = DispatchQueue(label: "blr.diagnostics.file")
    private let logURL: URL
    private var observers: [NSObjectProtocol] = []
    private var samplePending = false
    private var generation = 0
    private var lastSample: [String: Any] = [:]
    private(set) var recoveryDPRCeiling: Double?
    private var realmBaseline: [String: String]?
    private var lastRealmComparison = ""
    private var lastPressureAt: TimeInterval?
    private var pressureCount = 0
    private var lastThermalState: Int?
    private(set) var recoverySessionID = UUID()

    // A new authenticated game view starts a fresh baseline, even for the same account.
    // Recovery reuses that view; no account identifier is retained by telemetry.
    func beginGameSession() {
        invalidateSample()
        currentWebView = nil
        realmBaseline = nil
        lastRealmComparison = ""
        recoveryDPRCeiling = nil
        lastSample = [:]
        recoverySessionID = UUID()
        resetRecoveryBreaker()
        recordEvent("REALM_BASELINE_RESET account scope changed")
    }

    // 新登录会话重置断路器；连续终止达到阈值后停止自动重载/自动回服。
    func resetRecoveryBreaker() {
        consecutiveKills = 0
        recoveryAutoStopped = false
        recoveryStatus = ""
    }

    func rearmRecoveryManually() {
        guard recoveryAutoStopped else { return }
        NotificationCenter.default.post(name: .blrManualReload, object: recoverySessionID)
    }

    private func observeRealm(_ packet: [String: Any]) {
        guard let realm = packet["realm"] as? [String: Any],
              let actual = realm["actual"] as? String, actual != "unknown",
              let role = realm["role"] as? String, role != "unknown",
              let connected = realm["connected"] as? Bool, connected,
              let scene = realm["scene"] as? String, scene == "scenes_main" else { return }
        let isRecovery = realm["recovery"] as? Bool ?? true
        if realmBaseline == nil, !isRecovery {
            realmBaseline = ["actual": actual, "role": role,
                             "selected": realm["selected"] as? String ?? "unknown",
                             "requested": realm["requested"] as? String ?? "unknown"]
            recordEvent("REALM_BASELINE cold-start realm only", detail: realmBaseline ?? [:])
        } else if isRecovery, let baseline = realmBaseline {
            let comparison = "same-actual=\(baseline["actual"] == actual) same-origin=\(baseline["role"] == role)"
            if comparison != lastRealmComparison {
                lastRealmComparison = comparison
                recordEvent("REALM_BASELINE_COMPARE \(comparison) identity=unverified", detail: [
                    "baseline": baseline, "currentActual": actual, "currentRole": role,
                    "selected": realm["selected"] as? String ?? "unknown",
                    "requested": realm["requested"] as? String ?? "unknown"
                ])
            }
        } else if isRecovery, lastRealmComparison != "missing" {
            lastRealmComparison = "missing"
            recordEvent("REALM_BASELINE_MISSING cold-start realm was not captured; identity=unverified")
        }
    }

    private func rememberDPR(_ value: Double) {
        guard value.isFinite, value > 0, value <= 4 else { return }
        recoveryDPRCeiling = min(recoveryDPRCeiling ?? value, value)
    }
    @Published var targetDPR = "未指定"
    @Published var canvasLabel = "尚无采样"
    @Published var logError = ""

    private init() {
        let directory = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        logURL = directory.appendingPathComponent("blr-diagnostics.jsonl")
        recordEvent("SESSION \(Self.diagnosticVersion)", detail: [
            "ios": UIDevice.current.systemVersion,
            "device": UIDevice.current.model,
            "memoryNote": "nativeAvailableMB is the host app allocation headroom, not WebContent RSS",
            "terminationNote": "WebKit delegate does not expose the termination reason"
        ])
        for name in [UIApplication.didReceiveMemoryWarningNotification,
                     UIApplication.didEnterBackgroundNotification,
                     UIApplication.willEnterForegroundNotification,
                     ProcessInfo.thermalStateDidChangeNotification] {
            observers.append(NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                guard let self = self else { return }
                if name == UIApplication.didReceiveMemoryWarningNotification {
                    self.pressureCount += 1
                    self.lastPressureAt = ProcessInfo.processInfo.systemUptime
                }
                self.recordEvent("NATIVE \(name.rawValue)", detail: [
                    "lastSample": self.lastSample, "pressureCount": self.pressureCount,
                    "thermalState": ProcessInfo.processInfo.thermalState.rawValue
                ])
            })
        }
    }

    deinit {
        for observer in observers { NotificationCenter.default.removeObserver(observer) }
    }

    static func safeURL(_ url: URL?) -> String {
        guard let url = url, var parts = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return "?" }
        parts.query = nil
        parts.fragment = nil
        parts.user = nil
        parts.password = nil
        return String((parts.string ?? "?").prefix(1024))
    }

    private static func scrub(_ text: String) -> String {
        var value = String(text.prefix(32768))
        if let regex = try? NSRegularExpression(pattern: #"(?i)\b(?:https?|wss?)://[^\s<>\"']+"#) {
            let matches = regex.matches(in: value, range: NSRange(location: 0, length: value.utf16.count))
            for match in matches.reversed() {
                if let range = Range(match.range, in: value) {
                    let safe = Self.safeURL(URL(string: String(value[range])))
                    value.replaceSubrange(range, with: safe)
                }
            }
        }
        value = value.replacingOccurrences(of: #"(?i)(password|pwd|token|authorization|devuid|SDK_UID)\s*[:=]\s*[^\s,;]+"#, with: "$1=[redacted]", options: .regularExpression)
        return value
    }

    func invalidateSample(target: String? = nil) {
        generation += 1
        samplePending = false
        lastRealmComparison = ""
        dprLabel = "待实测"
        canvasLabel = "待实测"
        targetDPR = target ?? "页面配置"
        if let target = target, let value = Double(target.replacingOccurrences(of: "x", with: "")) {
            rememberDPR(value)
        }
    }

    func receive(_ packet: [String: Any], mainFrame: Bool) {
        guard let kind = packet["kind"] as? String else { return }
        let allowed = ["PAGE", "SAMPLE", "JSERR", "PREJ", "RESOURCE", "WEBGL_LOST", "WEBGL_RESTORED", "PROBE_ERROR",
                       "AUTO_ENTRY", "AUTO_ENTRY_READY", "AUTO_ENTRY_SKIP", "AUTO_ENTRY_ERROR",
                       "AUTO_ENTRY_HOOKS", "XHR_OPEN", "XHR_WATCH", "AUTO_FALLBACK", "AUTO_FALLBACK_ERROR",
                       "XHR_DONE", "AUTO_WAIT", "AUTO_SDK_LOGIN", "AUTO_SERVER_REFRESH", "AUTO_BLOCKED", "AUTO_TIMEOUT", "AUTO_SCENE",
                       "AUTO_ENTER_HTTP", "AUTO_SOCKET", "AUTO_SERVER_OBS", "AUTO_SERVER_CONTEXT", "AUTO_SERVER_MATCH", "AUTO_OBSERVE_ERROR", "AUTO_OBSERVE_DONE",
                       "ENTER_SERVER_PARAM", "ENTER_PROBE_READY", "ENTER_PROBE_ERROR"]
        guard allowed.contains(kind) else { return }
        let fields = ["message", "stack", "file", "line", "column", "page", "at", "dpr", "requested", "stored", "viewport", "canvases", "cocos", "ready", "visibility", "docID", "storageError", "realm", "resources"]
        var detail = packet.filter { fields.contains($0.key) }
        if let data = try? JSONSerialization.data(withJSONObject: detail), data.count > 65536 { return }
        detail["mainFrame"] = mainFrame
        if kind == "SAMPLE", mainFrame {
            lastSample = detail
            if let dpr = packet["dpr"] as? NSNumber {
                dprLabel = dpr.stringValue + "x"
                rememberDPR(dpr.doubleValue)
            }
            // eligibleDPR is null while Cocos frame/design dimensions are zero or invalid.
            if let cocos = packet["cocos"] as? [String: Any], let dpr = cocos["eligibleDPR"] as? NSNumber {
                rememberDPR(dpr.doubleValue)
            }
            observeRealm(packet)
            if let stored = packet["stored"] as? String, let dpr = Double(stored) { rememberDPR(dpr) }
            if let requested = packet["requested"] as? String, !requested.isEmpty {
                targetDPR = requested + "x"
            } else if let stored = packet["stored"] as? String, !stored.isEmpty {
                targetDPR = stored + "x"
            }
            if let canvases = packet["canvases"] as? [[String: Any]], let first = canvases.first {
                let w = (first["width"] as? NSNumber)?.stringValue ?? "?"
                let h = (first["height"] as? NSNumber)?.stringValue ?? "?"
                canvasLabel = "\(w)×\(h)"
            } else { canvasLabel = "无画布" }
            persist(kind, detail: detail)
        } else if kind != "SAMPLE" {
            if kind == "PREJ" || kind == "JSERR" { lastJSError = Self.scrub(packet["message"] as? String ?? kind) }
            if kind == "AUTO_ENTRY_READY" { autoReturnLabel = "已武装" }
            if kind == "AUTO_ENTRY" { autoReturnLabel = "已命中" }
            if kind == "AUTO_ENTRY_SKIP" { autoReturnLabel = "跳过" }
            if kind == "AUTO_ENTRY_ERROR" { autoReturnLabel = "出错" }
            if kind == "AUTO_FALLBACK" { autoReturnLabel = "已发起登录" }
            if kind == "AUTO_FALLBACK_ERROR" { autoReturnLabel = "恢复出错" }
            if kind == "AUTO_WAIT" { autoReturnLabel = "等待就绪" }
            if kind == "AUTO_SDK_LOGIN" { autoReturnLabel = "认证中" }
            if kind == "AUTO_SERVER_REFRESH" { autoReturnLabel = "获取区服" }
            if kind == "AUTO_BLOCKED" { autoReturnLabel = "保留手动选择" }
            if kind == "AUTO_TIMEOUT" {
                let inMain = (packet["message"] as? String) == "main connected; target server unverified"
                autoReturnLabel = inMain ? "已进主场景，区服未核实" : "恢复超时"
            }
            if kind == "AUTO_SCENE" { autoReturnLabel = "场景已切换" }
            if kind == "AUTO_SOCKET" && (packet["message"] as? String)?.contains("connected=true") == true { autoReturnLabel = "已连接待核服" }
            if kind == "AUTO_SERVER_MATCH" && (packet["message"] as? String)?.contains("match=true") == true { autoReturnLabel = "已核对历史服" }
            if kind == "AUTO_OBSERVE_DONE" { autoReturnLabel = "连服与区服已核实" }
            if kind == "AUTO_ENTRY_HOOKS" && autoReturnLabel == "待命中" { autoReturnLabel = "钩子就绪" }
            recordEvent(kind + " " + (packet["message"] as? String ?? ""), detail: detail)
        }
    }

    private func persist(_ event: String, detail: [String: Any]) {
        // Scrub the serialized record so nested error stacks are covered too.
        // Structured URL fields have already been stripped of queries by the probe.
        func clean(_ value: Any) -> Any {
            if let string = value as? String { return Self.scrub(string) }
            if let dict = value as? [String: Any] { return dict.mapValues { clean($0) } }
            if let array = value as? [Any] { return array.map { clean($0) } }
            return value
        }
        let record: [String: Any] = ["version": Self.diagnosticVersion, "session": sessionID,
            "at": ISO8601DateFormatter().string(from: Date()), "event": Self.scrub(event),
            "nativeAvailableMB": Int(os_proc_available_memory() / 1_048_576), "detail": clean(detail)]
        guard var data = try? JSONSerialization.data(withJSONObject: record, options: [.sortedKeys]) else { return }
        data.append(10)
        logQueue.async {
            do {
                let fm = FileManager.default
                if fm.fileExists(atPath: self.logURL.path) {
                    let attributes = try fm.attributesOfItem(atPath: self.logURL.path)
                    if ((attributes[.size] as? NSNumber)?.intValue ?? 0) > 1_048_576 {
                        let previous = self.logURL.deletingLastPathComponent().appendingPathComponent("blr-diagnostics.previous.jsonl")
                        if fm.fileExists(atPath: previous.path) { try fm.removeItem(at: previous) }
                        try fm.moveItem(at: self.logURL, to: previous)
                    }
                }
                if !fm.fileExists(atPath: self.logURL.path) {
                    try data.write(to: self.logURL, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
                } else {
                    let file = try FileHandle(forWritingTo: self.logURL)
                    defer { try? file.close() }
                    try file.seekToEnd()
                    try file.write(contentsOf: data)
                }
            } catch {
                DispatchQueue.main.async { self.logError = "日志写入失败：\(error.localizedDescription)" }
            }
        }
    }

    func exportLogs(completion: @escaping (Result<URL, Error>) -> Void) {
        recordEvent("EXPORT")
        logQueue.async {
            do {
                let previous = self.logURL.deletingLastPathComponent().appendingPathComponent("blr-diagnostics.previous.jsonl")
                var data = Data()
                if FileManager.default.fileExists(atPath: previous.path) { data.append(try Data(contentsOf: previous)) }
                data.append(try Data(contentsOf: self.logURL))
                let output = FileManager.default.temporaryDirectory.appendingPathComponent("blr-diag6-\(UUID().uuidString).jsonl")
                try data.write(to: output, options: .atomic)
                DispatchQueue.main.async { completion(.success(output)) }
            } catch { DispatchQueue.main.async { completion(.failure(error)) } }
        }
    }

    @Published var availMB: Int = -1
    @Published var killCount: Int = 0
    @Published var lastKillAt: String = ""
    @Published var lastJSError: String = ""
    @Published var wsLastClose: String = ""
    @Published var flashKill = false
    // 本轮指新登录或手动重试之后；第三次终止停止整页重载和自动回服。
    @Published var recoveryAutoStopped = false
    @Published var recoveryStatus = ""
    static let autoStopThreshold = 3
    private(set) var consecutiveKills = 0
    // Measured window.devicePixelRatio, not the stored configuration.
    @Published var dprLabel: String = "待实测"
    // 恢复自动回服：待命 / 已武装 / 已命中 / 跳过 / 出错
    @Published var autoReturnLabel: String = "待命"
    // 统一事件流水：跳选区瞬间的判决书（KILL/RECOVER/NAV/SPA/UNLOAD/LOC/WS/JSERR）
    @Published var events: [String] = []

    private var started = false
    private weak var currentWebView: WKWebView?

    func attach(_ webView: WKWebView) {
        currentWebView = webView
        guard !started else { return }
        started = true
        Timer.scheduledTimer(withTimeInterval: 3.0, repeats: true) { [weak self] _ in
            self?.poll()
        }
    }

    func detach(_ webView: WKWebView) {
        guard currentWebView === webView else { return }
        currentWebView = nil
        invalidateSample()
    }

    private func poll() {
        availMB = Int(os_proc_available_memory() / 1_048_576)
        let thermal = ProcessInfo.processInfo.thermalState.rawValue
        if thermal != lastThermalState {
            lastThermalState = thermal
            recordEvent("THERMAL state=\(thermal)")
        }
        guard let webView = currentWebView, !samplePending else { return }
        samplePending = true
        let expectedGeneration = generation
        webView.evaluateJavaScript("window.__blrSample ? window.__blrSample() : null") { [weak self] value, error in
            guard let self = self, expectedGeneration == self.generation else { return }
            self.samplePending = false
            if let packet = value as? [String: Any] {
                self.receive(packet, mainFrame: true)
            } else if let error = error {
                self.persist("SAMPLE_UNAVAILABLE", detail: ["error": error.localizedDescription])
            }
        }
    }

    func recordEvent(_ text: String, detail: [String: Any] = [:]) {
        let safe = Self.scrub(text)
        persist(safe, detail: detail)
        let formatter = DateFormatter()
        formatter.dateFormat = "HH:mm:ss"
        let line = formatter.string(from: Date()) + " " + String(safe.prefix(180))
        if Thread.isMainThread {
            events.insert(line, at: 0)
            if events.count > 6 { events.removeLast() }
        } else {
            DispatchQueue.main.async {
                self.events.insert(line, at: 0)
                if self.events.count > 6 { self.events.removeLast() }
            }
        }
    }

    func recordKill() {
        killCount += 1
        let formatter = DateFormatter()
        formatter.dateFormat = "HH:mm:ss"
        lastKillAt = formatter.string(from: Date())
        flashKill = true
        var detail: [String: Any] = ["lastSample": lastSample, "killCount": killCount,
            "pressureCount": pressureCount, "thermalState": ProcessInfo.processInfo.thermalState.rawValue]
        if let pressureAt = lastPressureAt {
            detail["secondsSinceMemoryWarning"] = max(0, ProcessInfo.processInfo.systemUptime - pressureAt)
        }
        consecutiveKills += 1
        recordEvent("KILL #\(killCount) WebContent终止，原因未知", detail: detail)
        // 画质降档不在这里做：进程已死，JS 上下文不存在，localStorage 写入无效。
        // 降档由 webViewWebContentProcessDidTerminate 里随恢复 URL 参数（blr_dpr）传递。
        DispatchQueue.main.asyncAfter(deadline: .now() + 8) { [weak self] in
            self?.flashKill = false
        }
    }
}

// Kept in this source file so the existing Xcode target includes the probe without project changes.
enum GameDiagnosticProbe {
    static let script = #"""
    (function () {
      'use strict';
      if (window.__blrDiagnosticInstalled) return;
      window.__blrDiagnosticInstalled = true;
      var docID = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
      function safeURL(value) {
        try {
          var u = new URL(String(value || ''), location.href);
          u.search = ''; u.hash = ''; u.username = ''; u.password = '';
          return u.href.slice(0, 1024);
        } catch (_) { return '[invalid URL]'; }
      }
      function scrub(value, limit) {
        var text;
        try { text = String(value == null ? '' : value); } catch (_) { return '[unreadable]'; }
        return text.slice(0, limit || 4096)
          .replace(/\b(?:https?|wss?):\/\/[^\s<>"']+/gi, function (url) { return safeURL(url); })
          .replace(/\b(password|pwd|token|authorization|devuid|SDK_UID)\s*[:=]\s*[^\s,;]+/gi, '$1=[redacted]');
      }
      function storedDPR() {
        try { return String(localStorage.getItem('blr_dpr') || '').slice(0, 16); }
        catch (_) { return ''; }
      }
      function packet(kind, fields) {
        var result = fields || {};
        result.kind = kind;
        result.at = new Date().toISOString();
        result.page = safeURL(location.href);
        result.docID = docID;
        return result;
      }
      function emit(kind, fields) {
        try { window.webkit.messageHandlers.blr.postMessage(packet(kind, fields)); } catch (_) {}
      }
      function reportError(kind, reason, event) {
        var message = 'unknown error', stack = '';
        try {
          message = reason && reason.message ? reason.message : String(reason == null ? 'unknown error' : reason);
          stack = reason && reason.stack ? reason.stack : '';
        } catch (_) { message = '[unreadable error]'; }
        emit(kind, {message: scrub(message), stack: scrub(stack, 16384),
          file: event && event.filename ? safeURL(event.filename) : '',
          line: event && Number(event.lineno) || 0, column: event && Number(event.colno) || 0});
      }
      window.addEventListener('error', function (event) {
        if (event.target && event.target !== window && !event.message) {
          emit('RESOURCE', {message: String(event.target.tagName || 'resource'),
            file: safeURL(event.target.src || event.target.href || '')});
          return;
        }
        reportError('JSERR', event.error || event.message, event);
      }, true);
      window.addEventListener('unhandledrejection', function (event) {
        reportError('PREJ', event.reason, null);
      });
      window.addEventListener('webglcontextlost', function (event) {
        // Observe only: do not preventDefault or force WebGL restoration.
        emit('WEBGL_LOST', {message: scrub(event.statusMessage || 'context lost')});
      }, true);
      window.addEventListener('webglcontextrestored', function () { emit('WEBGL_RESTORED'); }, true);
      window.__blrSafeURL = safeURL;
      window.__blrSafeText = scrub;
      function positive(value) { return typeof value === 'number' && isFinite(value) && value > 0; }
      function realmId(value) {
        return (typeof value === 'number' || typeof value === 'string') && /^[1-9][0-9]{0,15}$/.test(String(value)) ? String(value) : 'unknown';
      }
      function mergeValue(value) {
        var type = value === null ? 'null' : typeof value;
        var safe = type === 'boolean' ? String(value) :
          (type === 'number' && isFinite(value) ? String(value).slice(0, 24) :
          (type === 'string' && /^(0|1|true|false)$/.test(value) ? value : 'other'));
        return {type: type, value: safe};
      }
      var requestedRealm = 'unknown', selectedRealm = 'unknown', enterInstalled = false, enterCount = 0;
      window.__blrInstallEnterProbe = function () {
        if (enterInstalled) return;
        try {
          var module = window.__require && window.__require('GameLogic');
          var proxy = module && module.default && module.default.LoginProxy;
          var original = proxy && proxy.sendGetWebSocketUrl;
          if (typeof original !== 'function') return;
          proxy.sendGetWebSocketUrl = function (options) {
            try {
              // Read only the outgoing realm ID. Never enumerate options or read identity/token fields.
              var value = options && options.data && options.data.servid;
              requestedRealm = value === -1 || value === '-1' ? '-1' : realmId(value);
              if (enterCount++ < 10) emit('ENTER_SERVER_PARAM', {message: 'servid=' + requestedRealm});
            } catch (_) {}
            return original.apply(this, arguments);
          };
          enterInstalled = true;
          emit('ENTER_PROBE_READY', {message: 'realm parameter only; arguments and callbacks preserved'});
        } catch (_) { /* Probe failure must not change login behavior. */ }
      };
      function realmSnapshot(cc) {
        var result = {selected: selectedRealm, requested: requestedRealm, scene: 'unknown',
          actual: 'unknown', role: 'unknown', connected: null, recovery: new URL(location.href).searchParams.get('blr_auto') === '1'};
        try {
          window.__blrInstallEnterProbe();
          var scene = cc && cc.director && cc.director.getScene && cc.director.getScene();
          result.scene = String(scene && scene.name || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
          // Bound every candidate, including null and depth-rejected children; retain no game objects.
          var budget = 256;
          function find(node, depth) {
            if (budget-- <= 0 || !node || depth > 8) return null;
            var view = node.getComponent && node.getComponent('LoginScenes');
            if (view) return view;
            var children = node.children || [];
            for (var i = 0; i < children.length && budget > 0; i++) {
              var found = find(children[i], depth + 1); if (found) return found;
            }
            return null;
          }
          var view = find(scene, 0), login = view && view.m_login;
          if (login && login.loginData) selectedRealm = realmId(login.loginData.servid);
          result.selected = selectedRealm; result.requested = requestedRealm;
          var logic = window.__require && window.__require('GameLogic');
          var socket = logic && logic.default && logic.default.ServerMgr && logic.default.ServerMgr.socket;
          var connected = socket && socket.connected;
          result.connected = typeof connected === 'boolean' ? connected : null;
          var module = window.__require && window.__require('GameModel');
          var player = module && module.default && module.default.PlayerModel && module.default.PlayerModel.playerInfo;
          var info = player && player.scData && player.scData.info;
          result.actual = realmId(player && player.servid);
          if (result.actual === 'unknown') result.actual = realmId(info && info.servid);
          result.role = realmId(player && player.role_servid);
          if (result.role === 'unknown') result.role = realmId(info && info.role_servid);
          var serv = info && info.serv_info, raw = serv && serv.is_merged, value = mergeValue(raw);
          result.mergeType = value.type; result.mergeValue = value.value;
          var ids = serv && serv.merge_list;
          result.mergeIds = [];
          result.mergeTruncated = Array.isArray(ids) && ids.length > 128;
          if (Array.isArray(ids)) for (var i = 0; i < Math.min(ids.length, 128); i++) {
            var id = realmId(ids[i]); if (id !== 'unknown') result.mergeIds.push(id);
          }
        } catch (_) { result.error = 'unavailable'; }
        return result;
      }
      function resourceSnapshot(cc) {
        var result = {};
        function count(label, cache) {
          try {
            var value = cache && cache.count;
            if (typeof value === 'number' && isFinite(value) && value >= 0 && value <= 10000000) result[label] = value;
          } catch (_) { result[label] = null; }
        }
        try {
          var manager = cc && cc.assetManager;
          if (manager) { count('assets', manager.assets); count('files', manager.files); count('parsed', manager.parsed); }
        } catch (_) { result.error = 'unavailable'; }
        // Optional engine counters, not resident memory. Some builds never initialize tex.
        try {
          var renderer = cc && cc.renderer, device = renderer && renderer.device;
          var stats = device && device._stats;
          if (stats) {
            function counter(key, label) {
              try {
                var value = stats[key];
                if (Number.isSafeInteger(value) && value >= 0) result[label] = value;
              } catch (_) {}
            }
            counter('tex', 'textureStat');
            counter('vb', 'vertexBytes');
            counter('ib', 'indexBytes');
          }
        } catch (_) {}
        // Never enumerate assets, allocate contexts, force GC, or release game resources.
        return result;
      }
      window.__blrSample = function () {
        try {
          var list = document.querySelectorAll('canvas'), canvases = [];
          for (var i = 0; i < Math.min(list.length, 4); i++) {
            var c = list[i], rect = c.getBoundingClientRect();
            canvases.push({width: c.width, height: c.height, cssWidth: rect.width, cssHeight: rect.height,
              scaleX: rect.width ? c.width / rect.width : null,
              scaleY: rect.height ? c.height / rect.height : null});
          }
          var cocos = {eligibleDPR: null}, cc = window.cc;
          try {
            if (cc && cc.view) {
              if (typeof cc.view.getDevicePixelRatio === 'function') cocos.dpr = cc.view.getDevicePixelRatio();
              if (typeof cc.view.getFrameSize === 'function') {
                var frame = cc.view.getFrameSize(); cocos.frame = {width: frame.width, height: frame.height};
              }
              if (typeof cc.view.getDesignResolutionSize === 'function') {
                var design = cc.view.getDesignResolutionSize(); cocos.design = {width: design.width, height: design.height};
              }
            }
          } catch (error) { cocos.error = scrub(error.message); }
          if (positive(cocos.dpr) && cocos.dpr <= 4 && cocos.frame && cocos.design &&
              positive(cocos.frame.width) && positive(cocos.frame.height) &&
              positive(cocos.design.width) && positive(cocos.design.height)) cocos.eligibleDPR = cocos.dpr;
          return packet('SAMPLE', {dpr: Number(window.devicePixelRatio),
            requested: String(new URL(location.href).searchParams.get('blr_dpr') || '').slice(0, 16),
            stored: storedDPR(), viewport: {width: innerWidth, height: innerHeight}, canvases: canvases,
            cocos: cocos, realm: realmSnapshot(cc), resources: resourceSnapshot(cc),
            ready: document.readyState, visibility: document.visibilityState});
        } catch (error) { return packet('PROBE_ERROR', {message: scrub(error.message)}); }
      };
      document.addEventListener('DOMContentLoaded', function () {
        try { window.webkit.messageHandlers.blr.postMessage(window.__blrSample()); } catch (_) {}
      }, {once: true});
      emit('PAGE', {message: 'document start'});
    })();
    """#
}

// MARK: - 恢复后自动回原区服
// 仅恢复 URL 启用；保留 XHR 原生事件与响应，不强制 auto_entry。
// 等待游戏真实 SDK 认证、区服数据与协议状态就绪，再按账号存储键选择原区服。
// 发起登录与已连接分别记录；没有原区服时保留手动选择，不随机进推荐服。
enum GameAutoReturn {
    static let script = #"""
    (function () {
      'use strict';
      if (window.__blrAutoReturnInstalled) return;
      window.__blrAutoReturnInstalled = true;
      function armed() {
        try { return new URL(location.href).searchParams.get('blr_auto') === '1'; }
        catch (_) { return false; }
      }
      if (!armed()) return;
      function safeURL(value) {
        try {
          var u = new URL(String(value || ''), location.href);
          u.search = ''; u.hash = ''; u.username = ''; u.password = '';
          return u.href.slice(0, 512);
        } catch (_) { return '[invalid URL]'; }
      }
      function report(kind, message) {
        try {
          window.webkit.messageHandlers.blr.postMessage({kind: kind, message: String(message).slice(0, 512),
            at: new Date().toISOString(), page: safeURL(location.href)});
        } catch (_) {}
      }
      function isServersURL(value) {
        var text = String(value || '');
        return /\/servers?(?:[?#]|$)|\/dev\/servers(?:[?#]|$)/.test(text);
      }
      function isEnterURL(value) {
        try { return /\/user\/enter(?:[?#]|$)/.test(new URL(String(value || ''), location.href).pathname); }
        catch (_) { return false; }
      }
      function isWatchURL(value) {
        try { return /\/user\/(?:find_phone|reconnect)(?:[?#]|$)|\/sync_xcx(?:[?#]|$)/.test(new URL(String(value || ''), location.href).pathname); }
        catch (_) { return false; }
      }
      // Observe API requests only. Leave native event descriptors and response bodies intact.
      var proto = XMLHttpRequest.prototype;
      var origOpen = proto.open;
      var origAdd = proto.addEventListener;
      var openCount = 0;
      var enterRequestCount = 0;
      var watchCount = 0;
      proto.open = function (method, url) {
        var result = origOpen.apply(this, arguments);
        try {
          var clean = safeURL(url);
          var api = !/\/(?:assets|src)\//i.test(new URL(String(url), location.href).pathname);
          if (api && (openCount < 100 || isServersURL(clean))) {
            openCount++;
            report('XHR_OPEN', String(method || 'GET').toUpperCase() + ' ' + clean);
          }
          if (isServersURL(clean) && typeof origAdd === 'function') {
            var xhr = this;
            origAdd.call(xhr, 'loadend', function done() {
              report('XHR_DONE', 'servers status=' + xhr.status + ' ' + clean);
              xhr.removeEventListener('loadend', done);
            });
          }
          if (isEnterURL(url) && enterRequestCount < 10 && typeof origAdd === 'function') {
            enterRequestCount++;
            var enterXHR = this;
            origAdd.call(enterXHR, 'loadend', function enterDone() {
              // Status only; never read response, responseText, headers, or request credentials.
              report('AUTO_ENTER_HTTP', 'status=' + enterXHR.status);
              enterXHR.removeEventListener('loadend', enterDone);
            });
          }
          if (isWatchURL(url) && watchCount < 20 && typeof origAdd === 'function') {
            watchCount++;
            var watchXHR = this;
            origAdd.call(watchXHR, 'loadend', function watchDone() {
              // Status only; never read response, responseText, headers, or request credentials.
              report('XHR_WATCH', 'status=' + watchXHR.status + ' ' + clean);
              watchXHR.removeEventListener('loadend', watchDone);
            });
          }
        } catch (_) {}
        return result;
      };
      report('AUTO_ENTRY_HOOKS', 'native-events=preserved response=unmodified');

      var sdkRequested = false, listRequested = false, submitted = false, stopped = false;
      var seenAt = 0, authAt = 0, lastState = '';
      var targetServerId = '', targetServerName = '', lastObservedScene = null;
      var lastSocketState = null, lastServerObservation = '', lastServerContext = '', lastServerMatch = null, lastObserverError = '';
      function serverId(value) {
        if (typeof value !== 'string' && typeof value !== 'number') return '';
        var text = String(value);
        return /^[1-9][0-9]{0,15}$/.test(text) ? text : '';
      }
      var readinessTimer = null, observationTimer = null;
      function state(kind, message) {
        if (kind + message === lastState) return;
        lastState = kind + message;
        report(kind, message);
      }
      function stop(kind, message) {
        if (stopped) return;
        stopped = true;
        resetViewSearch();
        clearInterval(fallbackTimer);
        if (readinessTimer !== null) clearTimeout(readinessTimer);
        if (observationTimer !== null) clearTimeout(observationTimer);
        report(kind, message);
      }
      function observeAfterSubmit(scene) {
        try {
          var sceneName = String(scene && scene.name || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
          if (lastObservedScene === null) lastObservedScene = sceneName;
          else if (sceneName !== lastObservedScene) {
            lastObservedScene = sceneName;
            report('AUTO_SCENE', 'scene=' + sceneName);
          }
          var requireModule = window.__require;
          var logicModule = requireModule && requireModule('GameLogic');
          var gameLogic = logicModule && logicModule.default;
          var serverMgr = gameLogic && gameLogic.ServerMgr;
          var socket = serverMgr && serverMgr.socket;
          var socketConnected = socket && socket.connected;
          var connected = typeof socketConnected === 'boolean' ? socketConnected : null;
          var socketState = connected === null ? 'unavailable' : 'connected=' + connected;
          if (socketState !== lastSocketState) {
            lastSocketState = socketState;
            report('AUTO_SOCKET', socketState);
          }

          var modelModule = requireModule && requireModule('GameModel');
          var gameModel = modelModule && modelModule.default;
          var playerModel = gameModel && gameModel.PlayerModel;
          var player = playerModel && playerModel.playerInfo;
          var playerInfo = player && player.scData && player.scData.info;
          var actualServerId = serverId(player && player.servid) || serverId(playerInfo && playerInfo.servid);
          var roleServerId = serverId(player && player.role_servid) || serverId(playerInfo && playerInfo.role_servid);
          var servInfo = playerInfo && playerInfo.serv_info;
          var mergedValue = servInfo && servInfo.is_merged;
          var isMerged = mergedValue === true || mergedValue === 1 || mergedValue === '1';
          var mergedType = mergedValue === null ? 'null' : typeof mergedValue;
          var mergedRaw = mergedType === 'boolean' ? String(mergedValue) :
            (mergedType === 'number' && isFinite(mergedValue) ? String(mergedValue).slice(0, 24) :
            (mergedType === 'string' && /^(0|1|true|false)$/.test(mergedValue) ? mergedValue : 'other'));
          var mergeList = servInfo && servInfo.merge_list;
          var mergeIds = [], mergeTruncated = Array.isArray(mergeList) && mergeList.length > 128;
          if (Array.isArray(mergeList)) {
            for (var mergeIndex = 0; mergeIndex < Math.min(mergeList.length, 128); mergeIndex++) {
              var mergeId = serverId(mergeList[mergeIndex]);
              if (mergeId && mergeIds.indexOf(mergeId) < 0) mergeIds.push(mergeId);
            }
          }
          var actualServerName = player && player.server_name != null ? String(player.server_name) :
            (playerInfo && playerInfo.serv_info && playerInfo.serv_info.sname != null ? String(playerInfo.serv_info.sname) : '');
          actualServerName = actualServerName.replace(/[\r\n|]/g, '_').slice(0, 64);
          var context = 'target=' + targetServerId + ' actual=' + (actualServerId || 'unknown') +
            ' role=' + (roleServerId || 'unknown') + ' merged=' + isMerged +
            ' mergeType=' + mergedType + ' mergeValue=' + mergedRaw +
            ' truncated=' + mergeTruncated + ' mergeIds=' + mergeIds.join(',');
          if (context !== lastServerContext) {
            lastServerContext = context;
            report('AUTO_SERVER_CONTEXT', context);
          }
          var serverObservation = actualServerId + '|' + actualServerName;
          if (serverObservation && serverObservation !== lastServerObservation) {
            lastServerObservation = serverObservation;
            report('AUTO_SERVER_OBS', 'actualId=' + (actualServerId || 'unknown') +
              ' actualName=' + (actualServerName || 'unknown'));
          }
          var matches = null;
          // A merge list alone proves group membership, not the selected original realm.
          // Require the original-role realm and explicit membership of both realm IDs.
          var mergeConfirmed = isMerged && !mergeTruncated && roleServerId === targetServerId &&
            mergeIds.indexOf(targetServerId) >= 0 && mergeIds.indexOf(actualServerId) >= 0;
          if (targetServerId && actualServerId) matches = targetServerId === actualServerId || mergeConfirmed;
          else if (targetServerName && actualServerName) matches = targetServerName === actualServerName;
          if (matches !== null && matches !== lastServerMatch) {
            lastServerMatch = matches;
            report('AUTO_SERVER_MATCH', 'match=' + matches + ' target=' + (targetServerId || 'name-only') +
              ' actual=' + (actualServerId || 'name-only'));
          }
          if (connected === true && matches === true) {
            stop('AUTO_OBSERVE_DONE', 'connected=true target-server=matched via=' +
              (actualServerId === targetServerId ? 'exact-id' : mergeConfirmed ? 'original-role-merge' : 'name-only') +
              ' scene=' + sceneName);
          }
          return connected === true && sceneName === 'scenes_main';
        } catch (error) {
          var errorType = String(error && error.name || 'Error').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || 'Error';
          if (errorType !== lastObserverError) {
            lastObserverError = errorType;
            report('AUTO_OBSERVE_ERROR', 'read-only observer error type=' + errorType);
          }
        }
      }
      var searchScene = null, searchFrames = [];
      function resetViewSearch() {
        searchScene = null;
        searchFrames = [];
      }
      function findView(scene) {
        // Charge resumed-path validation and every candidate, including holes/depth rejects.
        // Keep only the active DFS path (at most nine frames), never copy a child list.
        var budget = 256;
        if (searchScene !== scene) resetViewSearch();
        if (searchScene) {
          for (var i = 0; i < searchFrames.length; i++) {
            budget--;
            var frame = searchFrames[i], parent = i > 0 ? searchFrames[i - 1] : null;
            if (parent && parent.children[parent.next - 1] !== frame.node) {
              resetViewSearch();
              break;
            }
            var current = frame.node.children || null;
            if (current !== frame.children || (current && current.length || 0) !== frame.length) {
              resetViewSearch();
              break;
            }
          }
        }
        if (!searchScene) {
          searchScene = scene;
          budget--;
          var view = scene.getComponent && scene.getComponent('LoginScenes');
          if (view) { resetViewSearch(); return view; }
          var children = scene.children || null;
          searchFrames.push({node: scene, children: children, length: children && children.length || 0, next: 0});
        }
        while (searchFrames.length && budget > 0) {
          var top = searchFrames[searchFrames.length - 1];
          if (top.next >= top.length) { searchFrames.pop(); continue; }
          budget--;
          var node = top.children[top.next++], depth = searchFrames.length;
          if (!node || depth > 8) continue;
          var view = node.getComponent && node.getComponent('LoginScenes');
          if (view) { resetViewSearch(); return view; }
          var children = node.children || null;
          if (children && children.length) {
            searchFrames.push({node: node, children: children, length: children.length, next: 0});
          }
        }
        if (!searchFrames.length) resetViewSearch();
        return null;
      }
      var fallbackTimer = setInterval(function () {
        if (stopped) return;
        try {
          var cc = window.cc;
          var scene = cc && cc.director && cc.director.getScene ? cc.director.getScene() : null;
          if (!scene) { resetViewSearch(); return; }
          if (submitted) {
            resetViewSearch();
            observeAfterSubmit(scene);
            return;
          }
          var view = findView(scene);
          if (!view) return;
          if (!seenAt) seenAt = Date.now();
          var model = view.m_login;
          if (!model) { state('AUTO_WAIT', 'login model'); return; }
          // Resolve the real channel. Do not manufacture SDK identity or consent.
          var settings = window.__require && window.__require('GameSetting').default;
          var channel = settings && settings.deviceInfo && settings.deviceInfo.channel;
          if (!channel) { state('AUTO_WAIT', 'channel initialization'); return; }
          var isDev = channel === 'dev';
          if (!isDev && !(model.sdkuserdata && model.sdkuserdata.uid)) {
            state('AUTO_WAIT', 'SDK authentication');
            if (!sdkRequested && Date.now() - seenAt >= 5000 && typeof model.login === 'function') {
              sdkRequested = true;
              report('AUTO_SDK_LOGIN', 'request original SDK login once');
              model.login();
            }
            return;
          }
          if (!authAt) authAt = Date.now();
          var data = model.serverData;
          if (!data || !Array.isArray(data.serverlist) || !data.serverlist.length) {
            state('AUTO_WAIT', 'server list after authentication');
            // VERIFY already schedules getServerList; allow it to finish before one refresh.
            if (!listRequested && Date.now() - authAt >= 5000 && typeof view.getServerList === 'function') {
              listRequested = true;
              report('AUTO_SERVER_REFRESH', 'authenticated server-list refresh once');
              var pending = view.getServerList();
              if (pending && typeof pending.catch === 'function') {
                pending.catch(function () { stop('AUTO_FALLBACK_ERROR', 'server refresh rejected'); });
              }
            }
            return;
          }
          if (!isDev && !view.m_sdkSuss) { state('AUTO_WAIT', 'SDK verification flag'); return; }
          if (channel !== 'htsdk' && !(view.p_togXieyi && view.p_togXieyi.isChecked)) {
            state('AUTO_WAIT', 'existing agreement consent'); return;
          }
          if (view.p_nodeServerList && view.p_nodeServerList.active) {
            stop('AUTO_BLOCKED', 'manual server selection active'); return;
          }
          var key = typeof model.getStorageKey === 'function' ? model.getStorageKey() : '';
          var storage = cc.sys && cc.sys.localStorage;
          var saved = key && storage ? storage.getItem(key + '_serverid') : null;
          if (!saved || !/^[1-9][0-9]*$/.test(String(saved))) {
            stop('AUTO_BLOCKED', 'no saved server for authenticated account'); return;
          }
          var target = null;
          for (var i = 0; i < data.serverlist.length; i++) {
            if (String(data.serverlist[i].servid) === String(saved)) target = data.serverlist[i];
          }
          if (!target) { stop('AUTO_BLOCKED', 'saved server absent from current list'); return; }
          if (typeof view.onLogin !== 'function' || !view.p_btnLogin || !view.p_btnServer) {
            state('AUTO_WAIT', 'login controls initialization'); return;
          }
          // auto_entry=true sends servid=-1. Use the verified exact saved server instead.
          model.loginData = target;
          data.auto_entry = false;
          targetServerId = String(target.servid);
          targetServerName = String(target.sname || '').replace(/[\r\n|]/g, '_').slice(0, 64);
          lastObservedScene = String(scene.name || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
          submitted = true;
          report('AUTO_FALLBACK', 'submit saved server=' + targetServerId);
          if (readinessTimer !== null) clearTimeout(readinessTimer);
          observationTimer = setTimeout(function () {
            if (stopped) return;
            var mainConnected = false;
            try {
              var director = window.cc && window.cc.director;
              mainConnected = observeAfterSubmit(director && director.getScene());
            } catch (_) { /* No fresh scene: keep the generic timeout. */ }
            if (!stopped) stop('AUTO_TIMEOUT', mainConnected ? 'main connected; target server unverified' :
              'submitted; connection or target server not confirmed');
          }, 60000);
          if (typeof window.__blrInstallEnterProbe === 'function') window.__blrInstallEnterProbe();
          var result = view.onLogin();
          if (result && typeof result.catch === 'function') {
            result.catch(function () { stop('AUTO_FALLBACK_ERROR', 'login promise rejected'); });
          }
        } catch (error) {
          stop('AUTO_FALLBACK_ERROR', 'recovery exception type=' + String(error && error.name || 'Error'));
        }
      }, 500);
      readinessTimer = setTimeout(function () {
        if (!stopped && !submitted) stop('AUTO_TIMEOUT', 'readiness timeout');
      }, 60000);
      report('AUTO_ENTRY_READY', 'armed for recovery');
    })();
    """#
}

struct GameWebView: UIViewRepresentable {
    let session: AuthSession

    enum Stage {
        case bootstrap
        case game
    }

    final class Coordinator: NSObject, WKNavigationDelegate, WKScriptMessageHandler {
        let session: AuthSession
        var stage: Stage = .bootstrap
        // 进程被杀后置 true，下一次 main-frame 导航即"恢复加载"
        var recovering = false
        weak var webView: WKWebView?
        private var reloadObserver: NSObjectProtocol?
        private var pendingRecovery: DispatchWorkItem?
        private var recoveryRevision = 0
        private var gameSessionID: UUID?
        private var active = true

        init(session: AuthSession) {
            self.session = session
            super.init()
            reloadObserver = NotificationCenter.default.addObserver(
                forName: .blrManualReload, object: nil, queue: .main
            ) { [weak self] notification in
                guard let self = self, let webView = self.webView,
                      let sessionID = notification.object as? UUID,
                      sessionID == self.gameSessionID else { return }
                self.manualReload(webView)
            }
        }

        func bind(_ webView: WKWebView) {
            self.webView = webView
            gameSessionID = Telemetry.shared.recoverySessionID
        }

        private func isCurrent(_ webView: WKWebView) -> Bool {
            active && self.webView === webView && gameSessionID == Telemetry.shared.recoverySessionID
        }

        private func cancelPendingRecovery() {
            recoveryRevision += 1
            pendingRecovery?.cancel()
            pendingRecovery = nil
        }

        func deactivate() {
            active = false
            cancelPendingRecovery()
            if let observer = reloadObserver {
                NotificationCenter.default.removeObserver(observer)
                reloadObserver = nil
            }
        }

        private func manualReload(_ webView: WKWebView) {
            guard isCurrent(webView), Telemetry.shared.recoveryAutoStopped else { return }
            cancelPendingRecovery()
            Telemetry.shared.resetRecoveryBreaker()
            Telemetry.shared.recordEvent("RECOVERY_REARM manual")
            Telemetry.shared.autoReturnLabel = "待命中"
            Telemetry.shared.recoveryStatus = "手动重载中"
            if stage == .bootstrap {
                webView.loadHTMLString("<!doctype html><html><body></body></html>",
                                       baseURL: URL(string: "http://106.53.4.243:81/")!)
                return
            }
            let dpr = Coordinator.dprForKillCount(Telemetry.shared.killCount, ceiling: Telemetry.shared.recoveryDPRCeiling)
            Telemetry.shared.invalidateSample(target: dpr + "x")
            recovering = true
            Telemetry.shared.recordEvent("RECOVERY_MANUAL_RELOAD target=\(dpr)x auto=1")
            webView.load(URLRequest(url: Coordinator.gameURL(dpr: dpr, autoReturn: true)))
        }

        deinit {
            pendingRecovery?.cancel()
            if let reloadObserver = reloadObserver {
                NotificationCenter.default.removeObserver(reloadObserver)
            }
        }

        // 页面导航侦探：区分「游戏 JS 主动跳转」与「进程被杀后的恢复加载」
        func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            guard isCurrent(webView) else { decisionHandler(.cancel); return }
            if navigationAction.targetFrame?.isMainFrame ?? true {
                if pendingRecovery != nil {
                    cancelPendingRecovery()
                    Telemetry.shared.recoveryStatus = ""
                }
                let url = navigationAction.request.url
                if stage == .game {
                    let kind = recovering ? "RECOVER" : "NAV"
                    let target = url.flatMap { URLComponents(url: $0, resolvingAgainstBaseURL: false) }?.queryItems?.first { $0.name == "blr_dpr" }?.value
                    Telemetry.shared.recordEvent("\(kind) target=\(target ?? "stored")x \(Telemetry.safeURL(url))")
                    Telemetry.shared.invalidateSample(target: target.map { $0 + "x" })
                    recovering = false
                }
            }
            decisionHandler(.allow)
        }

        func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
            guard message.name == "blr", let webView = message.webView, isCurrent(webView) else { return }
            if let packet = message.body as? [String: Any] {
                Telemetry.shared.receive(packet, mainFrame: message.frameInfo.isMainFrame)
            } else if let body = message.body as? String {
                Telemetry.shared.recordEvent(String(body.prefix(4096)))
            }
        }

        func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
            Telemetry.shared.recordEvent("COMMIT \(Telemetry.safeURL(webView.url))")
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            recordNavigationFailure(error)
        }

        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
            recordNavigationFailure(error)
        }

        private func recordNavigationFailure(_ error: Error) {
            let failure = error as NSError
            Telemetry.shared.recordEvent("NAV_FAIL code=\(failure.code)", detail: ["domain": failure.domain, "message": failure.localizedDescription])
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            guard isCurrent(webView) else { return }
            Telemetry.shared.recordEvent("FINISH \(Telemetry.safeURL(webView.url))")
            switch stage {
            case .bootstrap:
                stage = .game

                let script = """
                (function () {
                  try {
                    localStorage.setItem('devuid', \(escape(session.uid)));
                    localStorage.setItem('SDK_UID', \(escape(session.uid)));
                    localStorage.setItem('dev_check_name', \(escape(session.username)));
                    localStorage.setItem('dev_check_pwd', \(escape(session.password.isEmpty ? "1" : session.password)));
                  } catch (e) {}
                })();
                """

                webView.evaluateJavaScript(script) { [weak self, weak webView] _, _ in
                    DispatchQueue.main.async { [weak self, weak webView] in
                        guard let self = self, let webView = webView, self.isCurrent(webView),
                              !Telemetry.shared.recoveryAutoStopped else { return }
                        webView.load(URLRequest(url: Coordinator.gameURL()))
                    }
                }
            case .game:
                let script = """
                (function () {
                  try {
                    // Error observers are installed at document start by diagnosticScript.
                    function optimizePerformance() {
                      try {
                        if (window.cc && cc.game && cc.game.setFrameRate) cc.game.setFrameRate(30);
                        if (window.cc && cc.view && cc.view.enableRetina) cc.view.enableRetina(true);
                      } catch (e) {}
                    }
                    optimizePerformance();
                    setTimeout(optimizePerformance, 1000);
                    setTimeout(optimizePerformance, 3000);
                    // Preserve the previous optimization; its effect is not established by this probe.
                    try {
                      if (window.cc && cc.macro) cc.macro.CLEANUP_IMAGE_CACHE = true;
                    } catch (e) {}
                  } catch (e) {}
                })();
                """
                webView.evaluateJavaScript(script, completionHandler: nil)
                if !Telemetry.shared.recoveryAutoStopped {
                    Telemetry.shared.recoveryStatus = ""
                    Telemetry.shared.attach(webView)
                }
            }
        }

        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
            DispatchQueue.main.async { [weak self, weak webView] in
                guard let self = self, let webView = webView, self.isCurrent(webView) else { return }
                self.cancelPendingRecovery()
                Telemetry.shared.detach(webView)
                Telemetry.shared.recordKill()
                let cycle = Telemetry.shared.consecutiveKills
                let dpr = Coordinator.dprForKillCount(Telemetry.shared.killCount, ceiling: Telemetry.shared.recoveryDPRCeiling)
                Telemetry.shared.invalidateSample(target: dpr + "x")
                guard self.stage == .game, cycle < Telemetry.autoStopThreshold else {
                    self.recovering = false
                    Telemetry.shared.recoveryAutoStopped = true
                    Telemetry.shared.recoveryStatus = self.stage == .bootstrap
                        ? "初始化进程终止 · 请手动重试"
                        : "本轮终止 \(cycle) 次 · 已停止自动重载"
                    Telemetry.shared.autoReturnLabel = "已暂停"
                    Telemetry.shared.recordEvent("RECOVERY_AUTO_STOP cycle=\(cycle) threshold=\(Telemetry.autoStopThreshold) dpr=\(dpr)x auto=0",
                                                detail: ["consecutiveKills": cycle, "killCount": Telemetry.shared.killCount])
                    return
                }

                let delay = Coordinator.recoveryDelay(for: cycle)
                let expectedRevision = self.recoveryRevision
                Telemetry.shared.autoReturnLabel = "待命中"
                Telemetry.shared.recoveryStatus = "等待 \(Int(delay)) 秒后重载（本轮第 \(cycle) 次）"
                Telemetry.shared.recordEvent("RECOVERY_REQUEST target=\(dpr)x auto=1 cycle=\(cycle) backoff=\(delay)s",
                                            detail: ["consecutiveKills": cycle, "backoffSec": delay])
                let task = DispatchWorkItem { [weak self, weak webView] in
                    guard let self = self, let webView = webView, self.isCurrent(webView),
                          self.recoveryRevision == expectedRevision,
                          !Telemetry.shared.recoveryAutoStopped else { return }
                    self.pendingRecovery = nil
                    self.recovering = true
                    Telemetry.shared.recoveryStatus = "自动重载中（本轮第 \(cycle) 次）"
                    webView.load(URLRequest(url: Coordinator.gameURL(dpr: dpr, autoReturn: true)))
                }
                self.pendingRecovery = task
                DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: task)
            }
        }

        static func recoveryDelay(for cycle: Int) -> TimeInterval {
            switch cycle {
            case 1: return 2
            case 2: return 5
            default: return 0
            }
        }

        // 阶梯只作为上限，不能提高本会话已观测或已请求的更低 DPR。
        // 页面启动脚本再与持久值取最小值，覆盖首个采样前终止的情况。
        static func dprForKillCount(_ count: Int, ceiling: Double? = nil) -> String {
            let tier: Double = count <= 1 ? 1.5 : (count == 2 ? 1.25 : 1.0)
            guard let ceiling = ceiling, ceiling.isFinite, ceiling > 0, ceiling <= 4 else {
                return tier == 1 ? "1" : String(tier)
            }
            let selected = min(tier, ceiling)
            return selected == 1 ? "1" : String(selected)
        }

        static func gameURL(dpr: String? = nil, autoReturn: Bool = false) -> URL {
            var components = URLComponents(string: "http://106.53.4.243:81/index.html")!
            var items = [
                URLQueryItem(name: "client", value: "20260907-3"),
                URLQueryItem(name: "t", value: String(Int(Date().timeIntervalSince1970 * 1000)))
            ]
            if let d = dpr {
                items.append(URLQueryItem(name: "blr_dpr", value: d))
            }
            if autoReturn {
                items.append(URLQueryItem(name: "blr_auto", value: "1"))
            }
            components.queryItems = items
            return components.url!
        }
    }

    func makeCoordinator() -> Coordinator {
        Coordinator(session: session)
    }

    func makeUIView(context: Context) -> WKWebView {
        Telemetry.shared.beginGameSession()
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .default()
        configuration.processPool = Self.sharedProcessPool
        configuration.allowsInlineMediaPlayback = true
        configuration.mediaTypesRequiringUserActionForPlayback = []

        // dprScript：恢复 URL 与有效持久值取最小值，绝不提高已有更低 DPR。
        // 存储读写失败不阻断 URL 限制；无有效值时保持默认 2。
        let dprScript = WKUserScript(
            source: "(function(){try{function valid(v){return typeof v==='number'&&isFinite(v)&&v>0&&v<=4;}var m=location.href.match(/[?&]blr_dpr=([^&#]+)/);var r=m?Number(m[1]):NaN;var s=NaN;try{s=Number(localStorage.getItem('blr_dpr'));}catch(e){}var d=valid(r)?r:2;if(valid(s))d=Math.min(d,s);if(d<2){try{localStorage.setItem('blr_dpr',String(d));}catch(e){}Object.defineProperty(window,'devicePixelRatio',{get:function(){return d;},configurable:true});}}catch(e){}})();",
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        )
        // 事件侦探脚本：WS 断连 / SPA 路由跳转 / 页面卸载 / href 变化，全部上报 HUD。
        // 区分「进程被杀（KILL 红条）」「游戏主动跳转（SPA/LOC）」「服务器踢线（WS close）」。
        let spyScript = WKUserScript(
            source: """
            (function () {
              try {
                if (window.__blrSpyHooked) return;
                window.__blrSpyHooked = true;
                function blrEvent(text) {
                  try { window.webkit.messageHandlers.blr.postMessage(window.__blrSafeText ? window.__blrSafeText(text) : 'EVENT'); } catch (e) {}
                }
                window.__blrEvent = blrEvent;
                // WebSocket 断线
                var OrigWS = window.WebSocket;
                window.WebSocket = function (url, protocols) {
                  var ws = (protocols !== undefined) ? new OrigWS(url, protocols) : new OrigWS(url);
                  var host = '';
                  try { host = String(url).split('//')[1] || String(url); host = host.split('/')[0]; } catch (e) {}
                  ws.addEventListener('close', function (e) {
                    blrEvent('WS c=' + e.code + ' ' + host.substring(0, 20));
                  });
                  return ws;
                };
                window.WebSocket.prototype = OrigWS.prototype;
                window.WebSocket.CONNECTING = OrigWS.CONNECTING;
                window.WebSocket.OPEN = OrigWS.OPEN;
                window.WebSocket.CLOSING = OrigWS.CLOSING;
                window.WebSocket.CLOSED = OrigWS.CLOSED;
                Object.defineProperty(window.WebSocket, 'prototype', { value: OrigWS.prototype });
                // SPA 内部路由（pushState/replaceState）
                ['pushState', 'replaceState'].forEach(function (name) {
                  var orig = history[name];
                  history[name] = function () {
                    try { blrEvent('SPA ' + window.__blrSafeURL(arguments[2] || location.href)); } catch (e) {}
                    return orig.apply(history, arguments);
                  };
                });
                window.addEventListener('popstate', function () {
                  blrEvent('SPA popstate ' + location.pathname);
                });
                // 页面即将卸载（location 赋值 / 刷新）
                window.addEventListener('beforeunload', function () {
                  blrEvent('UNLOAD 页面即将跳转');
                });
                // href 轮询兜底
                var lastHref = location.href;
                setInterval(function () {
                  try {
                    if (location.href !== lastHref) {
                      lastHref = location.href;
                      blrEvent('LOC ' + window.__blrSafeURL(location.href));
                    }
                  } catch (e) {}
                }, 800);
              } catch (e) {}
            })();
            """,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        )
        configuration.userContentController.addUserScript(WKUserScript(
            source: GameDiagnosticProbe.script, injectionTime: .atDocumentStart, forMainFrameOnly: false))
        // 自动回服：仅在进程终止后的恢复 URL（blr_auto=1）中生效，首次冷启动完全不干预。
        configuration.userContentController.addUserScript(WKUserScript(
            source: GameAutoReturn.script, injectionTime: .atDocumentStart, forMainFrameOnly: false))
        configuration.userContentController.addUserScript(dprScript)
        configuration.userContentController.addUserScript(spyScript)
        configuration.userContentController.add(context.coordinator, name: "blr")

        let webView = WKWebView(frame: .zero, configuration: configuration)
        context.coordinator.bind(webView)
        webView.navigationDelegate = context.coordinator
        webView.backgroundColor = .black
        webView.isOpaque = true
        webView.scrollView.isScrollEnabled = false
        webView.scrollView.bounces = false
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        return webView
    }

    static let sharedProcessPool = WKProcessPool()

    static func dismantleUIView(_ webView: WKWebView, coordinator: Coordinator) {
        coordinator.deactivate()
        Telemetry.shared.detach(webView)
        webView.stopLoading()
        webView.navigationDelegate = nil
        webView.configuration.userContentController.removeScriptMessageHandler(forName: "blr")
        coordinator.webView = nil
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        guard context.coordinator.stage == .bootstrap, webView.url == nil else { return }
        webView.loadHTMLString(
            "<!doctype html><html><body></body></html>",
            baseURL: URL(string: "http://106.53.4.243:81/")!
        )
    }
}

// MARK: - 顶部观测浮层（不拦截触摸，纯展示）

private struct DiagnosticExport: Identifiable {
    let id = UUID()
    let url: URL
}

private struct DiagnosticShareSheet: UIViewControllerRepresentable {
    let url: URL
    func makeUIViewController(context: Context) -> UIActivityViewController {
        UIActivityViewController(activityItems: [url], applicationActivities: nil)
    }
    func updateUIViewController(_ uiViewController: UIActivityViewController, context: Context) {}
}

struct GameHUD: View {
    @ObservedObject var telemetry = Telemetry.shared
    @State private var export: DiagnosticExport?
    @State private var exporting = false

    var body: some View {
        VStack(spacing: 2) {
            if telemetry.flashKill {
                Text(telemetry.recoveryAutoStopped
                     ? "WebContent终止 · 自动重载已暂停 #\(telemetry.killCount)"
                     : "WebContent终止 #\(telemetry.killCount) \(telemetry.lastKillAt)")
                    .font(.system(size: 10, weight: .semibold, design: .monospaced))
                    .foregroundColor(.white)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 4)
                    .background(Color(hex: 0xC0392B).opacity(0.88))
                    .cornerRadius(8)
            }
            // 事件流水：跳选区瞬间的判决书，最近 3 条
            ForEach(Array(telemetry.events.prefix(3).enumerated()), id: \.offset) { _, line in
                Text(line)
                    .font(.system(size: 8, design: .monospaced))
                    .foregroundColor(eventColor(line))
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(Color.black.opacity(0.4))
                    .cornerRadius(4)
            }
            Text("autoreturn · 回服\(telemetry.autoReturnLabel) · 终止\(telemetry.killCount) · 目标\(telemetry.targetDPR) / 实测\(telemetry.dprLabel) · 画布\(telemetry.canvasLabel)")
                .font(.system(size: 8, design: .monospaced))
                .foregroundColor(Color.white.opacity(0.45))
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background(Color.black.opacity(0.35))
                .cornerRadius(4)
        }
        .frame(maxWidth: .infinity)
        .allowsHitTesting(false)
        .overlay(alignment: .bottomTrailing) {
            Button {
                exporting = true
                telemetry.exportLogs { result in
                    exporting = false
                    switch result {
                    case .success(let url): export = DiagnosticExport(url: url)
                    case .failure(let error): telemetry.logError = error.localizedDescription
                    }
                }
            } label: {
                Text(exporting ? "导出中" : "导出日志")
                    .font(.system(size: 10))
                    .padding(10)
                    .frame(minWidth: 64, minHeight: 44)
                    .background(Color.black.opacity(0.75))
                    .foregroundColor(.white)
                    .cornerRadius(8)
            }
            .disabled(exporting)
            .allowsHitTesting(true)
            .offset(x: 0, y: 46)
        }
        .overlay(alignment: .bottomLeading) {
            if !telemetry.recoveryStatus.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    Text(telemetry.recoveryStatus)
                        .font(.system(size: 10, weight: .semibold, design: .monospaced))
                        .foregroundColor(.white)
                        .fixedSize(horizontal: false, vertical: true)
                        .allowsHitTesting(false)
                    if telemetry.recoveryAutoStopped {
                        Button {
                            telemetry.rearmRecoveryManually()
                        } label: {
                            Text("手动重载")
                                .font(.system(size: 12, weight: .semibold))
                                .padding(.horizontal, 14)
                                .frame(minWidth: 88, minHeight: 44)
                                .background(Color(hex: 0x2ECC71))
                                .foregroundColor(.black)
                                .cornerRadius(8)
                        }
                        .allowsHitTesting(true)
                    }
                }
                .frame(maxWidth: 220, alignment: .leading)
                .padding(8)
                .background(Color.black.opacity(0.82))
                .cornerRadius(10)
                .offset(x: 8, y: 46)
            }
        }
        .sheet(item: $export) { item in DiagnosticShareSheet(url: item.url) }
        .alert("诊断日志", isPresented: Binding(get: { !telemetry.logError.isEmpty }, set: { if !$0 { telemetry.logError = "" } })) {
            Button("确定") { telemetry.logError = "" }
        } message: { Text(telemetry.logError) }
    }

    private func eventColor(_ line: String) -> Color {
        if line.contains("KILL") { return Color(hex: 0xE74C3C) }
        if line.hasPrefix("WS ") { return Color(hex: 0xF39C12) }
        if line.contains("JSERR") { return Color(hex: 0xE67E22) }
        if line.contains("AUTO_ENTRY") { return Color(hex: 0x2ECC71) }
        if line.hasPrefix("SPA") || line.hasPrefix("LOC") || line.hasPrefix("UNLOAD") { return Color(hex: 0x9B59B6) }
        return Color.white.opacity(0.55)
    }
}

private func escape(_ value: String) -> String {
    guard let data = try? JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed]),
          let text = String(data: data, encoding: .utf8) else {
        return "\"\""
    }
    return text
}
