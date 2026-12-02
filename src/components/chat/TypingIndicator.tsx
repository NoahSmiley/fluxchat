import { useShallow } from "zustand/react/shallow";
import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "@/stores/chat/index.js";

function describeTypers(names: string[]): string {
  if (names.length === 1) return `${names[0]} is typing`;
  if (names.length === 2) return `${names[0]} and ${names[1]} are typing`;
  return `${names[0]} and ${names.length - 1} others are typing`;
}

export function TypingIndicator() {
  const selfId = useAuthStore((s) => s.user?.id);
  const names = useChatStore(useShallow((s) => {
    const typers = s.activeChannelId ? s.typingUsers[s.activeChannelId] : undefined;
    if (!typers) return [];
    return [...typers]
      .filter((id) => id !== selfId)
      .map((id) => s.members.find((m) => m.userId === id)?.username ?? id.slice(0, 8));
  }));
  if (names.length === 0) return null;

  return (
    <div className="typing-indicator">
      <span className="typing-dots"><span /><span /><span /></span>
      <span className="typing-text">{describeTypers(names)}</span>
    </div>
  );
}
