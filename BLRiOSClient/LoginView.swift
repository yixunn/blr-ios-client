import SwiftUI

struct LoginView: View {
    private enum Mode: String {
        case login = "登录"
        case register = "注册"
    }

    @State private var mode: Mode = .login
    @State private var username = ""
    @State private var password = ""
    @State private var remember = true
    @State private var message = ""
    @State private var busy = false
    @State private var session: AuthSession?

    private let store = CredentialStore()

    var body: some View {
        ZStack {
            Color(hex: 0x0E0D0B).ignoresSafeArea()
            LinearGradient(
                colors: [Color(hex: 0x2A2114), Color(hex: 0x0E0D0B).opacity(0.2)],
                startPoint: .top,
                endPoint: .bottom
            )
            .ignoresSafeArea()

            VStack(spacing: 24) {
                Spacer().frame(height: 40)

                VStack(spacing: 8) {
                    Text("新不良人 · 江湖归来")
                        .font(.system(size: 13, weight: .medium))
                        .foregroundColor(Color(hex: 0xC8A45C))
                    Text("帐 号 登 录")
                        .font(.system(size: 30, weight: .bold, design: .serif))
                        .foregroundColor(Color(hex: 0xF2D38A))
                    Text("ENTER THE JIANGHU")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundColor(Color(hex: 0x8C7A58))
                        .tracking(3)
                }

                VStack(spacing: 18) {
                    HStack(spacing: 0) {
                        segmentButton(.login)
                        segmentButton(.register)
                    }
                    .background(Color(hex: 0x1A1815))
                    .cornerRadius(10)

                    Toggle(isOn: $remember) {
                        Text("记住账号和密码")
                            .font(.system(size: 13))
                            .foregroundColor(Color(hex: 0xD8CBB0))
                    }
                    .toggleStyle(CheckboxToggleStyle())
                    .padding(.horizontal, 4)

                    field("请输入帐号", text: $username, secure: false)
                    field(mode == .login ? "请输入密码" : "密码至少4位", text: $password, secure: true)

                    Button(action: submit) {
                        ZStack {
                            LinearGradient(
                                colors: [Color(hex: 0xF7D98A), Color(hex: 0xD6A94E)],
                                startPoint: .leading,
                                endPoint: .trailing
                            )
                            .cornerRadius(10)

                            if busy {
                                ProgressView()
                                    .tint(Color(hex: 0x3A2A12))
                            } else {
                                Text("进入游戏")
                                    .font(.system(size: 17, weight: .bold))
                                    .foregroundColor(Color(hex: 0x2B1F0E))
                            }
                        }
                        .frame(height: 50)
                    }
                    .disabled(busy)

                    if !message.isEmpty {
                        Text(message)
                            .font(.system(size: 12))
                            .foregroundColor(Color(hex: 0xE5A7A7))
                            .multilineTextAlignment(.center)
                    }
                }
                .padding(24)
                .background(
                    RoundedRectangle(cornerRadius: 20)
                        .fill(Color(hex: 0x17150F).opacity(0.94))
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 20)
                        .stroke(Color(hex: 0xC8A45C).opacity(0.55), lineWidth: 1)
                )
                .padding(.horizontal, 28)

                Spacer()
            }
        }
        .onAppear(perform: restore)
        .overlay {
            if let activeSession = session {
                GameHostView(session: activeSession)
            }
        }
    }

    private func segmentButton(_ target: Mode) -> some View {
        Button {
            mode = target
            message = ""
        } label: {
            Text(target.rawValue)
                .font(.system(size: 15, weight: mode == target ? .bold : .regular))
                .foregroundColor(mode == target ? Color(hex: 0x3A2A12) : Color(hex: 0x9C8C6E))
                .frame(maxWidth: .infinity)
                .frame(height: 38)
                .background(mode == target ? Color(hex: 0xE8C46B) : Color.clear)
                .cornerRadius(10)
        }
    }

    private func field(_ placeholder: String, text: Binding<String>, secure: Bool) -> some View {
        Group {
            if secure {
                SecureField(placeholder, text: text)
            } else {
                TextField(placeholder, text: text)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled(true)
            }
        }
        .font(.system(size: 15))
        .foregroundColor(Color(hex: 0xF0E6D2))
        .padding(.horizontal, 12)
        .frame(height: 44)
        .background(Color(hex: 0x211E18))
        .cornerRadius(8)
        .overlay(
            RoundedRectangle(cornerRadius: 8)
                .stroke(Color(hex: 0x4A3F2B), lineWidth: 0.6)
        )
    }

    private func restore() {
        let saved = store.load()
        username = saved.username
        password = saved.password
        remember = saved.remember
    }

    private func submit() {
        let name = username.trimmingCharacters(in: .whitespacesAndNewlines)
        let pwd = password.trimmingCharacters(in: .whitespacesAndNewlines)

        guard !name.isEmpty, !pwd.isEmpty else {
            message = "请输入账号和密码"
            return
        }

        busy = true
        message = ""
        let endpoint: AuthEndpoint = mode == .login ? .login : .register

        Task {
            do {
                let result = try await AuthService.authenticate(username: name,
                                                                password: pwd,
                                                                endpoint: endpoint)
                store.save(username: name, password: pwd, remember: remember)
                await MainActor.run {
                    session = AuthSession(uid: result.uid, username: name, password: pwd)
                    busy = false
                }
            } catch {
                await MainActor.run {
                    message = error.localizedDescription
                    busy = false
                }
            }
        }
    }
}

private struct CheckboxToggleStyle: ToggleStyle {
    func makeBody(configuration: Configuration) -> some View {
        Button {
            configuration.isOn.toggle()
        } label: {
            HStack(spacing: 8) {
                Image(systemName: configuration.isOn ? "checkmark.square.fill" : "square")
                    .foregroundColor(configuration.isOn ? Color(hex: 0xE8C46B) : Color(hex: 0x6E6250))
                configuration.label
            }
        }
        .buttonStyle(.plain)
    }
}

struct GameHostView: View {
    let session: AuthSession

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()
            GameWebView(session: session)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .ignoresSafeArea(.all, edges: .all)
        }
        .ignoresSafeArea(.all, edges: .all)
        .statusBar(hidden: true)
        .overlay(alignment: .top) {
            GameHUD()
                .padding(.top, 6)
        }
    }
}

extension Color {
    init(hex: UInt32, alpha: Double = 1) {
        self.init(
            .sRGB,
            red: Double((hex >> 16) & 0xFF) / 255,
            green: Double((hex >> 8) & 0xFF) / 255,
            blue: Double(hex & 0xFF) / 255,
            opacity: alpha
        )
    }
}
