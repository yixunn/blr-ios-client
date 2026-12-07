import SwiftUI
import WebKit

struct AuthSession: Identifiable {
    let id = UUID()
    let uid: String
    let username: String
    let password: String
}

struct GameWebView: UIViewRepresentable {
    let session: AuthSession

    final class Coordinator {
        var didLoad = false
    }

    func makeCoordinator() -> Coordinator {
        Coordinator()
    }

    func makeUIView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .default()
        configuration.allowsInlineMediaPlayback = true
        configuration.mediaTypesRequiringUserActionForPlayback = []

        let credentialScript = """
        (function () {
          try {
            localStorage.setItem('devuid', \(js(session.uid)));
            localStorage.setItem('SDK_UID', \(js(session.uid)));
            localStorage.setItem('dev_check_name', \(js(session.username)));
            localStorage.setItem('dev_check_pwd', \(js(session.password.isEmpty ? "1" : session.password)));
          } catch (e) {}
        })();
        """
        let script = WKUserScript(source: credentialScript,
                                  injectionTime: .atDocumentStart,
                                  forMainFrameOnly: false)
        configuration.userContentController.addUserScript(script)

        let webView = WKWebView(frame: .zero, configuration: configuration)
        webView.backgroundColor = .black
        webView.isOpaque = true
        webView.scrollView.isScrollEnabled = false
        webView.scrollView.bounces = false
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        guard !context.coordinator.didLoad else { return }
        context.coordinator.didLoad = true

        var components = URLComponents(string: "http://106.53.4.243:81/index.html")!
        components.queryItems = [
            URLQueryItem(name: "client", value: "20260907-3"),
            URLQueryItem(name: "t", value: String(Int(Date().timeIntervalSince1970 * 1000)))
        ]
        webView.load(URLRequest(url: components.url!))
    }

    private func js(_ value: String) -> String {
        guard let data = try? JSONSerialization.data(withJSONObject: value, options: []),
              let text = String(data: data, encoding: .utf8) else {
            return "\"\""
        }
        return text
    }
}
