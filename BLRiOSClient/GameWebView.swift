import SwiftUI
import UIKit
import WebKit
import os

struct AuthSession: Identifiable {
    let id = UUID()
    let uid: String
    let username: String
    let password: String
}

// MARK: - 运行观测（进程回收 / JS 错误 / 可用内存 / 统一事件流水）

final class Telemetry: ObservableObject {
    static let shared = Telemetry()

    @Published var availMB: Int = -1
    @Published var killCount: Int = 0
    @Published var lastKillAt: String = ""
    @Published var lastJSError: String = ""
    @Published var wsLastClose: String = ""
    @Published var flashKill = false
    // 当前画质档（devicePixelRatio），被杀后自动降档防连环杀
    @Published var dprLabel: String = "2x"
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

    private func poll() {
        availMB = Int(os_proc_available_memory() / 1_048_576)
        guard let webView = currentWebView else { return }
        webView.evaluateJavaScript("try{localStorage.getItem('blr_dpr')||'2'}catch(e){'2'}") { value, _ in
            if let text = value as? String, !text.isEmpty {
                DispatchQueue.main.async {
                    let label = text + "x"
                    if self.dprLabel != label { self.dprLabel = label }
                }
            }
        }
        webView.evaluateJavaScript("try{localStorage.getItem('blr_last_error')||''}catch(e){''}") { value, _ in
            if let text = value as? String {
                DispatchQueue.main.async {
                    if self.lastJSError != text { self.lastJSError = text }
                }
            }
        }
        webView.evaluateJavaScript("try{localStorage.getItem('blr_ws_last_close')||''}catch(e){''}") { value, _ in
            if let text = value as? String, !text.isEmpty {
                DispatchQueue.main.async {
                    if self.wsLastClose != text { self.wsLastClose = text }
                }
            }
        }
    }

    func recordEvent(_ text: String) {
        let formatter = DateFormatter()
        formatter.dateFormat = "HH:mm:ss"
        let line = formatter.string(from: Date()) + " " + text
        DispatchQueue.main.async {
            self.events.insert(line, at: 0)
            if self.events.count > 6 { self.events.removeLast() }
        }
    }

    func recordKill() {
        killCount += 1
        let formatter = DateFormatter()
        formatter.dateFormat = "HH:mm:ss"
        lastKillAt = formatter.string(from: Date())
        flashKill = true
        recordEvent("KILL #\(killCount) 引擎被系统回收")
        // 画质降档不在这里做：进程已死，JS 上下文不存在，localStorage 写入无效。
        // 降档由 webViewWebContentProcessDidTerminate 里随恢复 URL 参数（blr_dpr）传递。
        DispatchQueue.main.asyncAfter(deadline: .now() + 8) { [weak self] in
            self?.flashKill = false
        }
    }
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

        init(session: AuthSession) {
            self.session = session
        }

