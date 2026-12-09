import Foundation

/// What was being written in each channel and thread, kept per account in a file of its own, so a
/// draft survives looking elsewhere, the app being closed, and the phone restarting. The desktop
/// keeps its drafts per window (Composer.tsx `drafts`); a phone's app is closed under it often,
/// so here they last. An empty draft is no draft.
@MainActor
public final class DraftStore {
    private var drafts: [String: String]
    private let file: URL?
    private var pendingWrite: Task<Void, Never>?
    /// How long writes wait for more typing before going to disk.
    private let delay: Duration

    /// `file`: where they are kept (nil keeps them in memory only, as a test may).
    public init(file: URL?, delay: Duration = .milliseconds(400)) {
        self.file = file
        self.delay = delay
        if let file, let data = try? Data(contentsOf: file),
           let saved = try? JSONDecoder().decode([String: String].self, from: data) {
            drafts = saved.filter { !Self.isBlank($0.value) }
        } else {
            drafts = [:]
        }
    }

    /// The draft for a channel or thread (or a thread being started, by its own key).
    public subscript(key: String) -> String? {
        get { drafts[key] }
        set {
            let value = newValue.flatMap { Self.isBlank($0) ? nil : $0 }
            guard drafts[key] != value else { return }
            drafts[key] = value
            scheduleWrite()
        }
    }

    /// Every conversation with a draft waiting.
    public var keys: Set<String> { Set(drafts.keys) }

    /// Writes now what is waiting (going to the background, signing out).
    public func flush() {
        pendingWrite?.cancel()
        pendingWrite = nil
        write()
    }

    /// Deletes every draft and the file: signing out leaves nothing of the account.
    public func forget() {
        pendingWrite?.cancel()
        pendingWrite = nil
        drafts = [:]
        if let file { try? FileManager.default.removeItem(at: file) }
    }

    private func scheduleWrite() {
        guard file != nil else { return }
        pendingWrite?.cancel()
        pendingWrite = Task { [weak self, delay] in
            try? await Task.sleep(for: delay)
            guard !Task.isCancelled else { return }
            self?.write()
        }
    }

    private func write() {
        guard let file else { return }
        if drafts.isEmpty {
            try? FileManager.default.removeItem(at: file)
            return
        }
        guard let data = try? JSONEncoder().encode(drafts) else { return }
        try? FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        try? data.write(to: file, options: [.atomic])
    }

    private static func isBlank(_ text: String) -> Bool {
        text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
}
