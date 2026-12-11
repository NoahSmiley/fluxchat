import { Appear } from "@/components/ui/index.js";
import { useChatNotice } from "@/stores/chat/notice.js";
import "./pins.css";

/**
 * A line over the bottom of the messages for a few seconds: a jump whose message is gone, a pin
 * the server refused. Above "Jump to present" when that shows. It rises from the composer and
 * sinks back when its time is up.
 */
export function ChatNotice() {
  const notice = useChatNotice((s) => s.notice);
  return (
    <Appear show={!!notice}>
      {notice && (
        <div key={notice.id} className="chat-notice ui-rise" role="status">
          <span className="chat-notice-text">{notice.text}</span>
        </div>
      )}
    </Appear>
  );
}
