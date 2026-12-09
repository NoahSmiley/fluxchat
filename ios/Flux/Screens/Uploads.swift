import AVFoundation
import FluxChat
import FluxProtocol
import ImageIO
import Observation
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

/// Files picked for the next message, each uploaded as soon as it is picked, as the desktop does,
/// so Send only has to name them. Photos are made readable everywhere first: HEIC becomes JPEG
/// (Windows can't show HEIC) and where they were taken is taken out; videos become H.264 MP4.
@MainActor
@Observable
final class UploadQueue {
    struct Item: Identifiable {
        enum State: Equatable {
            case preparing
            case uploading(Double)
            case done(UploadedFile)
            case failed(String)
        }

        let id = UUID()
        var name: String
        var thumbnail: UIImage?
        var state: State = .preparing
    }

    /// Where a file came from, so a failed upload can go again from the start.
    private enum Source {
        case photo(PhotosPickerItem)
        case file(URL)
        case camera(UIImage)
    }

    private(set) var items: [Item] = []
    @ObservationIgnored private let api: APIClient
    @ObservationIgnored private var tasks: [UUID: Task<Void, Never>] = [:]
    @ObservationIgnored private var sources: [UUID: Source] = [:]

    init(api: APIClient) {
        self.api = api
    }

    var isEmpty: Bool { items.isEmpty }
    /// Send waits until every file is up.
    var isReady: Bool { items.allSatisfy { if case .done = $0.state { true } else { false } } }
    var uploadedIds: [String] {
        items.compactMap { if case .done(let file) = $0.state { file.id } else { nil } }
    }

    func add(_ pick: PhotosPickerItem) {
        start(Item(name: "Photo"), .photo(pick))
    }

    func add(file url: URL) {
        start(Item(name: url.lastPathComponent), .file(url))
    }

    func add(camera image: UIImage) {
        start(Item(name: "Photo", thumbnail: image), .camera(image))
    }

    /// A failed one goes again, from reading it on.
    func retry(_ id: UUID) {
        guard let source = sources[id], let index = items.firstIndex(where: { $0.id == id }), case .failed = items[index].state else { return }
        items[index].state = .preparing
        run(id, source)
    }

    private func start(_ item: Item, _ source: Source) {
        items.append(item)
        sources[item.id] = source
        run(item.id, source)
    }

    private func run(_ id: UUID, _ source: Source) {
        tasks[id]?.cancel()
        tasks[id] = Task { [weak self] in
            do {
                let prepared: Prepare.Prepared
                switch source {
                case .photo(let pick): prepared = try await Prepare.photo(pick)
                case .file(let url): prepared = try await Task.detached { try Prepare.file(url) }.value
                case .camera(let image): prepared = try await Task.detached { try Prepare.camera(image) }.value
                }
                guard !Task.isCancelled else { return }
                await self?.upload(id, prepared)
            } catch {
                switch source {
                case .photo: self?.fail(id, "Couldn't read that.")
                case .file: self?.fail(id, "Couldn't read that file.")
                case .camera: self?.fail(id, "Couldn't save that photo.")
                }
            }
        }
    }

    /// Cancels an upload under way, or takes a file out.
    func remove(_ id: UUID) {
        tasks.removeValue(forKey: id)?.cancel()
        sources[id] = nil
        items.removeAll { $0.id == id }
    }

    func clear() {
        for task in tasks.values { task.cancel() }
        tasks = [:]
        sources = [:]
        items = []
    }

    private func upload(_ id: UUID, _ prepared: Prepare.Prepared) async {
        defer { try? FileManager.default.removeItem(at: prepared.file) }
        update(id) {
            $0.name = prepared.filename
            if $0.thumbnail == nil { $0.thumbnail = prepared.thumbnail }
            $0.state = .uploading(0)
        }
        do {
            let file = try await api.upload(file: prepared.file, filename: prepared.filename, contentType: prepared.contentType) { [weak self] share in
                Task { @MainActor in self?.update(id) { if case .uploading = $0.state { $0.state = .uploading(share) } } }
            }
            update(id) { $0.state = .done(file) }
        } catch {
            fail(id, (error as? APIError)?.message ?? "Upload failed")
        }
    }

