import OSLog

extension Logger {
    private static let subsystem = Bundle.main.bundleIdentifier ?? "com.flux.app.ios"

    static let auth = Logger(subsystem: subsystem, category: "auth")
    static let chat = Logger(subsystem: subsystem, category: "chat")
    static let crypto = Logger(subsystem: subsystem, category: "crypto")
    static let gateway = Logger(subsystem: subsystem, category: "gateway")
    static let voice = Logger(subsystem: subsystem, category: "voice")
}