        // 页面导航侦探：区分「游戏 JS 主动跳转」与「进程被杀后的恢复加载」
        func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            if navigationAction.targetFrame?.isMainFrame ?? true {
                let url = navigationAction.request.url?.absoluteString ?? "?"
                if stage == .game {
                    let kind = recovering ? "RECOVER" : "NAV"
                    let short = url.count > 70 ? String(url.prefix(70)) + "…" : url
                    Telemetry.shared.recordEvent("\(kind) \(short)")
                    recovering = false
                }
            }
            decisionHandler(.allow)
        }

        func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
            guard message.name == "blr", let body = message.body as? String else { return }
            Telemetry.shared.recordEvent(body)
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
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

                webView.evaluateJavaScript(script) { _, _ in
                    DispatchQueue.main.async {
                        webView.load(URLRequest(url: Coordinator.gameURL()))
                    }
                }
            case .game:
                let script = """
                (function () {
                  try {
                    window.addEventListener('error', function (e) {
                      try {
                        var m = (e && e.message) ? e.message : 'script error';
                        localStorage.setItem('blr_last_error', m.substring(0, 60) + ' @' + new Date().toLocaleTimeString());
                        if (window.__blrEvent) window.__blrEvent('JSERR ' + m.substring(0, 50));
                      } catch (_) {}
                    }, true);
                    window.addEventListener('unhandledrejection', function (e) {
                      try {
                        var r = e && e.reason;
                        var m = (r && r.message) ? r.message : (r ? String(r) : 'promise rejection');
                        localStorage.setItem('blr_last_error', ('PREJ ' + m).substring(0, 60) + ' @' + new Date().toLocaleTimeString());
                        if (window.__blrEvent) window.__blrEvent('JSERR PREJ ' + m.substring(0, 44));
                      } catch (_) {}
                    });
                    function optimizePerformance() {
                      try {
                        if (window.cc && cc.game && cc.game.setFrameRate) cc.game.setFrameRate(30);
                        if (window.cc && cc.view && cc.view.enableRetina) cc.view.enableRetina(true);
                      } catch (e) {}
                    }
                    optimizePerformance();
                    setTimeout(optimizePerformance, 1000);
                    setTimeout(optimizePerformance, 3000);
                    // 纹理上传 GPU 后立即释放 CPU 侧图片缓存（官方宏，默认关闭）。
                    // 游戏图片是 CPU/GPU 双份存储，此开关砍掉一半 JS 堆占用，无副作用。
                    // 时机：页面 didFinish 时场景尚未启动，批量纹理还未加载，设置及时生效。
                    try {
                      if (window.cc && cc.macro) cc.macro.CLEANUP_IMAGE_CACHE = true;
                    } catch (e) {}
                  } catch (e) {}
                })();
                """
                webView.evaluateJavaScript(script, completionHandler: nil)
                Telemetry.shared.attach(webView)
            }
        }

        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
            DispatchQueue.main.async {
                self.recovering = true
                Telemetry.shared.recordKill()
                // 画质降档随恢复 URL 传递（进程死后 JS 上下文不可用，localStorage 写入无效）
                let dpr = Coordinator.dprForKillCount(Telemetry.shared.killCount)
                webView.load(URLRequest(url: Coordinator.gameURL(dpr: dpr)))
            }
        }

        // 自适应画质阶梯（原生侧传递，恢复 URL 参数直达，不再依赖被杀进程的 localStorage）：
        // 第 1 次被杀 -> 1.5x；第 2 次 -> 1.25x；第 3 次起 -> 1.0x
        static func dprForKillCount(_ count: Int) -> String {
            if count <= 1 { return "1.5" }
            if count == 2 { return "1.25" }
            return "1"
        }

        static func gameURL(dpr: String? = nil) -> URL {
            var components = URLComponents(string: "http://106.53.4.243:81/index.html")!
            var items = [
                URLQueryItem(name: "client", value: "20260907-3"),
                URLQueryItem(name: "t", value: String(Int(Date().timeIntervalSince1970 * 1000)))
            ]
            if let d = dpr {
                items.append(URLQueryItem(name: "blr_dpr", value: d))
            }
            components.queryItems = items
            return components.url!
        }
    }

    func makeCoordinator() -> Coordinator {
        Coordinator(session: session)
    }

    func makeUIView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .default()
        configuration.processPool = Self.sharedProcessPool
        configuration.allowsInlineMediaPlayback = true
        configuration.mediaTypesRequiringUserActionForPlayback = []

        // dprScript：优先读恢复 URL 的 blr_dpr 参数（原生侧阶梯降档通道），
        // 读到后写回 localStorage 持久化；无参数时回退 localStorage（默认 2）。
        let dprScript = WKUserScript(
            source: "try{var m=location.href.match(/[?&]blr_dpr=([\\d.]+)/);var d=m?parseFloat(m[1]):(parseFloat(localStorage.getItem('blr_dpr'))||2);if(d<2){try{localStorage.setItem('blr_dpr',String(d))}catch(e){}Object.defineProperty(window,'devicePixelRatio',{get:function(){return d;},configurable:true});}}catch(e){}",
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
                  try { window.webkit.messageHandlers.blr.postMessage(text); } catch (e) {}
                  try { localStorage.setItem('blr_events_log', text + ' @' + new Date().toLocaleTimeString()); } catch (e) {}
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
                    try { blrEvent('SPA ' + String(arguments[2] || '').substring(0, 60)); } catch (e) {}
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
                      blrEvent('LOC ' + location.href.substring(0, 70));
                    }
                  } catch (e) {}
                }, 800);
              } catch (e) {}
            })();
            """,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        )
        configuration.userContentController.addUserScript(dprScript)
        configuration.userContentController.addUserScript(spyScript)
        configuration.userContentController.add(context.coordinator, name: "blr")

        let webView = WKWebView(frame: .zero, configuration: configuration)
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

    func updateUIView(_ webView: WKWebView, context: Context) {
        guard context.coordinator.stage == .bootstrap, webView.url == nil else { return }
        webView.loadHTMLString(
            "<!doctype html><html><body></body></html>",
            baseURL: URL(string: "http://106.53.4.243:81/")!
        )
    }
}

// MARK: - 顶部观测浮层（不拦截触摸，纯展示）

struct GameHUD: View {
    @ObservedObject var telemetry = Telemetry.shared

    var body: some View {
        VStack(spacing: 2) {
            if telemetry.flashKill {
                Text("⚠ 游戏引擎被系统回收 · 已自动恢复 #\(telemetry.killCount) \(telemetry.lastKillAt)")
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
            Text("RAM \(telemetry.availMB)MB · 恢复\(telemetry.killCount) · 画质\(telemetry.dprLabel)")
                .font(.system(size: 8, design: .monospaced))
                .foregroundColor(Color.white.opacity(0.45))
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background(Color.black.opacity(0.35))
                .cornerRadius(4)
        }
        .allowsHitTesting(false)
    }

    private func eventColor(_ line: String) -> Color {
        if line.contains("KILL") { return Color(hex: 0xE74C3C) }
        if line.hasPrefix("WS ") { return Color(hex: 0xF39C12) }
        if line.contains("JSERR") { return Color(hex: 0xE67E22) }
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
