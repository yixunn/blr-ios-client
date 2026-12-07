import Foundation

enum APIError: LocalizedError {
    case badStatus(Int)
    case server(String)
    case decode

    var errorDescription: String? {
        switch self {
        case .badStatus(let code):
            return "服务器返回 HTTP \(code)"
        case .server(let msg):
            return msg
        case .decode:
            return "服务器响应格式异常"
        }
    }
}

enum AuthEndpoint: String {
    case login = "http://106.53.4.243:81/sdk-php/api/user_login.php"
    case register = "http://106.53.4.243:81/sdk-php/api/user_register.php"
}

struct AuthResponse: Decodable {
    let status: Int
    let uid: String
    let msg: String?

    enum CodingKeys: String, CodingKey {
        case status, uid, msg
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        status = try container.decode(Int.self, forKey: .status)

        if let stringValue = try? container.decode(String.self, forKey: .uid) {
            uid = stringValue
        } else if let intValue = try? container.decode(Int.self, forKey: .uid) {
            uid = String(intValue)
        } else {
            uid = ""
        }

        msg = try? container.decode(String.self, forKey: .msg)
    }
}

enum AuthService {
    static func authenticate(username: String,
                             password: String,
                             endpoint: AuthEndpoint) async throws -> AuthResponse {
        var request = URLRequest(url: URL(string: endpoint.rawValue)!)
        request.httpMethod = "POST"
        request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        request.timeoutInterval = 15

        let body = [
            "username=" + encoded(username),
            "password=" + encoded(password)
        ].joined(separator: "&")
        request.httpBody = Data(body.utf8)

        let (data, response) = try await URLSession.shared.dataTask(with: request)
        guard let http = response as? HTTPURLResponse else {
            throw APIError.badStatus(-1)
        }
        guard (200...299).contains(http.statusCode) else {
            throw APIError.badStatus(http.statusCode)
        }

        do {
            let result = try JSONDecoder().decode(AuthResponse.self, from: data)
            guard result.status == 1 else {
                throw APIError.server(result.msg ?? "操作失败")
            }
            return result
        } catch let error as APIError {
            throw error
        } catch {
            throw APIError.decode
        }
    }

    private static func encoded(_ value: String) -> String {
        value.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? ""
    }
}
