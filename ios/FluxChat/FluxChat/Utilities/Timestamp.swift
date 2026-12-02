import Foundation

/// Parsing and display of the server's RFC 3339 timestamps.
enum Timestamp {
    static func date(from iso: String) -> Date? {
        withFraction.date(from: iso) ?? withoutFraction.date(from: iso)
    }

    /// "Today at 3:04 PM", "Yesterday at 3:04 PM" or "6/1/26 3:04 PM". Unparseable input is shown as-is.
    static func messageLabel(_ iso: String) -> String {
        guard let date = date(from: iso) else { return iso }
        let calendar = Calendar.current
        if calendar.isDateInToday(date) { return "Today at \(time.string(from: date))" }
        if calendar.isDateInYesterday(date) { return "Yesterday at \(time.string(from: date))" }
        return dateAndTime.string(from: date)
    }

    /// The shorter DM form: "3:04 PM", "Yesterday 3:04 PM" or "Jun 1, 3:04 PM".
    static func dmLabel(_ iso: String) -> String {
        guard let date = date(from: iso) else { return "" }
        let calendar = Calendar.current
        if calendar.isDateInToday(date) { return time.string(from: date) }
        if calendar.isDateInYesterday(date) { return "Yesterday \(time.string(from: date))" }
        return monthDayAndTime.string(from: date)
    }

    private static let withFraction: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }()

    private static let withoutFraction: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime]
        return formatter
    }()

    private static let time = formatter("h:mm a")
    private static let dateAndTime = formatter("M/d/yy h:mm a")
    private static let monthDayAndTime = formatter("MMM d, h:mm a")

    private static func formatter(_ format: String) -> DateFormatter {
        let formatter = DateFormatter()
        formatter.dateFormat = format
        return formatter
    }
}
