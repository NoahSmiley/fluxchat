import Foundation

/// The server's times: RFC 3339 as chrono writes them ("2026-12-07T17:18:19.123456789+00:00"),
/// with up to nine fractional digits, which Foundation's ISO 8601 parsers don't all take.
public enum Timestamp {
    public static func parse(_ text: String) -> Date? {
        let u = Array(text.utf8)
        guard u.count >= 20 else { return nil }
        func number(_ at: Int, _ count: Int) -> Int? {
            var value = 0
            for k in at..<(at + count) {
                guard u[k] >= 48, u[k] <= 57 else { return nil }
                value = value * 10 + Int(u[k] - 48)
            }
            return value
        }
        guard let year = number(0, 4), u[4] == 45,
              let month = number(5, 2), u[7] == 45,
              let day = number(8, 2), u[10] == 84 || u[10] == 116 || u[10] == 32,
              let hour = number(11, 2), u[13] == 58,
              let minute = number(14, 2), u[16] == 58,
              let second = number(17, 2),
              (1...12).contains(month), (1...31).contains(day), hour < 24, minute < 60, second < 61
        else { return nil }

        var i = 19
        var fraction = 0.0
        if u[i] == 46 {
            i += 1
            var scale = 0.1
            while i < u.count, u[i] >= 48, u[i] <= 57 {
                fraction += Double(u[i] - 48) * scale
                scale /= 10
                i += 1
            }
        }
        guard i < u.count else { return nil }
        var offset = 0
        if u[i] == 90 || u[i] == 122 {
            i += 1
        } else if u[i] == 43 || u[i] == 45 {
            guard i + 6 <= u.count, let hours = number(i + 1, 2), u[i + 3] == 58, let minutes = number(i + 4, 2) else { return nil }
            offset = (u[i] == 45 ? -1 : 1) * (hours * 3600 + minutes * 60)
            i += 6
        } else {
            return nil
        }
        guard i == u.count else { return nil }

        let seconds = daysSinceEpoch(year, month, day) * 86_400 + hour * 3600 + minute * 60 + second - offset
        return Date(timeIntervalSince1970: Double(seconds) + fraction)
    }

    /// Days from 1970-01-01 to a date in the proleptic Gregorian calendar.
    static func daysSinceEpoch(_ year: Int, _ month: Int, _ day: Int) -> Int {
        let y = month <= 2 ? year - 1 : year
        let era = (y >= 0 ? y : y - 399) / 400
        let yearOfEra = y - era * 400
        let monthFromMarch = (month + 9) % 12
        let dayOfYear = (153 * monthFromMarch + 2) / 5 + day - 1
        let dayOfEra = yearOfEra * 365 + yearOfEra / 4 - yearOfEra / 100 + dayOfYear
        return era * 146_097 + dayOfEra - 719_468
    }
}