    private func fail(_ id: UUID, _ message: String) {
        update(id) { $0.state = .failed(message) }
    }

    private func update(_ id: UUID, _ change: (inout Item) -> Void) {
        guard let index = items.firstIndex(where: { $0.id == id }) else { return }
        change(&items[index])
    }
}

/// Turning what was picked into a file to upload.
enum Prepare {
    struct Prepared {
        let file: URL
        let filename: String
        let contentType: String
        let thumbnail: UIImage?
    }

    struct Unreadable: Error {}

    static func photo(_ pick: PhotosPickerItem) async throws -> Prepared {
        if pick.supportedContentTypes.contains(where: { $0.conforms(to: .movie) }) {
            guard let movie = try await pick.loadTransferable(type: Movie.self) else { throw Unreadable() }
            return try await video(movie.url)
        }
        guard let data = try await pick.loadTransferable(type: Data.self) else { throw Unreadable() }
        return try image(data, type: pick.supportedContentTypes.first)
    }

    /// A picture as it can go out (FluxChat's UploadPrep, tested there): HEIC as JPEG, GIFs as
    /// they are, and nothing of where it was taken.
    static func image(_ data: Data, type: UTType?) throws -> Prepared {
        let picture = try UploadPrep.picture(data, type: type)
        let file = temporary((picture.filename as NSString).pathExtension)
        try picture.data.write(to: file)
        let thumbnail = CGImageSourceCreateWithData(data as CFData, nil).flatMap(thumbnailImage)
        return Prepared(file: file, filename: picture.filename, contentType: picture.contentType, thumbnail: thumbnail)
    }

    /// A video as H.264 MP4 at up to 1080p, without where it was filmed: what every app can play.
    static func video(_ url: URL) async throws -> Prepared {
        let file = temporary("mp4")
        // FluxChat's UploadPrep, tested there: H.264, and nothing of where it was filmed.
        try await UploadPrep.video(url, to: file)
        try? FileManager.default.removeItem(at: url)
        let generator = AVAssetImageGenerator(asset: AVURLAsset(url: file))
        generator.appliesPreferredTrackTransform = true
        let still = try? await generator.image(at: .zero).image
        return Prepared(file: file, filename: "video.mp4", contentType: "video/mp4", thumbnail: still.map(UIImage.init(cgImage:)))
    }

    static func file(_ url: URL) throws -> Prepared {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        let copy = temporary(url.pathExtension)
        try FileManager.default.copyItem(at: url, to: copy)
        let type = UTType(filenameExtension: url.pathExtension)
        return Prepared(file: copy, filename: url.lastPathComponent,
                        contentType: type?.preferredMIMEType ?? "application/octet-stream", thumbnail: nil)
    }

    static func camera(_ image: UIImage) throws -> Prepared {
        guard let data = image.jpegData(compressionQuality: 0.85) else { throw Unreadable() }
        let file = temporary("jpg")
        try data.write(to: file)
        return Prepared(file: file, filename: "photo.jpg", contentType: "image/jpeg", thumbnail: image)
    }

    static func thumbnailImage(_ source: CGImageSource) -> UIImage? {
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceThumbnailMaxPixelSize: 240,
            kCGImageSourceCreateThumbnailWithTransform: true,
        ]
        return CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary).map(UIImage.init(cgImage:))
    }

    static func temporary(_ ext: String) -> URL {
        FileManager.default.temporaryDirectory.appending(path: "flux-\(UUID().uuidString).\(ext.isEmpty ? "bin" : ext)")
    }
}

/// A picked video, as a file of its own.
struct Movie: Transferable {
    let url: URL

    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(contentType: .movie) { movie in
            SentTransferredFile(movie.url)
        } importing: { received in
            let copy = Prepare.temporary(received.file.pathExtension)
            try FileManager.default.copyItem(at: received.file, to: copy)
            return Movie(url: copy)
        }
    }
}

/// The camera, for a photo to send.
struct CameraPicker: UIViewControllerRepresentable {
    let taken: (UIImage) -> Void
    @Environment(\.dismiss) private var dismiss

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let picker = UIImagePickerController()
        picker.sourceType = .camera
        picker.delegate = context.coordinator
        return picker
    }

    func updateUIViewController(_ controller: UIImagePickerController, context: Context) {}

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        let parent: CameraPicker

        init(_ parent: CameraPicker) {
            self.parent = parent
        }

        func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
            if let image = info[.originalImage] as? UIImage { parent.taken(image) }
            parent.dismiss()
        }

        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
            parent.dismiss()
        }
    }
}

