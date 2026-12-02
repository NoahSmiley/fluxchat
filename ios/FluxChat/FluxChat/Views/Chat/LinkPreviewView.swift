import OSLog
import SwiftUI

/// A card for the first link in a message, built from the server's /link-preview. Previews are
/// kept for the life of the app, so scrolling back past a link does not fetch it again.
struct LinkPreviewView: View {
    let messageText: String

    @State private var preview: LinkPreview?
    @State private var isLoading = false

    @MainActor private static var cache: [String: LinkPreview] = [:]
    private static let linkDetector = try? NSDataDetector(types: NSTextCheckingResult.CheckingType.link.rawValue)

    var body: some View {
        Group {
            if let preview {
                card(preview)
            } else if isLoading {
                loadingPlaceholder
            }
        }
        .task(id: messageText) { await load() }
    }

    private func card(_ preview: LinkPreview) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            if let imageURL = preview.image.flatMap(URL.init(string:)) {
                AsyncImage(url: imageURL) { phase in
                    switch phase {
                    case .success(let image):
                        image
                            .resizable()
                            .scaledToFill()
                            .frame(maxWidth: .infinity)
                            .frame(height: 140)
                            .clipped()
                    case .failure:
                        EmptyView()
                    default:
                        Rectangle()
                            .fill(Color.white.opacity(0.03))
                            .frame(height: 140)
                            .overlay(ProgressView().tint(Theme.textMuted))
                    }
                }
            }

            VStack(alignment: .leading, spacing: 4) {
                if let domain = preview.domain {
                    Text(domain.uppercased())
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(Theme.textMuted)
                        .tracking(0.5)
                }
                if let title = preview.title, !title.isEmpty {
                    Text(title)
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(Theme.accent)
                        .lineLimit(2)
                }
                if let description = preview.description, !description.isEmpty {
                    Text(description)
                        .font(.system(size: 12))
                        .foregroundStyle(Theme.textSecondary)
                        .lineLimit(3)
                }
            }
            .padding(10)
        }
        .frame(maxWidth: 340, alignment: .leading)
        .background(Theme.bgTertiary)
        .clipShape(RoundedRectangle(cornerRadius: 8))
        .overlay(RoundedRectangle(cornerRadius: 8).stroke(Theme.border, lineWidth: 1))
        .padding(.top, 6)
    }

    private var loadingPlaceholder: some View {
        HStack(spacing: 8) {
            ProgressView()
                .tint(Theme.textMuted)
                .scaleEffect(0.7)
            Text("Loading preview...")
                .font(.system(size: 11))
                .foregroundStyle(Theme.textMuted)
        }
        .padding(8)
        .padding(.top, 4)
    }

    private func load() async {
        // An edit can remove or change the link.
        preview = nil
        guard let url = Self.firstLink(in: messageText) else { return }
        if let cached = Self.cache[url] {
            preview = cached
            return
        }

        isLoading = true
        defer { isLoading = false }
        do {
            let result = try await MessageAPI.getLinkPreview(url: url)
            Self.cache[url] = result
            preview = result
        } catch {
            Logger.chat.error("Link preview failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    private static func firstLink(in text: String) -> String? {
        linkDetector?.firstMatch(in: text, range: NSRange(text.startIndex..., in: text))?.url?.absoluteString
    }
}
