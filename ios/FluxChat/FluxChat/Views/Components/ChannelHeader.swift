import SwiftUI

/// The bar along the top of the main screen: a menu button that opens the channel drawer,
/// followed by `content`, over a 1pt bottom border.
struct ChannelHeader<Content: View>: View {
    let onMenu: () -> Void
    @ViewBuilder let content: Content

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 12) {
                Button(action: onMenu) {
                    Image(systemName: "line.3.horizontal")
                        .font(.system(size: 20, weight: .medium))
                        .foregroundStyle(Theme.textPrimary)
                        .frame(width: 36, height: 36)
                }
                content
            }
            .padding(8)
            .background(Theme.bgPrimary)

            Rectangle()
                .fill(Theme.border)
                .frame(height: 1)
        }
    }
}

/// A channel's icon and name, for use in a `ChannelHeader`.
struct ChannelTitle: View {
    let icon: String
    let name: String

    var body: some View {
        HStack(spacing: 6) {
            Image(systemName: icon)
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(Theme.textSecondary)
            Text(name)
                .font(.system(size: 16, weight: .semibold))
                .foregroundStyle(Theme.textPrimary)
                .lineLimit(1)
        }
    }
}
