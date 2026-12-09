import FluxDM
import FluxProtocol
import SwiftUI

// The DM keys' dialogs (src/components/dm-keys): the password, entered to unlock or to move the
// keys to a new one; the safety code; starting over or removing a computer again, confirmed with
// the password; putting this phone's keys back on a server gone behind. The password is typed
// here and handed to the keys for one flow: it is never kept, nor sent (only Flux's key from it).

/// A sheet's frame: a title, its words, what it asks for, and its buttons.
private struct DialogFrame<Content: View, Buttons: View>: View {
    let title: String
    /// The desktop's dialog closes by its X too (Dialog.tsx).
    var close: (() -> Void)?
    @ViewBuilder let content: () -> Content
    @ViewBuilder let buttons: () -> Buttons
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack(alignment: .top) {
                Text(title)
                    .type(.lg, .semibold)
                    .foregroundStyle(Theme.textPrimary)
                    .accessibilityAddTraits(.isHeader)
                Spacer(minLength: 8)
                Button { (close ?? { dismiss() })() } label: {
                    IconView(icon: .close, size: 18)
                        .foregroundStyle(Theme.textSecondary)
                        .frame(width: 32, height: 32)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Close")
                .padding(.top, -6)
            }
            content()
            HStack(spacing: 8) {
                Spacer(minLength: 0)
                buttons()
            }
            .padding(.top, 4)
        }
        .padding(.horizontal, 20)
        .padding(.top, 24)
        .padding(.bottom, 12)
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, alignment: .top)
        .modifier(FittedSheet())
    }
}

/// A sheet as tall as what it holds: no empty half-screen under a short dialog.
struct FittedSheet: ViewModifier {
    @State private var height: CGFloat = 320

    func body(content: Content) -> some View {
        content
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height = $0 }
            .frame(maxHeight: .infinity, alignment: .top)
            .background(Theme.bgSecondary)
            .presentationDetents([.height(height)])
            .presentationDragIndicator(.visible)
    }
}

/// A field's label above it (the desktop's DialogField).
private struct FieldLabel: View {
    let text: String

    var body: some View {
        Text(text).type(.sm, .medium).foregroundStyle(Theme.textSecondary).padding(.bottom, -10)
    }
}

private struct DialogText: View {
    let text: String

    var body: some View {
        Text(text)
            .type(.md)
            .foregroundStyle(Theme.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
    }
}

/// The password field, the same in every dialog.
private struct PasswordInput: View {
    @Binding var password: String
    let invalid: Bool
    let submit: () -> Void
    /// PasswordField's own "Your Athion password"; none under a "Your password" label (DialogField).
    var prompt = "Your Athion password"
    var label = "Password"
    @FocusState private var focused: Bool

    var body: some View {
        SecureField("", text: $password, prompt: Text(prompt).foregroundStyle(Theme.textMuted))
            .textContentType(.password)
            .type(.md)
            .foregroundStyle(Theme.textPrimary)
            .tint(Theme.accent)
            .focused($focused)
            .submitLabel(.go)
            .onSubmit(submit)
            .padding(.horizontal, 12)
            .frame(height: 44)
            .background(RoundedRectangle(cornerRadius: Theme.radiusMedium).fill(Theme.bgInput))
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusMedium).strokeBorder(invalid ? Theme.danger : (focused ? Theme.accentLine : Theme.border)))
            .accessibilityLabel(label)
            .accessibilityIdentifier("dialog-password")
            .onAppear { focused = true }
    }
}

/// Entering the password: to unlock, to set the account up, to move the keys to a changed password
/// or off a 0.7 recovery key, or to take an account's new key in.
struct PasswordSheet: View {
    enum Kind {
        case unlock, setUp, reset, moving, untrusted
    }

    let kind: Kind
    var onClose: () -> Void = {}
    @Environment(Session.self) private var session
    @Environment(\.dismiss) private var dismiss
    @State private var password = ""
    @State private var error: String?
    @State private var busy = false

    private var title: String {
        kind == .reset ? "Your password changed" : "Enter your password"
    }

    private var text: String {
        switch kind {
        case .unlock: session.keys.stuck ? stuckText : "Your Athion password. Until this phone is unlocked, you can't send messages from it."
        case .setUp: "It's your Athion password. With it, any computer you sign in on can read your messages."
        case .reset: resetText
        case .moving: "It's your Athion password. Your messages then open with it on a new computer, in place of your recovery key."
        case .untrusted: "If you started over on another computer, this phone takes your account's new key."
        }
    }

    var body: some View {
        DialogFrame(title: title) {
            DialogText(text: text)
            PasswordInput(password: $password, invalid: error != nil, submit: submit)
            if let error {
                Text(error).type(.sm).foregroundStyle(Theme.danger).accessibilityIdentifier("dialog-error")
            }
        } buttons: {
            // The desktop's button spins while the keys are worked out.
            Button(action: submit) {
                if busy { ProgressView().controlSize(.small).tint(Theme.onAccent) } else { Text(kind == .unlock ? "Unlock" : "Continue") }
            }
                .buttonStyle(FluxButtonStyle(variant: .primary, height: 40, fullWidth: false))
                .disabled(password.isEmpty || busy)
                .accessibilityIdentifier("dialog-continue")
        }
        .interactiveDismissDisabled(busy)
    }

