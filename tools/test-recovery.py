#!/usr/bin/env python3
"""Compile the real Swift Coordinator against deterministic WebKit/scheduler stubs.

This verifies native recovery control flow, not WebKit rendering, touch handling,
Jetsam, or a physical iPhone. Production Swift methods are extracted unchanged;
only DispatchQueue/DispatchWorkItem are replaced by controllable test doubles.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import shutil
import subprocess
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "BLRiOSClient/GameWebView.swift"

STUBS = r'''
import Foundation

protocol WKNavigationDelegate {}
protocol WKScriptMessageHandler {}
final class WKNavigation {}
final class WKFrameInfo { var isMainFrame = true }
enum WKNavigationActionPolicy { case allow, cancel }
final class WKNavigationAction {
    var targetFrame: WKFrameInfo? = WKFrameInfo()
    var request = URLRequest(url: URL(string: "http://fixture.invalid/")!)
}
final class WKUserContentController {}
final class WKScriptMessage {
    var name = "blr"
    var body: Any = ["kind": "PAGE"]
    var frameInfo = WKFrameInfo()
    weak var webView: WKWebView?
}
final class WKWebView {
    var url: URL?
    var loads: [URL] = []
    var htmlLoads = 0
    var holdEvaluation = false
    var evaluation: ((Any?, Error?) -> Void)?
    func load(_ request: URLRequest) { loads.append(request.url!); url = request.url }
    func loadHTMLString(_ html: String, baseURL: URL?) { htmlLoads += 1; url = baseURL }
    func evaluateJavaScript(_ script: String, completionHandler: ((Any?, Error?) -> Void)?) {
        if holdEvaluation { evaluation = completionHandler } else { completionHandler?(nil, nil) }
    }
}
struct TestDeadline {
    let value: Double
    static func now() -> Self { Self(value: TestQueue.main.now) }
    static func +(lhs: Self, rhs: Double) -> Self { Self(value: lhs.value + rhs) }
}
final class TestWorkItem {
    let block: () -> Void
    var cancelled = false
    init(block: @escaping () -> Void) { self.block = block }
    func cancel() { cancelled = true }
    func perform() { if !cancelled { block() } }
    func forceStaleDelivery() { block() }
}
final class TestQueue {
    static let main = TestQueue()
    var now: Double = 0
    var immediate: [() -> Void] = []
    var delayed: [(Double, TestWorkItem)] = []
    func async(execute: @escaping () -> Void) { immediate.append(execute) }
    func asyncAfter(deadline: TestDeadline, execute: TestWorkItem) { delayed.append((deadline.value, execute)) }
    func asyncAfter(deadline: TestDeadline, execute: @escaping () -> Void) {
        asyncAfter(deadline: deadline, execute: TestWorkItem(block: execute))
    }
    func drain() {
        while !immediate.isEmpty { let block = immediate.removeFirst(); block() }
    }
    func advance(_ seconds: Double) {
        now += seconds
        let due = delayed.filter { $0.0 <= now }
        delayed.removeAll { $0.0 <= now }
        for (_, work) in due { work.perform() }
        drain()
    }
    func reset() { now = 0; immediate = []; delayed = [] }
}
'''

TELEMETRY = r'''
final class Telemetry {
    static let shared = Telemetry()
    static let autoStopThreshold = 3
    var recoverySessionID = UUID()
    var recoveryAutoStopped = false
    var recoveryStatus = ""
    var consecutiveKills = 0
    var killCount = 0
    var recoveryDPRCeiling: Double?
    var targetDPR = ""
    var autoReturnLabel = ""
    var realmBaseline: [String: String]?
    var lastRealmComparison = ""
    var lastSample: [String: Any] = [:]
    weak var currentWebView: WKWebView?
    var lastKillAt = ""
    var flashKill = false
    var pressureCount = 0
    var lastPressureAt: TimeInterval?
    var events: [String] = []
    var received = 0
    static func safeURL(_ url: URL?) -> String { url?.path ?? "?" }
    func invalidateSample(target: String? = nil) { targetDPR = target ?? "" }
    func recordEvent(_ text: String, detail: [String: Any] = [:]) { events.append(text) }
    func receive(_ packet: [String: Any], mainFrame: Bool) { received += 1 }
    func attach(_ webView: WKWebView) { currentWebView = webView }
    func detach(_ webView: WKWebView) { if currentWebView === webView { currentWebView = nil } }
__METHODS__
__KILL__
}
'''

TESTS = r'''
struct TestFailure: Error, CustomStringConvertible { let description: String }
func expect(_ condition: @autoclosure () -> Bool, _ message: String) throws {
    if !condition() { throw TestFailure(description: message) }
}
var passed = 0, failed = 0
func test(_ name: String, _ body: () throws -> Void) {
    do { try body(); passed += 1; print("PASS " + name) }
    catch { failed += 1; print("FAIL " + name + " :: " + String(describing: error)) }
}
struct Fixture {
    let coordinator: GameWebView.Coordinator
    let webView: WKWebView
}
func fixture(bootstrap: Bool = false) -> Fixture {
    TestQueue.main.reset()
    let t = Telemetry.shared
    t.killCount = 0; t.events = []; t.received = 0
    t.beginGameSession()
    let web = WKWebView()
    let coordinator = GameWebView.Coordinator(session: AuthSession(uid: "fixture", username: "fixture", password: ""))
    coordinator.bind(web)
    coordinator.stage = bootstrap ? .bootstrap : .game
    t.attach(web)
    return Fixture(coordinator: coordinator, webView: web)
}
func kill(_ f: Fixture) {
    f.coordinator.webViewWebContentProcessDidTerminate(f.webView)
    TestQueue.main.drain()
}
func manual(_ id: UUID? = nil) {
    if let id = id { NotificationCenter.default.post(name: .blrManualReload, object: id) }
    else { Telemetry.shared.rearmRecoveryManually() }
    TestQueue.main.drain()
}
func query(_ web: WKWebView, _ name: String) -> String? {
    guard let url = web.loads.last else { return nil }
    return URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == name }?.value
}

test("first termination waits 2 seconds and suspends sampling") {
    let f = fixture(); kill(f)
    try expect(f.webView.loads.isEmpty, "must not reload immediately")
    try expect(Telemetry.shared.currentWebView == nil, "terminated view must not be polled")
    TestQueue.main.advance(1.9)
    try expect(f.webView.loads.isEmpty, "backoff must be respected")
    TestQueue.main.advance(0.1)
    try expect(f.webView.loads.count == 1, "exactly one automatic reload")
    try expect(query(f.webView, "blr_auto") == "1", "recovery must retain auto-return")
}
test("second termination waits 5 seconds") {
    let f = fixture(); kill(f); TestQueue.main.advance(2); kill(f)
    TestQueue.main.advance(4.9)
    try expect(f.webView.loads.count == 1, "second backoff must be respected")
    TestQueue.main.advance(0.1)
    try expect(f.webView.loads.count == 2, "second recovery must run once")
}
test("third termination opens breaker without reload") {
    let f = fixture()
    kill(f); TestQueue.main.advance(2); kill(f); TestQueue.main.advance(5)
    kill(f); TestQueue.main.advance(60)
    try expect(Telemetry.shared.recoveryAutoStopped, "third termination must pause")
    try expect(Telemetry.shared.consecutiveKills == 3, "session budget must retain count")
    try expect(f.webView.loads.count == 2, "third termination must not reload")
}
test("third termination cancels a previously scheduled recovery") {
    let f = fixture(); kill(f); kill(f)
    let stale = TestQueue.main.delayed.first { $0.0 == 5 }?.1
    kill(f); stale?.forceStaleDelivery(); TestQueue.main.advance(60)
    try expect(f.webView.loads.isEmpty, "cancelled delayed loads must not bypass breaker")
}
test("manual rearm resets budget but never raises lower DPR") {
    let f = fixture(); Telemetry.shared.recoveryDPRCeiling = 0.75
    kill(f); kill(f); kill(f); manual(); TestQueue.main.advance(60)
    try expect(f.webView.loads.count == 1, "manual must reload once")
    try expect(Telemetry.shared.consecutiveKills == 0, "manual resets session budget")
    try expect(!Telemetry.shared.recoveryAutoStopped, "manual must rearm breaker")
    try expect(query(f.webView, "blr_dpr") == "0.75", "manual must honor measured DPR ceiling")
}
test("manual action is ignored when breaker is not paused") {
    let f = fixture(); manual()
    try expect(f.webView.loads.isEmpty, "no extra load during active recovery")
}
test("manual double tap cannot start two loads") {
    let f = fixture(); kill(f); kill(f); kill(f); manual(); manual()
    try expect(f.webView.loads.count == 1, "duplicate manual notification must be ignored")
}
test("queued cancelled work is rejected after manual rearm") {
    let f = fixture(); kill(f)
    let stale = TestQueue.main.delayed.first { $0.0 == 2 }?.1
    kill(f); kill(f); manual(); stale?.forceStaleDelivery()
    try expect(f.webView.loads.count == 1, "revision must reject old work after reset")
}
test("deactivation cancels pending recovery") {
    let f = fixture(); kill(f); f.coordinator.deactivate(); TestQueue.main.advance(60)
    try expect(f.webView.loads.isEmpty, "disposed game must never reload")
}
test("deactivation before queued callback prevents counter mutation") {
    let f = fixture()
    f.coordinator.webViewWebContentProcessDidTerminate(f.webView)
    f.coordinator.deactivate(); TestQueue.main.drain()
    try expect(Telemetry.shared.killCount == 0, "disposed callback must not mutate shared telemetry")
}
test("old session work cannot affect a new authenticated game") {
    let f = fixture(); kill(f); Telemetry.shared.beginGameSession(); TestQueue.main.advance(60)
    try expect(f.webView.loads.isEmpty, "previous session delayed load must be rejected")
    try expect(Telemetry.shared.consecutiveKills == 0, "new session keeps fresh budget")
}
test("old termination callback cannot affect a new session") {
    let f = fixture(); Telemetry.shared.beginGameSession(); kill(f)
    try expect(Telemetry.shared.killCount == 0, "stale view cannot increment new session count")
}
test("manual notification is scoped to its own session") {
    let f = fixture(); kill(f); kill(f); kill(f); manual(UUID())
    try expect(f.webView.loads.isEmpty, "foreign session notification cannot reload")
    try expect(Telemetry.shared.recoveryAutoStopped, "foreign notification cannot reset breaker")
}
test("main-frame navigation cancels delayed recovery") {
    let f = fixture(); kill(f)
    var allowed = false
    f.coordinator.webView(f.webView, decidePolicyFor: WKNavigationAction()) { allowed = $0 == .allow }
    TestQueue.main.advance(60)
    try expect(allowed && f.webView.loads.isEmpty, "explicit navigation must not be overwritten")
}
test("stale navigation is cancelled exactly once") {
    let f = fixture(); f.coordinator.deactivate()
    var decisions: [WKNavigationActionPolicy] = []
    f.coordinator.webView(f.webView, decidePolicyFor: WKNavigationAction()) { decisions.append($0) }
    try expect(decisions.count == 1 && decisions[0] == .cancel, "stale navigation must be cancelled")
}
test("stale bridge messages cannot mutate new session telemetry") {
    let f = fixture(); Telemetry.shared.beginGameSession()
    let message = WKScriptMessage(); message.webView = f.webView
    f.coordinator.userContentController(WKUserContentController(), didReceive: message)
    try expect(Telemetry.shared.received == 0, "stale bridge message must be discarded")
}
test("bootstrap termination pauses instead of bypassing authentication") {
    let f = fixture(bootstrap: true); kill(f); TestQueue.main.advance(60)
    try expect(f.webView.loads.isEmpty && Telemetry.shared.recoveryAutoStopped, "bootstrap must not skip credentials")
    manual()
    try expect(f.webView.htmlLoads == 1, "manual bootstrap must restart credential initialization")
}
test("late bootstrap completion cannot reload a disposed view") {
    let f = fixture(bootstrap: true); f.webView.holdEvaluation = true
    f.coordinator.webView(f.webView, didFinish: WKNavigation())
    f.coordinator.deactivate(); f.webView.evaluation?(nil, nil); TestQueue.main.drain()
    try expect(f.webView.loads.isEmpty, "late async bootstrap completion must be rejected")
}
test("normal finish does not reset termination budget") {
    let f = fixture(); kill(f); TestQueue.main.advance(2)
    f.coordinator.webView(f.webView, didFinish: WKNavigation())
    try expect(Telemetry.shared.consecutiveKills == 1, "page load is not proof of sustained stability")
    try expect(Telemetry.shared.recoveryStatus.isEmpty, "completed load clears pending status")
}
test("DPR and delay boundaries are deterministic") {
    try expect(GameWebView.Coordinator.dprForKillCount(1) == "1.5", "first DPR tier")
    try expect(GameWebView.Coordinator.dprForKillCount(2) == "1.25", "second DPR tier")
    try expect(GameWebView.Coordinator.dprForKillCount(3) == "1", "third DPR tier")
    for value in [Double.nan, Double.infinity, -1, 0, 5] {
        try expect(GameWebView.Coordinator.dprForKillCount(3, ceiling: value) == "1", "invalid ceiling rejected")
    }
    try expect(GameWebView.Coordinator.recoveryDelay(for: 1) == 2, "first backoff")
    try expect(GameWebView.Coordinator.recoveryDelay(for: 2) == 5, "second backoff")
    try expect(GameWebView.Coordinator.recoveryDelay(for: 3) == 0, "no unreachable exponential claim")
}
print("RECOVERY_SUMMARY pass=\(passed) fail=\(failed)")
if failed > 0 { exit(1) }
'''


def make_harness(source: str, baseline: bool = False) -> str:
    coordinator = source[source.index("    enum Stage {"):source.index("    func makeCoordinator()")]
    methods = source[source.index("    func beginGameSession()"):source.index("    private func observeRealm")]
    kill = source[source.index("    func recordKill()"):source.index("\n}\n\n// Kept")]
    auth = source[source.index("extension Notification.Name"):source.index("// MARK: - 运行观测")]
    escape = source[source.index("private func escape("):]
    telemetry = TELEMETRY.replace("__METHODS__", methods).replace("__KILL__", kill)
    adapter = ""
    if baseline:
        # Old code has no explicit bind/deactivation API; the adapter reproduces its
        # old weak-webview wiring and absence of lifecycle cancellation, unchanged.
        if "func bind(" not in coordinator:
            adapter += "extension GameWebView.Coordinator { func bind(_ view: WKWebView) { self.webView = view } }\n"
        if "func deactivate(" not in coordinator:
            adapter += "extension GameWebView.Coordinator { func deactivate() {} }\n"
    combined = STUBS + auth + telemetry + "\nstruct GameWebView {\n" + coordinator + "}\n" + escape + adapter + TESTS
    return combined.replace("DispatchQueue", "TestQueue").replace("DispatchWorkItem", "TestWorkItem")


def run_swift(swift: str, source: str, path: Path, baseline: bool = False) -> subprocess.CompletedProcess[str]:
    path.write_text(make_harness(source, baseline), encoding="utf-8")
    return subprocess.run([swift, str(path)], text=True, encoding="utf-8", errors="replace", capture_output=True)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, default=SOURCE)
    parser.add_argument("--emit", type=Path)
    parser.add_argument("--baseline-ref")
    parser.add_argument("--json-out", type=Path)
    args = parser.parse_args()
    raw = args.source.read_bytes()
    source = raw.decode("utf-8")
    if args.emit:
        args.emit.write_text(make_harness(source), encoding="utf-8")
        print("SWIFT_HARNESS_EMITTED", args.emit)
        return 0
    swift = shutil.which("swift")
    if not swift:
        raise SystemExit("Swift compiler is required; run this on the macOS build worker")
    result = {"sourceSha256": hashlib.sha256(raw).hexdigest(), "scope": "real Swift Coordinator; WebKit and scheduler test doubles; no physical-device UI test"}
    with tempfile.TemporaryDirectory(prefix="blr-recovery-tests-") as temp:
        folder = Path(temp)
        if args.baseline_ref:
            if not re.fullmatch(r"[a-fA-F0-9]{40}", args.baseline_ref):
                raise SystemExit("baseline-ref must be a full commit SHA")
            spec = args.baseline_ref + ":BLRiOSClient/GameWebView.swift"
            old = subprocess.run(["git", "show", spec], cwd=ROOT, capture_output=True)
            if old.returncode:
                subprocess.run(["git", "fetch", "--no-tags", "origin", args.baseline_ref], cwd=ROOT, check=True)
                old = subprocess.run(["git", "show", spec], cwd=ROOT, capture_output=True, check=True)
            baseline = run_swift(swift, old.stdout.decode("utf-8"), folder / "before.swift", baseline=True)
            print("BASELINE_BEGIN\n" + baseline.stdout + "BASELINE_END", flush=True)
            if baseline.stderr:
                print(baseline.stderr, flush=True)
            matches = re.search(r"RECOVERY_SUMMARY pass=(\d+) fail=(\d+)", baseline.stdout)
            if baseline.returncode == 0 or not matches or int(matches[2]) < 1:
                raise SystemExit("Baseline must compile and reproduce at least one behavioral failure")
            result["baseline"] = {"commit": args.baseline_ref, "passed": int(matches[1]), "failed": int(matches[2]), "sourceSha256": hashlib.sha256(old.stdout).hexdigest()}
        final = run_swift(swift, source, folder / "after.swift")
        print("FINAL_BEGIN\n" + final.stdout + "FINAL_END", flush=True)
        if final.stderr:
            print(final.stderr, flush=True)
        matches = re.search(r"RECOVERY_SUMMARY pass=(\d+) fail=(\d+)", final.stdout)
        if final.returncode or not matches:
            return final.returncode or 1
        result["passed"], result["failed"] = int(matches[1]), int(matches[2])
        result["allPass"] = result["failed"] == 0
        if args.json_out:
            args.json_out.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return 0 if result["allPass"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