/// The files picked for the next message, above the field: a picture or the file's name, how far
/// its upload is, and a way to take it out.
struct UploadTray: View {
    let queue: UploadQueue

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(queue.items) { item in
                    ZStack(alignment: .topTrailing) {
                        if case .failed = item.state {
                            // A failed one goes again on a tap.
                            Button { queue.retry(item.id) } label: { tile(item) }
                                .buttonStyle(.plain)
                                .accessibilityHint("Tries the upload again")
                                .accessibilityIdentifier("retry-upload")
                        } else {
                            tile(item)
                        }
                        Button { queue.remove(item.id) } label: {
                            IconView(icon: .close, size: 12)
                                .foregroundStyle(Theme.textPrimary)
                                .frame(width: 20, height: 20)
                                .background(Circle().fill(Theme.bgHover))
                                .overlay(Circle().strokeBorder(Theme.border))
                        }
                        .offset(x: 6, y: -6)
                        .accessibilityLabel(Self.isUnderWay(item.state) ? "Cancel \(item.name)" : "Remove \(item.name)")
                    }
                }
            }
            .padding(.horizontal, 12)
            .padding(.top, 14)
            .padding(.bottom, 8)
        }
    }

    private func tile(_ item: UploadQueue.Item) -> some View {
        ZStack {
            RoundedRectangle(cornerRadius: Theme.radiusSmall).fill(Theme.bgTertiary)
            if let thumbnail = item.thumbnail {
                Image(uiImage: thumbnail).resizable().scaledToFill()
            } else {
                VStack(spacing: 4) {
                    // The desktop's upload chip: the file's icon by its name (fileIcon("", name)).
                    IconView(icon: FileCard.icon(Attachment(id: "", uploaderId: "", filename: item.name, contentType: "", size: 0, createdAt: "")),
                             size: 18)
                    Text(item.name).type(.xs).lineLimit(1)
                }
                .foregroundStyle(Theme.textSecondary)
                .padding(6)
            }
            switch item.state {
            case .preparing:
                Theme.bgPrimary.opacity(0.5)
                ProgressView().controlSize(.small).tint(Theme.textPrimary)
            case .uploading(let share):
                Theme.bgPrimary.opacity(0.55)
                // How far, as a ring that fills, with the share in the middle.
                Circle().stroke(Theme.textPrimary.opacity(0.18), lineWidth: 3).frame(width: 30, height: 30)
                Circle()
                    .trim(from: 0, to: max(0.02, share))
                    .stroke(Theme.accent, style: StrokeStyle(lineWidth: 3, lineCap: .round))
                    .rotationEffect(.degrees(-90))
                    .frame(width: 30, height: 30)
                    .animation(.linear(duration: 0.15), value: share)
                Text("\(Int(share * 100))")
                    .font(Inter.font(10, .semibold))
                    .monospacedDigit()
                    .foregroundStyle(Theme.textPrimary)
            case .failed:
                Theme.dangerSoft
                VStack(spacing: 2) {
                    IconView(icon: .alert, size: 18).foregroundStyle(Theme.danger)
                    Text("Retry").font(Inter.font(10, .semibold)).foregroundStyle(Theme.danger)
                }
            case .done:
                EmptyView()
            }
        }
        .frame(width: 64, height: 64)
        .clipShape(RoundedRectangle(cornerRadius: Theme.radiusSmall))
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusSmall).strokeBorder(Theme.border))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(item.name)
        .accessibilityValue(Self.describe(item.state))
    }

    static func isUnderWay(_ state: UploadQueue.Item.State) -> Bool {
        switch state {
        case .preparing, .uploading: true
        case .done, .failed: false
        }
    }

    static func describe(_ state: UploadQueue.Item.State) -> String {
        switch state {
        case .preparing: "Preparing"
        // The desktop chip's words: "Uploading 42%".
        case .uploading(let share): "Uploading \(Int(share * 100))%"
        case .done: "Ready"
        case .failed(let message): message
        }
    }
}
