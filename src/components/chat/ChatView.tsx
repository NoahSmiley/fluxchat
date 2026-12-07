import { ChatHeader } from "./ChatHeader.js";
import { MessageList } from "./MessageList.js";
import { MessageInput } from "./MessageInput.js";
import { CreatePollHost } from "./polls/CreatePollDialog.js";

export function ChatView() {
  return (
    <div className="chat-view">
      <ChatHeader />
      <MessageList />
      <MessageInput />
      <CreatePollHost />
    </div>
  );
}
