import Foundation

struct CredentialStore {
    private let defaults = UserDefaults.standard
    private let userKey = "blr_ios_username"
    private let passKey = "blr_ios_password"
    private let rememberKey = "blr_ios_remember"

    func load() -> (username: String, password: String, remember: Bool) {
        let remember = defaults.object(forKey: rememberKey) as? Bool ?? true
        let username = defaults.string(forKey: userKey) ?? ""
        let password = remember ? (defaults.string(forKey: passKey) ?? "") : ""
        return (username, password, remember)
    }

    func save(username: String, password: String, remember: Bool) {
        defaults.set(username, forKey: userKey)
        if remember {
            defaults.set(password, forKey: passKey)
        } else {
            defaults.removeObject(forKey: passKey)
        }
        defaults.set(remember, forKey: rememberKey)
    }
}
