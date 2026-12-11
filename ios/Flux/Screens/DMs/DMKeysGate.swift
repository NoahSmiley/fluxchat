import FluxDM
import FluxProtocol
import SwiftUI

// The conversation's key state around its composer (src/components/dm-keys/DMKeysGate.tsx): the
// backup's alerts, the computers that joined, a contact's key that changed, a message sealed with
// a key they never used, and in place of the composer the unlock panel while this phone can't open
// the account's keys. The words are the desktop's, word for word, but "this computer" is "this
// phone" where it means the device in hand; the look is dm-keys.css's, in the app's tokens.

/// Locked, and the password didn't open the account's keys here.
let stuckText = "Your messages can be opened on a computer that still has them: open Flux there and enter your password when it asks (or in Settings, Privacy), then unlock here again. Or start over here: messages none of your computers has are lost."

/// After a password changed elsewhere, on a phone that has the messages.
let resetText = "Your Athion password changed (reset by email, or changed on another computer or on athion.me). Enter the new one here: this phone has your messages, and moves them to it so your other computers can open them. Until then, don't reinstall Flux or clear its data on this phone."

struct DMKeysGate<Composer: View>: View {
    let dm: DirectConversation
    let name: String
    let notes: Bool
    @Binding var comparing: Bool
    @ViewBuilder let composer: () -> Composer
    @Environment(Session.self) private var session

    private var keys: DMKeysModel { session.keys }

    var body: some View {
        let locked = keys.mode == .locked
        let notice = keys.notices[dm.otherUser.id]
        // Each notice slides up out of the composer as it's needed and back down as it's dealt
        // with; the locked panel and a key change's notice take the composer's place the same way.
        VStack(spacing: 0) {
            if !locked {
                if let alert = keys.snapshot.alert { BackupAlertBanner(kind: alert).transition(.slide(.bottom)) }
                PendingKeyAction()
                PasswordNotice()
                if !keys.snapshot.joined.isEmpty { JoinedNotice(joined: keys.snapshot.joined).transition(.slide(.bottom)) }
                if let joinedWhile = keys.snapshot.joinedWhile { JoinedWhileNotice(joinedWhile: joinedWhile).transition(.slide(.bottom)) }
                if let notice, notice.kind == .unknownKey { UnknownKeyNotice(name: name, notice: notice).transition(.slide(.bottom)) }
            }
            if locked {
                LockedPanel().transition(.slide(.bottom))
            } else if let notice, notice.kind == .changed, !notes {
                KeyChangeNotice(dm: dm, name: name, notice: notice) { comparing = true }.transition(.slide(.bottom))
            } else {
                composer().transition(.slide(.bottom))
            }
        }
        .sheet(isPresented: $comparing) {
            SafetyCodeSheet(dm: dm, name: name, afterChange: notice?.kind == .changed)
        }
    }
}

/// A notice above the composer: its mark, its words, and what can be done about it.
struct KeyNoticeCard<Actions: View>: View {
    var icon = Icon.shieldAlert
    let text: String
    @ViewBuilder let actions: () -> Actions

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 8) {
                IconView(icon: icon, size: 16)
                    .foregroundStyle(Theme.textSecondary)
                    .padding(.top, 1)
                Text(text)
                    .type(.sm)
                    .foregroundStyle(Theme.textPrimary)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
            }
            HStack(spacing: 8) {
                Spacer(minLength: 0)
                actions()
            }
        }
        .padding(.leading, 12)
        .padding([.top, .bottom, .trailing], 8)
        .background(RoundedRectangle(cornerRadius: Theme.radiusMedium).fill(Theme.bgTertiary))
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusMedium).strokeBorder(Theme.border))
        .padding(.horizontal, Metrics.edge)
        .padding(.bottom, 8)
        .accessibilityElement(children: .contain)
    }
}

private func small(_ variant: FluxButtonStyle.Variant) -> FluxButtonStyle {
    FluxButtonStyle(variant: variant, height: 32, fullWidth: false)
}

/// In place of the composer while this phone can't open the account's keys.
struct LockedPanel: View {
    /// Where it shows: the list's ids are its own, beside a conversation's.
    var place = ""
    @Environment(Session.self) private var session
    @State private var password = ""
    @State private var error: String?
    @FocusState private var focused: Bool

