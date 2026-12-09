import AVFoundation
import FluxChat
import SwiftUI
import UIKit

@main
struct FluxApp: App {
    /// Notifications: the device token, pushes, taps (PushCenter).
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @State private var auth = AuthModel()

    init() {
        // Before anything reads the Keychain: what an earlier install left there goes.
        InstallCheck.run()
        // A reinstall starts with new call identities too (InstallCheck leaves those to the call):
        // an earlier install's never signs anything.
        CallIdentity.forgetEarlierInstalls()
        // Profile pictures and uploads come with long cache lifetimes: keep them across launches.
        URLCache.shared = URLCache(memoryCapacity: 32 << 20, diskCapacity: 200 << 20)
        // GIFs play muted in the list and must never stop someone's music: ambient mixes in.
        try? AVAudioSession.sharedInstance().setCategory(.ambient)
        Self.styleNavigationBars()
    }

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(auth)
                .preferredColorScheme(.dark)
                .tint(Theme.accent)
        }
    }

    /// The bar is the page's own graphite with a hairline under it, titled in Inter.
    private static func styleNavigationBars() {
        let bar = UINavigationBarAppearance()
        bar.configureWithOpaqueBackground()
        bar.backgroundColor = UIColor(Theme.bgPrimary)
        bar.shadowColor = UIColor(Theme.border)
        bar.titleTextAttributes = [
            .font: Inter.uiFont(15, .semibold),
            .foregroundColor: UIColor(Theme.textPrimary),
        ]
        let back = UIBarButtonItemAppearance()
        back.normal.titleTextAttributes = [.font: Inter.uiFont(15), .foregroundColor: UIColor(Theme.textSecondary)]
        bar.backButtonAppearance = back
        UINavigationBar.appearance().standardAppearance = bar
        UINavigationBar.appearance().scrollEdgeAppearance = bar
        UINavigationBar.appearance().compactAppearance = bar
        UINavigationBar.appearance().tintColor = UIColor(Theme.textSecondary)
    }
}

struct RootView: View {
    @Environment(AuthModel.self) private var auth
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        ZStack {
            Theme.bgPrimary.ignoresSafeArea()
            switch auth.phase {
            case .restoring:
                EmptyView()
            case .signedOut:
                SignInView()
            case .signedIn(let session):
                HomeShell()
                    .environment(session)
                    .environment(session.chat)
                    .id(session.me.id)
            }
        }
        #if DEBUG
        // For the end-to-end tests: there once the server can push to this phone, so a test
        // leaves the app only when a push can reach it.
        .overlay(alignment: .topLeading) {
            if HitchProbe.enabled {
                HitchProbeView().frame(width: 1, height: 1)
            }
            // What the app played (or, with -FluxSilent, would have), for the tests to read.
            Color.clear
                .frame(width: 1, height: 1)
                .accessibilityElement()
                .accessibilityLabel(Sounds.shared.log.joined(separator: ","))
                .accessibilityIdentifier("sound-log")
            if PushCenter.shared.isRegistered {
                Color.clear
                    .frame(width: 1, height: 1)
                    .accessibilityElement()
                    .accessibilityLabel("Push ready")
                    .accessibilityIdentifier("push-registered")
            }
        }
        #endif
        .task { await auth.restore() }
        .onChange(of: scenePhase) { _, phase in
            switch phase {
            case .active: auth.session?.enteredForeground()
            case .background: auth.session?.enteredBackground()
            default: break
            }
        }
    }
}
