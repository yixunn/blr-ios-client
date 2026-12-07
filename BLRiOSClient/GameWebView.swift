import SwiftUI
import UIKit
import WebKit

struct AuthSession: Identifiable {
    let id = UUID()
    let uid: String
    let username: String
    let password: String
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
                  function optimizePerformance() {
                    try {
                      if (window.cc && cc.game && cc.game.setFrameRate) cc.game.setFrameRate(30);
                      if (window.cc && cc.view && cc.view.enableRetina) cc.view.enableRetina(false);
                    } catch (e) {}
                  }
                  optimizePerformance();
                  setTimeout(optimizePerformance, 1000);
                  setTimeout(optimizePerformance, 3000);
                })();
                """
                webView.evaluateJavaScript(script, completionHandler: nil)
            }
        }

        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
            DispatchQueue.main.async {
                webView.reload()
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

private func escape(_ value: String) -> String {
    guard let data = try? JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed]),
          let text = String(data: data, encoding: .utf8) else {
        return "\"\""
    }
    return text
}
