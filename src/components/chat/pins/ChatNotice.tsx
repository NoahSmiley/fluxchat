import { useChatNotice } from "@/stores/chat/notice.js";
import "./pins.css";

/**
 * A line over the bottom of the messages for a few seconds: a jump whose message is gone, a pin
 * the server refused. Above "Jump to present" when that shows.
 */
export function ChatNotice() {
  const notice = useChatNotice((s) => s.notice);
  if (!notice) return null;
  return (
    <div key={notice.id} className="chat-notice" role="status">
      <span className="chat-notice-text">{notice.text}</span>
    </div>
  );
}
