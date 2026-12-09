import Foundation

enum AppConfig {
    /// The Flux server. Debug builds use the private dev stack (ios/scripts/devstack.sh), release
    /// builds flux.athion.me; a debug run can be pointed elsewhere with `-FluxServerURL <address>`.
    static var serverURL: URL {
        #if DEBUG
        if let override = UserDefaults.standard.string(forKey: "FluxServerURL"), let url = URL(string: override) {
            return url
        }
        #endif
        let configured = Bundle.main.object(forInfoDictionaryKey: "FluxServerURL") as? String
        return URL(string: configured ?? "https://flux.athion.me")!
    }

    /// Where Athion asks an account to sign in once before its password works in Flux
    /// (src/lib/athion.ts athionSignInUrl).
    static let athionLogin = URL(string: "https://athion.me/login")!

    /// `-FluxSilent YES` (debug builds): nothing plays sound. Tests and screenshots run with it, as
    /// the simulator plays through the Mac's speakers: videos start muted, and web players can't
    /// start at all.
    static var silent: Bool {
        #if DEBUG
        return UserDefaults.standard.bool(forKey: "FluxSilent")
        #else
        return false
        #endif
    }
}