    private func close() {
        onClose()
        dismiss()
    }

    private func submit() {
        guard !password.isEmpty, !busy else { return }
        busy = true
        error = nil
        let entered = password
        Task {
            let problem = await session.keys.enterPassword(entered)
            busy = false
            if let problem {
                error = problem
            } else {
                password = ""
                close()
            }
        }
    }
}

/// The conversation's safety code, to read to the other person. "The codes match" accepts the key
/// this code was worked out from, and no other. After their key changed, sharing the earlier
/// messages with them is offered next, sealed to that same key.
struct SafetyCodeSheet: View {
    let dm: DirectConversation
    let name: String
    let afterChange: Bool
    @Environment(Session.self) private var session
    @Environment(\.dismiss) private var dismiss
    @State private var shown: (code: String, keyId: String, verified: Bool)?
    @State private var step = Step.compare
    @State private var busy = false
    @State private var error: String?
    @State private var offerShare = false

    enum Step { case compare, share, shared }

    var body: some View {
        DialogFrame(title: step == .compare ? "Compare codes with \(name)" : step == .share ? "Share earlier messages?" : "Messages shared") {
            switch step {
            case .compare:
                DialogText(text: "Read these numbers to each other, in person or on a call. If \(name) sees the same code, your messages are only between the two of you.")
                Group {
                    if let shown {
                        CodeGrid(code: shown.code)
                    } else {
                        ProgressView().tint(Theme.textSecondary).frame(maxWidth: .infinity, minHeight: 80)
                    }
                }
                if shown?.verified == true {
                    HStack(spacing: 6) {
                        Badge(label: "Verified", tone: .accent)
                        Text("You compared this code with \(name) before.").type(.xs).foregroundStyle(Theme.textMuted)
                    }
                }
                if let error { Text(error).type(.sm).foregroundStyle(Theme.danger) }
                Text("If the codes are different, someone may be reading along. Don't send anything private, and check with \(name) another way.")
                    .type(.xs)
                    .foregroundStyle(Theme.textMuted)
                    .fixedSize(horizontal: false, vertical: true)
            case .share:
                DialogText(text: "If \(name) started over, they can't read the messages you sent each other before. This phone can share them again, encrypted so only \(name) can read them.")
                if let error { Text(error).type(.sm).foregroundStyle(Theme.danger) }
            case .shared:
                DialogText(text: "\(name) can read your earlier messages again once Flux is open on their computer.")
            }
        } buttons: {
            switch step {
            case .compare:
                Button("Close") { dismiss() }.buttonStyle(FluxButtonStyle(variant: .ghost, height: 40, fullWidth: false)).accessibilityIdentifier("codes-close")
                Button("The codes match", action: match)
                    .buttonStyle(FluxButtonStyle(variant: .primary, height: 40, fullWidth: false))
                    .disabled(shown == nil)
                    .accessibilityIdentifier("codes-match")
            case .share:
                Button("Not now") { dismiss() }.buttonStyle(FluxButtonStyle(variant: .ghost, height: 40, fullWidth: false))
                Button("Share", action: share)
                    .buttonStyle(FluxButtonStyle(variant: .primary, height: 40, fullWidth: false))
                    .disabled(busy)
            case .shared:
                Button("Done") { dismiss() }.buttonStyle(FluxButtonStyle(variant: .primary, height: 40, fullWidth: false))
            }
        }
        .task {
            // Decided as it opens: accepting the key ends the notice this comes from.
            offerShare = afterChange
            shown = await session.keys.safetyCodeFor(dm.otherUser.id)
        }
    }

    private func match() {
        guard let shown else { return }
        Task {
            guard await session.keys.acknowledge(dm.otherUser.id, keyId: shown.keyId, verified: true) else {
                error = "\(name)'s key changed again while this was open. Close this and compare the new code."
                return
            }
            if offerShare { step = .share } else { dismiss() }
        }
    }

    private func share() {
        guard let shown else { return }
        busy = true
        error = nil
        Task {
            do {
                try await session.keys.reshare(dm.id, dm.otherUser.id, keyId: shown.keyId)
                step = .shared
            } catch {
                self.error = "The messages couldn't be shared. Try again."
            }
            busy = false
        }
    }
}

/// Thirty digits in six groups of five, two lines of three, as the call code reads.
struct CodeGrid: View {
    let code: String

    var body: some View {
        let groups = code.split(separator: " ").map(String.init)
        VStack(spacing: 2) {
            ForEach(0..<((groups.count + 2) / 3), id: \.self) { line in
                Text(groups[(line * 3)..<min(groups.count, line * 3 + 3)].joined(separator: " "))
                    .font(.system(size: TypeStep.lg.size, design: .monospaced))
                    .monospacedDigit()
                    .tracking(TypeStep.lg.size * 0.04)
                    .lineSpacing(TypeStep.lg.leading - TypeStep.lg.size)
                    .foregroundStyle(Theme.textPrimary)
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 20)
        .padding(.horizontal, 16)
        .background(RoundedRectangle(cornerRadius: Theme.radiusMedium).fill(Theme.bgInput))
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusMedium).strokeBorder(Theme.border))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Safety code \(code)")
        .accessibilityValue(code)
        .accessibilityIdentifier("safety-code")
    }
}

