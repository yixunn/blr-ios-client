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

// MARK: - 运行观测（进程回收 / JS 错误 / 可用内存）

final class Telemetry: ObservableObject {
    static let shared = Telemetry()

    @Published var availMB: Int = -1
    @Published var killCount: Int = 0
    @Published var lastKillAt: String = ""
    @Published var lastJSError: String = ""
    @Published var flashKill = false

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
        webView.evaluateJavaScript("try{localStorage.getItem('blr_last_error')||''}catch(e){''}") { value, _ in
            if let text = value as? String {
                DispatchQueue.main.async {
                    if self.lastJSError != text { self.lastJSError = text }
                }
            }
        }
    }

    func recordKill() {
        killCount += 1
        let formatter = DateFormatter()
        formatter.dateFormat = "HH:mm:ss"
        lastKillAt = formatter.string(from: Date())
        flashKill = true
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

    final class Coordinator: NSObject, WKNavigationDelegate {
        let session: AuthSession
        var stage: Stage = .bootstrap

        init(session: AuthSession) {
            self.session = session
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
                      } catch (_) {}
                    }, true);
                    window.addEventListener('unhandledrejection', function () {
                      try { localStorage.setItem('blr_last_error', 'promise rejection @' + new Date().toLocaleTimeString()); } catch (_) {}
                    });
                    function optimizePerformance() {
                      try {
                        if (window.cc && cc.game && cc.game.setFrameRate) cc.game.setFrameRate(30);
                        if (window.cc && cc.view && cc.view.enableRetina) cc.view.enableRetina(false);
                      } catch (e) {}
                    }
                    // 只在场景启动完成后释放零引用资源：上一场景战斗堆积此时必然无引用，
                    // 且新场景已就绪，不会撞异步加载队列（定时轮询会撞，已废弃）。
                    function scrubAfterScene() {
                      try {
                        if (window.cc && cc.assetManager && cc.assetManager.releaseUnusedAssets) cc.assetManager.releaseUnusedAssets();
                      } catch (e) {}
                    }
                    optimizePerformance();
                    setTimeout(optimizePerformance, 1000);
                    setTimeout(optimizePerformance, 3000);
                    try {
                      if (window.cc && cc.director && cc.director.on) {
                        cc.director.on(cc.Director.EVENT_AFTER_SCENE_LAUNCH, scrubAfterScene);
                      }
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
                Telemetry.shared.recordKill()
                // 直接重载游戏入口：localStorage 持久化凭据仍在，游戏自动登录。
                // 不用 reload() —— 避免 bootstrap 空壳页残留在导航栈导致的恢复失败。
                webView.load(URLRequest(url: Coordinator.gameURL()))
            }
        }

        static func gameURL() -> URL {
            var components = URLComponents(string: "http://106.53.4.243:81/index.html")!
            components.queryItems = [
                URLQueryItem(name: "client", value: "20260907-3"),
                URLQueryItem(name: "t", value: String(Int(Date().timeIntervalSince1970 * 1000)))
            ]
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

        let dprScript = WKUserScript(
            source: "try{Object.defineProperty(window,'devicePixelRatio',{get:function(){return 1;},configurable:true});}catch(e){}",
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        )
        configuration.userContentController.addUserScript(dprScript)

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
        VStack(spacing: 4) {
            if telemetry.flashKill {
                Text("⚠ 游戏引擎被系统回收 · 已自动恢复 #\(telemetry.killCount) \(telemetry.lastKillAt)")
                    .font(.system(size: 10, weight: .semibold, design: .monospaced))
                    .foregroundColor(.white)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 4)
                    .background(Color(hex: 0xC0392B).opacity(0.88))
                    .cornerRadius(8)
            }
            Text(hudLine)
                .font(.system(size: 9, design: .monospaced))
                .foregroundColor(Color.white.opacity(0.5))
                .padding(.horizontal, 8)
                .padding(.vertical, 3)
                .background(Color.black.opacity(0.35))
                .cornerRadius(6)
        }
        .allowsHitTesting(false)
    }

    private var hudLine: String {
        if telemetry.lastJSError.isEmpty {
            return "RAM \(telemetry.availMB)MB · 恢复\(telemetry.killCount) · JS错0"
        }
        return "RAM \(telemetry.availMB)MB · 恢复\(telemetry.killCount) · JS:\(telemetry.lastJSError)"
    }
}

private func escape(_ value: String) -> String {
    guard let data = try? JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed]),
          let text = String(data: data, encoding: .utf8) else {
        return "\"\""
    }
    return text
}
