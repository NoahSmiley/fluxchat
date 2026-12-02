import SwiftUI

@main
struct FluxChatApp: App {
    @State private var authState = AuthState()

    var body: some Scene {
        WindowGroup {
            ContentView()
                .environment(authState)
        }
    }
}
