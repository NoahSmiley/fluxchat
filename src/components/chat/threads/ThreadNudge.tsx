import { ThreadIcon } from "./ThreadIcon.js";
import "./threads.css";

/**
 * Under a message collecting replies in the channel (nudge.ts): the one quiet way to take that
 * conversation to a thread, where its card will hang once it starts.
 */
export function ThreadNudge({ onStart }: { onStart: () => void }) {
  return (
    <button type="button" className="thread-nudge" onClick={onStart}>
      <ThreadIcon aria-hidden="true" />
      Continue in a thread
    </button>
  );
}
