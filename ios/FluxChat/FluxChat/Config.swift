import Foundation

enum Config {
    /// A LAN address so a physical iPhone on the same Wi-Fi can reach a dev server.
    static let serverURL = "http://192.168.0.69:3001"
    static let apiBase = "\(serverURL)/api"
    static let gatewayURL = serverURL.replacingOccurrences(of: "http", with: "ws") + "/gateway"

    static let wsHeartbeatInterval: TimeInterval = 30
    static let wsReconnectBaseDelay: TimeInterval = 1
    static let wsReconnectMaxDelay: TimeInterval = 30

    static let keychainService = "com.flux.app"
}