/// Starting over, or removing again a computer whose removal the server lost: each gives the
/// account a new key, so the password confirms it.
private struct KeyChangeSheet: View {
    @Environment(Session.self) private var session
    @State private var password = ""

    var body: some View {
        let keys = session.keys
        if let change = keys.change {
            let removing: String? = if case let .remove(_, name) = change.what { name } else { nil }
            DialogFrame(title: removing.map { "Remove \($0)?" } ?? "Start over?", close: { keys.closeChange() }) {
                if removing != nil {
                    DialogText(text: "It keeps the messages it already has, but can't read anything new. Your account gets a new encryption key, and the people you talk to are told it changed.")
                    DialogText(text: "It's signed out of Flux, and can't open your messages again without your password. If someone else might know your password, change it too.")
                } else {
                    DialogText(text: "Your account gets a new encryption key, and Flux signs you out everywhere else. Messages none of your other computers has are lost. The people you talk to still have them, and can share them with you again.")
                    DialogText(text: "If one of your computers still has your messages, open Flux there instead and enter your password in Settings, Privacy: then this phone can open them too.")
                }
                FieldLabel(text: "Your password")
                PasswordInput(password: $password, invalid: change.error != nil, submit: confirm, prompt: "", label: "Your password")
                if let error = change.error { Text(error).type(.sm).foregroundStyle(Theme.danger) }
            } buttons: {
                Button("Cancel") { keys.closeChange() }.buttonStyle(FluxButtonStyle(variant: .ghost, height: 40, fullWidth: false))
                Button(removing != nil ? "Remove computer" : "Start over", action: confirm)
                    .buttonStyle(FluxButtonStyle(variant: .primary, height: 40, fullWidth: false))
                    .disabled(password.isEmpty || change.busy)
                    .accessibilityIdentifier("confirm-change")
            }
            .interactiveDismissDisabled(change.busy)
        }
    }

    private func confirm() {
        guard !password.isEmpty else { return }
        let entered = password
        Task {
            await session.keys.confirmChange(entered)
            if session.keys.change == nil { password = "" }
        }
    }
}

/// Puts this phone's key backup version back on a server that has gone behind it.
private struct RestoreSheet: View {
    @Environment(Session.self) private var session
    @State private var password = ""

    var body: some View {
        let keys = session.keys
        if let restore = keys.restore {
            DialogFrame(title: "Put your keys back on the server", close: { keys.closeRestore() }) {
                DialogText(text: "Your Flux server has an older copy of your encryption keys than this phone, as when it's restored from a backup. Until this phone's are back on it, your computers can't save changes to your keys, and the people you talk to may be shown an old key of yours.")
                if restore.step == .checking {
                    HStack(spacing: 8) {
                        ProgressView().controlSize(.small).tint(Theme.textSecondary)
                        Text("Checking your keys").type(.sm).foregroundStyle(Theme.textSecondary)
                    }
                }
                if restore.password {
                    FieldLabel(text: "Your password")
                    PasswordInput(password: $password, invalid: restore.error != nil, submit: put, prompt: "", label: "Your password")
                    Text("That copy is from before a change of your account's key, so confirm it's you.")
                        .type(.xs).foregroundStyle(Theme.textMuted)
                }
                if let error = restore.error { Text(error).type(.sm).foregroundStyle(Theme.danger) }
            } buttons: {
                Button("Cancel") { keys.closeRestore() }.buttonStyle(FluxButtonStyle(variant: .ghost, height: 40, fullWidth: false))
                Button("Put mine back", action: put)
                    .buttonStyle(FluxButtonStyle(variant: .primary, height: 40, fullWidth: false))
                    .disabled(restore.step != .ask || (restore.password && password.isEmpty))
            }
            .interactiveDismissDisabled(restore.step == .working)
        }
    }

    private func put() {
        guard let restore = session.keys.restore, restore.step == .ask, !(restore.password && password.isEmpty) else { return }
        let entered = restore.password ? password : nil
        Task { await session.keys.restoreServer(password: entered) }
    }
}

/// The keys' dialogs that open over everything: the new password after a change elsewhere (once
/// per change), a key change being confirmed, and putting the keys back.
struct DMKeyDialogs: ViewModifier {
    @Environment(Session.self) private var session

    func body(content: Content) -> some View {
        @Bindable var keys = session.keys
        content
            .sheet(isPresented: $keys.resetAsk) { PasswordSheet(kind: .reset) }
            .sheet(isPresented: Binding(get: { session.keys.change != nil }, set: { if !$0 { session.keys.closeChange() } })) { KeyChangeSheet() }
            .sheet(isPresented: Binding(get: { session.keys.restore != nil }, set: { if !$0 { session.keys.closeRestore() } })) { RestoreSheet() }
    }
}
