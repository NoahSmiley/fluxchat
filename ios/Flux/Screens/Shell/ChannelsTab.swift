import FluxChat
import FluxProtocol
import SwiftUI

/// The Channels tab: every channel, found by name in the field at the top as it is typed, the
/// categories folding with a tap on their names, each channel's active threads under it and the
/// rooms with who is in them. A channel opens over it, as one does from Home.
struct ChannelsScreen: View {
    @Environment(Navigator.self) private var nav
    @State private var query = ""

    var body: some View {
        VStack(spacing: 0) {
            ChannelFind(query: $query, inset: 16)
                .padding(.top, 6)
                .padding(.bottom, 2)
            ScrollView {
                ChannelList(style: .screen, query: query) { id in nav.push(id) }
                    .padding(.bottom, 16)
            }
            .scrollDismissesKeyboard(.immediately)
        }
        .background(Theme.bgPrimary)
        #if DEBUG
        // For looking at screens: `-FluxFind <words>` types them in the field.
        .onAppear {
            if query.isEmpty, let words = UserDefaults.standard.string(forKey: "FluxFind") { query = words }
        }
        #endif
    }
}