    private var keys: DMKeysModel { session.keys }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .top, spacing: 12) {
                IconView(icon: .lock, size: 18).foregroundStyle(Theme.textSecondary).padding(.top, 1)
                VStack(alignment: .leading, spacing: 2) {
                    if keys.finishing {
                        HStack(spacing: 8) {
                            ProgressView().controlSize(.small).tint(Theme.textSecondary)
                            Text("Opening your messages").type(.md, .medium).foregroundStyle(Theme.textPrimary)
                        }
                    } else {
                        Text("Enter your password to unlock your messages")
                            .type(.md, .medium)
                            .foregroundStyle(Theme.textPrimary)
                        Text(keys.stuck ? stuckText : "Your Athion password. Until this phone is unlocked, you can't send messages from it.")
                            .type(.sm)
                            .foregroundStyle(Theme.textSecondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
            if !keys.finishing {
                HStack(spacing: 8) {
                    SecureField("", text: $password, prompt: Text("Your Athion password").foregroundStyle(Theme.textMuted))
                        .textContentType(.password)
                        .type(.md)
                        .foregroundStyle(Theme.textPrimary)
                        .tint(Theme.accent)
                        .focused($focused)
                        .submitLabel(.go)
                        .onSubmit(unlock)
                        .padding(.horizontal, 12)
                        .frame(height: 40)
                        .background(RoundedRectangle(cornerRadius: Theme.radiusMedium).fill(Theme.bgInput))
                        .overlay(RoundedRectangle(cornerRadius: Theme.radiusMedium).strokeBorder(error == nil ? Theme.border : Theme.danger))
                        .accessibilityLabel("Password")
                        .accessibilityIdentifier("\(place)unlock-password")
                    Button("Unlock", action: unlock)
                        .buttonStyle(FluxButtonStyle(variant: .primary, height: 40, fullWidth: false))
                        .disabled(password.isEmpty)
                        .accessibilityIdentifier("\(place)unlock")
                }
                if let error {
                    Text(error).type(.sm).foregroundStyle(Theme.danger).accessibilityIdentifier("\(place)unlock-error")
                }
                if keys.stuck {
                    Button("Start over") { keys.openChange(.startOver) }
                        .buttonStyle(small(.ghost))
                        .accessibilityIdentifier("start-over")
                }
            }
        }
        .padding(16)
        .background(RoundedRectangle(cornerRadius: Theme.radius).fill(Theme.bgInput))
        .overlay(RoundedRectangle(cornerRadius: Theme.radius).strokeBorder(Theme.border))
        .padding(.horizontal, Metrics.edge)
        .padding(.top, 24)
        .padding(.bottom, 16)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("locked-panel")
    }

    private func unlock() {
        let entered = password
        guard !entered.isEmpty else { return }
        error = nil
        Task {
            let problem = await keys.enterPassword(entered)
            error = problem
            if problem == nil { password = "" }
        }
    }
}

/// On a phone that reads its messages but hasn't had the password yet: an account not set up, one
/// still on a 0.7 recovery key, or one whose password changed since. Later puts it off until the
/// app starts again.
private struct PasswordNotice: View {
    @Environment(Session.self) private var session
    @State private var open = false

    var body: some View {
        let keys = session.keys
        let setUp = keys.mode == .unset
        let reset = keys.mode == .ready && keys.resetByEmail
        if !keys.askLater, !keys.finishing, setUp || reset || (keys.mode == .ready && keys.snapshot.onRecoveryKey) {
            let text = setUp
                ? "Your messages are only on this phone. Enter your password once, and any computer you sign in on can read them."
                : reset
                ? "Your password changed. Enter the new one on this phone so your other computers can open your messages."
                : "Flux now opens your messages with your Athion password. Enter it once on this phone to finish moving."
            KeyNoticeCard(icon: .keyRound, text: text) {
                Button("Later") { keys.askLater = true }.buttonStyle(small(.ghost))
                Button("Enter password") { open = true }.buttonStyle(small(.secondary)).accessibilityIdentifier("enter-password")
            }
            .sheet(isPresented: $open) { PasswordSheet(kind: setUp ? .setUp : reset ? .reset : .moving) }
        }
    }
}

/// "Maya's encryption key changed", in place of the composer: nothing is sent to her until the
/// person here accepts the new key, after comparing codes or not.
private struct KeyChangeNotice: View {
    let dm: DirectConversation
    let name: String
    let notice: KeyNotice
    let compare: () -> Void
    @Environment(Session.self) private var session

    var body: some View {
        KeyNoticeCard(text: notice.back
            ? "\(name)'s encryption key changed, then changed back. To send again, compare codes with \(name), or keep the key you had."
            : "\(name)'s encryption key changed. That happens when someone starts over or removes a computer. To send again, compare codes with \(name), or accept the new key.") {
            Button(notice.back ? "Keep this key" : "Accept new key") {
                Task { _ = await session.keys.acknowledge(dm.otherUser.id, keyId: notice.contact.keyId) }
            }
            .buttonStyle(small(.ghost))
            .accessibilityIdentifier("accept-key")
            Button("Compare codes", action: compare)
                .buttonStyle(small(.secondary))
                .accessibilityIdentifier("compare-codes")
        }
        .accessibilityIdentifier("key-changed")
    }
}

/// A message that claimed to be theirs opened only with a key never seen for them: it wasn't shown.
private struct UnknownKeyNotice: View {
    let name: String
    let notice: KeyNotice
    @Environment(Session.self) private var session

    var body: some View {
        KeyNoticeCard(text: "A message said to be from \(name) was sealed with a key \(name) hasn't used, so Flux didn't show it. Someone may be pretending to be them.") {
            Button("Got it") { Task { _ = await session.keys.acknowledge(notice.userId, keyId: notice.contact.keyId) } }
                .buttonStyle(small(.ghost))
        }
    }
}

/// Computers that joined the account since this phone last looked.
private struct JoinedNotice: View {
    let joined: [JoinedDevice]
    @Environment(Session.self) private var session

    var body: some View {
        let names = joined.map(\.name).joined(separator: ", ")
        let one = joined.count == 1
        KeyNoticeCard(text: (one ? "A computer was added to your account: \(names)." : "Computers were added to your account: \(names).")
            + " If you don't know \(one ? "it" : "them"), remove \(one ? "it" : "them") in Settings, Privacy.") {
            Button("Got it") { Task { await session.keys.dismissJoined() } }.buttonStyle(small(.ghost))
        }
    }
}

/// After a removal: the computers that joined while the removed one was in.
private struct JoinedWhileNotice: View {
    let joinedWhile: JoinedWhile
    @Environment(Session.self) private var session

    var body: some View {
        let names = joinedWhile.devices.map(\.name).joined(separator: ", ")
        let one = joinedWhile.devices.count == 1
        KeyNoticeCard(text: "While \(joinedWhile.removed) was in your account, \(one ? "this computer" : "these computers") joined: \(names). If you don't know \(one ? "it" : "them"), remove \(one ? "it" : "them") too in Settings, Privacy.") {
            Button("Got it") { Task { await session.keys.dismissJoinedWhile() } }.buttonStyle(small(.ghost))
        }
    }
}

/// What still needs the person once its alert is dismissed.
private struct PendingKeyAction: View {
    @Environment(Session.self) private var session

    var body: some View {
        let keys = session.keys
        let snapshot = keys.snapshot
        if let lost = snapshot.lostRemoval, snapshot.alert != .removalLost {
            KeyNoticeCard(text: "\(lost.name), which you removed, is back in your key backup: nothing is sent until you remove it again.") {
                Button("Remove \(lost.name) again") { keys.openChange(.remove(deviceId: lost.id, deviceName: lost.name)) }.buttonStyle(small(.secondary))
            }
        } else if snapshot.serverBehind, snapshot.lostRemoval == nil, snapshot.alert != .serverBehind {
            KeyNoticeCard(text: "Your Flux server still has an older copy of your keys. Put yours back before you reinstall Flux here.") {
                Button("Put mine back") { keys.openRestore() }.buttonStyle(small(.secondary))
            }
        }
    }
}

/// A newer backup version this phone couldn't trust, one tampered with, or a server gone behind.
private struct BackupAlertBanner: View {
    let kind: BackupAlert
    @Environment(Session.self) private var session
    @State private var open = false

    private var text: String {
        switch kind {
        case .tampered:
            "Your key backup changed in a way your computers never change it: it tried to add a computer, change one's keys, or leave this phone out. This phone kept its keys. Check your computers in Settings, Privacy, and remove any you don't have."
        case .untrustedBackup:
            "Your key backup changed in a way this phone couldn't check, so it kept its keys. If you started over on another computer, enter your password here before you reinstall Flux or clear its data: until then some of your keys may be only on this phone."
        case .serverBehind:
            "Your Flux server has an older copy of your keys than this phone, as when it's restored from a backup. Put yours back on it before you reinstall Flux or clear its data here: until then some of your keys are only on this phone."
        case .removalLost:
            "A computer you removed is back in your key backup, as when your Flux server is restored from a backup. Remove it again."
        }
    }

    var body: some View {
        let keys = session.keys
        KeyNoticeCard(text: text) {
            Button("Got it") { Task { await keys.dismissAlert() } }.buttonStyle(small(.ghost))
            switch kind {
            case .untrustedBackup:
                Button("Enter password") { open = true }.buttonStyle(small(.secondary))
            case .serverBehind:
                Button("Put mine back") { keys.openRestore() }.buttonStyle(small(.secondary))
            case .removalLost:
                if let lost = keys.snapshot.lostRemoval {
                    Button("Remove \(lost.name) again") { keys.openChange(.remove(deviceId: lost.id, deviceName: lost.name)) }.buttonStyle(small(.secondary))
                }
            case .tampered:
                EmptyView()
            }
        }
        .sheet(isPresented: $open) { PasswordSheet(kind: .untrusted) }
    }
}
