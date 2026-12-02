import SwiftUI

/// "Alice is typing...", up to three names, then "Several people are typing...".
struct TypingIndicator: View {
    let usernames: [String]

    var body: some View {
        if !usernames.isEmpty {
            HStack(spacing: 6) {
                TypingDots()
                Text(label)
                    .font(.caption)
                    .foregroundStyle(.gray)
                Spacer()
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 4)
            .transition(.opacity.combined(with: .move(edge: .bottom)))
        }
    }

    private var label: String {
        switch usernames.count {
        case 1: "\(usernames[0]) is typing..."
        case 2: "\(usernames[0]) and \(usernames[1]) are typing..."
        case 3: "\(usernames[0]), \(usernames[1]), and \(usernames[2]) are typing..."
        default: "Several people are typing..."
        }
    }
}

private struct TypingDots: View {
    @State private var phase = 0.0

    var body: some View {
        HStack(spacing: 3) {
            ForEach(0..<3) { index in
                Circle()
                    .fill(Color.gray)
                    .frame(width: 5, height: 5)
                    .offset(y: offset(for: index))
            }
        }
        .onAppear {
            withAnimation(.easeInOut(duration: 0.6).repeatForever(autoreverses: true)) {
                phase = 1
            }
        }
    }

    private func offset(for index: Int) -> CGFloat {
        let progress = max(0, min(1, phase - Double(index) * 0.15))
        return -3 * sin(progress * .pi)
    }
}

#Preview {
    VStack(spacing: 20) {
        TypingIndicator(usernames: ["Alice"])
        TypingIndicator(usernames: ["Alice", "Bob"])
        TypingIndicator(usernames: ["Alice", "Bob", "Charlie"])
    }
    .padding()
    .background(Theme.bgSecondary)
}
