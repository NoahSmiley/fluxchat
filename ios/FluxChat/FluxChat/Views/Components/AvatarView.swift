import SwiftUI

/// A user's avatar image, over a circle in their avatar color with their initial.
struct AvatarView: View {
    let username: String
    let image: String?
    var size: CGFloat = 36

    var body: some View {
        ZStack {
            Circle()
                .fill(AvatarColor.color(for: username))

            Text(initial)
                .font(.system(size: size * 0.42, weight: .semibold, design: .rounded))
                .foregroundStyle(.white)

            if let url = imageURL {
                AsyncImage(url: url) { phase in
                    if let image = phase.image {
                        image
                            .resizable()
                            .scaledToFill()
                    }
                }
                .clipShape(Circle())
            }
        }
        .frame(width: size, height: size)
        .clipShape(Circle())
    }

    private var initial: String {
        username.trimmingCharacters(in: .whitespacesAndNewlines).first.map { String($0).uppercased() } ?? "?"
    }

    /// Avatars are stored as data URLs (uploads) or absolute URLs; anything else is a server path.
    private var imageURL: URL? {
        guard let image, !image.isEmpty else { return nil }
        if image.hasPrefix("data:") || image.hasPrefix("http") {
            return URL(string: image)
        }
        return URL(string: "\(Config.apiBase)/\(image)")
    }
}
