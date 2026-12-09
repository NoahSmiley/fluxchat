import { useShallow } from "zustand/react/shallow";
import { useVoiceStore } from "@/stores/voice/index.js";
import { useChatStore } from "@/stores/chat/index.js";
import { namesById } from "@/lib/names.js";
import { Avatar, Button } from "@/components/ui/index.js";

const SHOWN = 6;
const EMPTY: never[] = [];

/** The card for a room you are not in: who is there, and Join. */
export function VoiceJoinPrompt({ channelId, channelName }: { channelId: string; channelName: string }) {
  const { connecting, connectionError, joinVoiceChannel, present } = useVoiceStore(useShallow((s) => ({
    connecting: s.connecting,
    connectionError: s.connectionError,
    joinVoiceChannel: s.joinVoiceChannel,
    present: s.channelParticipants[channelId] ?? EMPTY,
  })));
  const members = useChatStore((s) => s.members);
  // By the names the server shows (their nicknames there).
  const names = namesById(members);
  const count = present.length;

  return (
    <div className="call-join">
      <section className="call-join-card" aria-labelledby="call-join-name">
        <div className="call-join-head">
          <h1 id="call-join-name" className="call-join-name">{channelName}</h1>
          <p className="call-join-meta">
            {count === 0 ? "No one is here yet" : count === 1 ? "1 person is here" : `${count} people are here`}
          </p>
        </div>

        {count > 0 && (
          <ul className="call-join-people" aria-label="In this room">
            {present.slice(0, SHOWN).map((p) => (
              <li key={p.userId} className="call-join-person">
                <Avatar name={names.get(p.userId) ?? p.username} src={members.find((m) => m.userId === p.userId)?.image} size={24} decorative />
                <span className="call-join-person-name">{names.get(p.userId) ?? p.username}</span>
              </li>
            ))}
            {count > SHOWN && <li className="call-join-more">and {count - SHOWN} more</li>}
          </ul>
        )}

        {connectionError && <p className="call-join-error" role="alert">{connectionError}</p>}

        <Button variant="primary" size="lg" fullWidth loading={connecting} onClick={() => joinVoiceChannel(channelId)}>
          {connecting ? "Joining" : "Join"}
        </Button>
      </section>
    </div>
  );
}
