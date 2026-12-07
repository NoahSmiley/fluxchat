import { ChatHeader } from "./ChatHeader.js";
import { MessageList } from "./MessageList.js";
import { MessageInput } from "./MessageInput.js";
import { CreatePollHost } from "./polls/CreatePollDialog.js";
import { ThreadSplit } from "./threads/ThreadPanel.js";

/** A text channel, with an open thread beside it (ThreadSplit). */
export function ChatView() {
  return (
    <ThreadSplit>
      <ChatHeader />
      <MessageList />
      <MessageInput />
      <CreatePollHost />
    </ThreadSplit>
  );
}
