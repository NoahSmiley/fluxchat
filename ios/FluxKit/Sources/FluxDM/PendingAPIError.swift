import FluxProtocol

// Until FluxProtocol's APIError keeps the server's body (it says `reauth: true` on a 403 that wants
// an approval): every 403 counts as one.
extension APIError {
    var wantsApproval: Bool { status == 403 }
}
