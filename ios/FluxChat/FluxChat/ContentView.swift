import SwiftUI

struct ContentView: View {
    @Environment(AuthState.self) private var authState

    var body: some View {
        Group {
            if authState.isLoading && authState.user == nil {
                ZStack {
                    Color.black.ignoresSafeArea()
                    ProgressView()
                        .progressViewStyle(.circular)
                        .tint(.white)
                        .scaleEffect(1.4)
                }
            } else if let session = authState.session {
                MainView()
                    .environment(session.chat)
                    .environment(session.crypto)
                    .environment(session.voice)
            } else {
                LoginView()
            }
        }
        .preferredColorScheme(.dark)
        .task {
            await authState.initialize()
        }
    }
}
