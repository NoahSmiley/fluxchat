import SwiftUI

/// The signed-in screen. The selected channel fills it, and the channel drawer slides in from
/// the left on a swipe right or the header's menu button.
struct MainView: View {
    @Environment(ChatState.self) private var chatState
    @Environment(VoiceState.self) private var voiceState

    @State private var isDrawerOpen = false
    @State private var isDragging = false
    @State private var dragOffset: CGFloat = 0
    @State private var showSettings = false
    @State private var openDM: DMChannel?

    private let drawerWidth: CGFloat = 280
    private let dragThreshold: CGFloat = 80
    private let drawerAnimation = Animation.spring(response: 0.3, dampingFraction: 0.85)

    var body: some View {
        GeometryReader { geometry in
            ZStack(alignment: .leading) {
                Theme.bgPrimary.ignoresSafeArea()

                ChannelDrawerView(
                    onSelectChannel: { channel in
                        Task { await chatState.selectChannel(channel.id) }
                        closeDrawer()
                    },
                    onSelectDM: { dm in
                        openDM = dm
                        closeDrawer()
                    },
                    onOpenSettings: {
                        closeDrawer()
                        showSettings = true
                    }
                )
                .frame(width: drawerWidth)
                .offset(x: drawerOffset)
                .ignoresSafeArea(.keyboard)
                .zIndex(2)

                content
                    .frame(width: geometry.size.width)
                    .offset(x: contentOffset)
                    .zIndex(0)

                Color.black.opacity(dimming)
                    .ignoresSafeArea()
                    .ignoresSafeArea(.keyboard)
                    .offset(x: contentOffset)
                    .allowsHitTesting(dimming > 0.05)
                    .onTapGesture(perform: closeDrawer)
                    .zIndex(1)
            }
            .gesture(drawerDrag)
            .animation(drawerAnimation, value: isDrawerOpen)
            .animation(drawerAnimation, value: isDragging)
        }
        .preferredColorScheme(.dark)
        .onAppear(perform: styleNavigationBars)
        .sheet(isPresented: $showSettings) {
            SettingsView()
        }
        .fullScreenCover(item: $openDM) { dm in
            NavigationStack {
                DMChatView(dmChannel: dm)
                    .toolbar {
                        ToolbarItem(placement: .topBarLeading) {
                            Button {
                                openDM = nil
                            } label: {
                                Image(systemName: "chevron.left")
                                    .font(.system(size: 16, weight: .semibold))
                                    .foregroundStyle(.white)
                            }
                        }
                    }
            }
            .preferredColorScheme(.dark)
        }
    }

    // MARK: - Content

    private var content: some View {
        ZStack(alignment: .bottom) {
            if let channel = chatState.selectedChannel {
                if channel.type == .voice {
                    VStack(spacing: 0) {
                        ChannelHeader(onMenu: openDrawer) {
                            ChannelTitle(icon: "speaker.wave.2", name: channel.name)
                            Spacer()
                        }
                        VoiceView(channel: channel)
                    }
                    .background(Theme.bgSecondary)
                } else {
                    ChatView(channel: channel, onOpenDrawer: openDrawer)
                }
            } else {
                emptyState
            }

            if voiceState.isConnected, chatState.selectedChannel?.type != .voice {
                VoiceBar {
                    if let channelId = voiceState.currentChannelId {
                        Task { await chatState.selectChannel(channelId) }
                    }
                }
                .padding(.bottom, 60) // clear of the message input
            }
        }
    }

    private var emptyState: some View {
        VStack(spacing: 0) {
            ChannelHeader(onMenu: openDrawer) {
                Spacer()
                FluxLogoView(size: 28)
                    .foregroundStyle(.white)
                Spacer()
                Color.clear.frame(width: 36, height: 36) // balances the menu button
            }

            VStack(spacing: 16) {
                Spacer()
                if chatState.servers.isEmpty {
                    ProgressView()
                        .tint(Theme.textSecondary)
                    Text("Loading...")
                        .font(.system(size: 14))
                        .foregroundStyle(Theme.textSecondary)
                } else {
                    FluxLogoView(size: 56)
                        .foregroundStyle(Theme.textMuted.opacity(0.5))
                    Text("Select a channel")
                        .font(.system(size: 16, weight: .medium))
                        .foregroundStyle(Theme.textSecondary)
                    Text("Swipe right or tap the menu to browse channels")
                        .font(.system(size: 13))
                        .foregroundStyle(Theme.textMuted)
                        .multilineTextAlignment(.center)
                        .padding(.horizontal, 40)
                }
                Spacer()
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Theme.bgSecondary)
    }

    // MARK: - Drawer

    private var contentOffset: CGFloat {
        if isDragging { return max(dragOffset, 0) }
        return isDrawerOpen ? drawerWidth : 0
    }

    private var drawerOffset: CGFloat {
        if isDragging && dragOffset > 0 { return dragOffset - drawerWidth }
        return isDrawerOpen ? 0 : -drawerWidth
    }

    private var dimming: Double {
        if isDragging && dragOffset > 0 { return Double(min(dragOffset / drawerWidth, 1)) * 0.5 }
        return isDrawerOpen ? 0.5 : 0
    }

    private var drawerDrag: some Gesture {
        DragGesture(minimumDistance: 20, coordinateSpace: .global)
            .onChanged { value in
                let x = value.translation.width
                if !isDragging {
                    guard abs(x) > abs(value.translation.height) * 1.2 else { return }
                    isDragging = true
                }
                if isDrawerOpen {
                    dragOffset = x < 0 ? drawerWidth + x : drawerWidth
                } else if x > 0 {
                    dragOffset = min(x, drawerWidth)
                }
            }
            .onEnded { value in
                let x = value.translation.width
                let velocity = value.predictedEndTranslation.width - x
                if isDrawerOpen {
                    isDrawerOpen = !(x < -dragThreshold || velocity < -200)
                } else if x > dragThreshold || velocity > 300 {
                    isDrawerOpen = true
                }
                isDragging = false
                dragOffset = 0
            }
    }

    private func openDrawer() {
        withAnimation(drawerAnimation) { isDrawerOpen = true }
    }

    private func closeDrawer() {
        withAnimation(drawerAnimation) { isDrawerOpen = false }
    }

    /// The settings and DM screens use system navigation bars; match them to the app.
    private func styleNavigationBars() {
        let appearance = UINavigationBarAppearance()
        appearance.configureWithOpaqueBackground()
        appearance.backgroundColor = UIColor(Theme.bgPrimary)
        appearance.shadowColor = UIColor(Theme.border)
        appearance.titleTextAttributes = [.foregroundColor: UIColor(Theme.textPrimary)]
        UINavigationBar.appearance().standardAppearance = appearance
        UINavigationBar.appearance().scrollEdgeAppearance = appearance
        UINavigationBar.appearance().compactAppearance = appearance
    }
}
