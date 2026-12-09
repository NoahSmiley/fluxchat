import Foundation
import FluxProtocol

extension ChatStore {
    /// What this server calls someone: their nickname here, else their username.
    public func displayName(of userId: String) -> String {
        members[userId]?.displayName ?? name(of: userId)
    }
}
