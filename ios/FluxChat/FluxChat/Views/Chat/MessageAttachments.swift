import SwiftUI

/// A message's attachments: images inline, other files as a name-and-size row.
struct MessageAttachments: View {
    let attachments: [Attachment]

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(attachments) { attachment in
                if attachment.isImage {
                    MessageImageView(attachment: attachment)
                } else {
                    fileRow(attachment)
                }
            }
        }
        .padding(.top, 4)
    }

    private func fileRow(_ attachment: Attachment) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "doc.fill")
                .foregroundStyle(Theme.textSecondary)
                .font(.system(size: 14))
            VStack(alignment: .leading, spacing: 1) {
                Text(attachment.filename)
                    .font(.system(size: 13))
                    .foregroundStyle(Theme.textPrimary.opacity(0.8))
                    .lineLimit(1)
                Text(formattedSize(attachment.size))
                    .font(.system(size: 11))
                    .foregroundStyle(Theme.textMuted)
            }
        }
        .padding(8)
        .background(Color.white.opacity(0.04))
        .clipShape(RoundedRectangle(cornerRadius: 6))
    }

    private func formattedSize(_ bytes: Int) -> String {
        if bytes < 1024 { return "\(bytes) B" }
        if bytes < 1024 * 1024 { return "\(bytes / 1024) KB" }
        return String(format: "%.1f MB", Double(bytes) / (1024 * 1024))
    }
}

/// An image attachment, at most 280pt wide in its own aspect ratio; tap to view full screen.
private struct MessageImageView: View {
    let attachment: Attachment

    @State private var image: UIImage?
    @State private var failed = false
    @State private var showFullScreen = false

    var body: some View {
        Group {
            if let image {
                let aspectRatio = image.size.width / max(image.size.height, 1)
                let width = min(image.size.width, 280)
                Image(uiImage: image)
                    .resizable()
                    .aspectRatio(contentMode: .fit)
                    .frame(width: width, height: width / aspectRatio)
                    .clipShape(RoundedRectangle(cornerRadius: 6))
                    .contentShape(Rectangle())
                    .onTapGesture { showFullScreen = true }
            } else if failed {
                VStack(spacing: 6) {
                    Image(systemName: "photo")
                        .font(.system(size: 24))
                        .foregroundStyle(Theme.textMuted)
                    Text("Failed to load image")
                        .font(.system(size: 12))
                        .foregroundStyle(Theme.textMuted)
                }
                .frame(width: 200, height: 100)
                .background(Color.white.opacity(0.04))
                .clipShape(RoundedRectangle(cornerRadius: 6))
            } else {
                RoundedRectangle(cornerRadius: 6)
                    .fill(Color.white.opacity(0.04))
                    .frame(width: 200, height: 160)
                    .overlay(
                        VStack(spacing: 8) {
                            ProgressView()
                                .tint(Theme.textMuted)
                            Text(attachment.filename)
                                .font(.system(size: 11))
                                .foregroundStyle(Theme.textMuted)
                                .lineLimit(1)
                        }
                    )
            }
        }
        .task { await load() }
        .fullScreenCover(isPresented: $showFullScreen) {
            FullScreenImageView(image: image, filename: attachment.filename)
        }
    }

    private func load() async {
        guard image == nil else { return }
        guard let url = attachment.url else {
            failed = true
            return
        }

        var request = URLRequest(url: url)
        if let token = KeychainStore.sessionToken {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }

        do {
            let (data, response) = try await URLSession.shared.data(for: request)
            let ok = (response as? HTTPURLResponse).map { (200...299).contains($0.statusCode) } ?? false
            if ok, let loaded = UIImage(data: data) {
                image = loaded
            } else {
                failed = true
            }
        } catch {
            // A cancelled load (the row went away) is retried when it reappears.
            if !Task.isCancelled {
                failed = true
            }
        }
    }
}

/// Pinch to zoom, drag down to dismiss.
private struct FullScreenImageView: View {
    let image: UIImage?
    let filename: String

    @Environment(\.dismiss) private var dismiss
    @State private var scale: CGFloat = 1
    @State private var lastScale: CGFloat = 1
    @State private var offset: CGSize = .zero

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()

            if let image {
                Image(uiImage: image)
                    .resizable()
                    .aspectRatio(contentMode: .fit)
                    .scaleEffect(scale)
                    .offset(offset)
                    .gesture(
                        MagnifyGesture()
                            .onChanged { value in
                                scale = lastScale * value.magnification
                            }
                            .onEnded { _ in
                                lastScale = scale
                                if scale < 1 {
                                    withAnimation {
                                        scale = 1
                                        lastScale = 1
                                    }
                                }
                            }
                    )
                    .gesture(
                        DragGesture()
                            .onChanged { value in
                                offset = value.translation
                            }
                            .onEnded { value in
                                if abs(value.translation.height) > 100 && scale <= 1 {
                                    dismiss()
                                } else {
                                    withAnimation { offset = .zero }
                                }
                            }
                    )
            }

            VStack {
                HStack {
                    Button {
                        dismiss()
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 16, weight: .semibold))
                            .foregroundStyle(.white)
                            .frame(width: 36, height: 36)
                            .background(Color.white.opacity(0.15))
                            .clipShape(Circle())
                    }

                    Spacer()

                    Text(filename)
                        .font(.system(size: 14))
                        .foregroundStyle(.white.opacity(0.7))
                        .lineLimit(1)

                    Spacer()

                    Color.clear.frame(width: 36, height: 36)
                }
                .padding(.horizontal, 16)
                .padding(.top, 8)

                Spacer()
            }
        }
        .preferredColorScheme(.dark)
        .statusBarHidden()
    }
}
