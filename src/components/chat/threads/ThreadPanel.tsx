import { useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useShallow } from "zustand/react/shallow";
import { ArrowLeft, Bell, BellOff, MoreHorizontal, Pencil, Trash2, X } from "lucide-react";
import type { Message } from "@/types/shared.js";
import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "@/stores/chat/index.js";
import { defaultThreadName, newThreadDraftKey, useThreadStore, type ThreadConversation } from "@/stores/chat/threads.js";
import { API_BASE } from "@/lib/serverUrl.js";
import { leaveCopy } from "@/lib/leaving.js";
import { DURATION, EASE_EXIT, exitMs } from "@/lib/motion.js";
import { displayName, nicknamesByUsername } from "@/lib/names.js";
import { Badge, Button, Dialog, DropdownMenu, IconButton, Input, type MenuEntry } from "@/components/ui/index.js";
import { MessageList } from "../MessageList.js";
import { MessageInput } from "../MessageInput.js";
import { MessageRow } from "../MessageRow.js";
import { renderMessageCached } from "../renderMessage.js";
import "./threads.css";

/** Below this width the chat view shows the thread in the channel's place, with a way back. */
const SIDE_BY_SIDE_MIN_PX = 880;

const NOOP = () => {};

/** Whether `el` is narrower than `px`, kept as it resizes. */
function useNarrowerThan(el: HTMLElement | null, px: number): boolean {
  const [narrow, setNarrow] = useState(false);
  useLayoutEffect(() => {
    if (!el) return;
    const measure = () => setNarrow(el.clientWidth < px);
    measure();
    if (typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [el, px]);
  return narrow;
}

/**
 * The chat view of a channel, with its open thread beside it. Where the two don't fit side by
 * side the thread takes the channel's place (the channel stays laid out under it, inert, so it
 * comes back as it was) and its header has a way back.
 */
export function ThreadSplit({ children }: { children: ReactNode }) {
  const open = useThreadStore((s) => s.panel !== null);
  const [el, setEl] = useState<HTMLDivElement | null>(null);
  const narrow = useNarrowerThan(el, SIDE_BY_SIDE_MIN_PX);
  const covered = open && narrow;
  return (
    <div ref={setEl} className="chat-split" data-thread={open ? (narrow ? "over" : "beside") : undefined}>
      <div className="chat-view" inert={covered}>{children}</div>
      {open && <ThreadPanel over={narrow} />}
    </div>
  );
}

/**
 * The side panel: a thread, or one being started from a message. It slides in from the right edge
 * (beside the channel, or over it where they don't fit), and back out there as it closes: a copy
 * of it does, over the channel, which takes its full width again at once (threads.css).
 */
function ThreadPanel({ over }: { over: boolean }) {
  const panel = useThreadStore((s) => s.panel);
  const ref = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    return () => {
      if (el) leaveCopy(el, [{ transform: "translateX(0)" }, { transform: "translateX(100%)" }], { duration: exitMs(DURATION.panel), easing: EASE_EXIT, fill: "forwards" }, { lift: true });
    };
  }, []);
  if (!panel) return null;
  return (
    <section ref={ref} className="chat-view thread-panel" aria-label="Thread">
      {"from" in panel ? <NewThread from={panel.from} name={panel.name} over={over} /> : <OpenThread threadId={panel.threadId} over={over} />}
    </section>
  );
}

function PanelHeader({ title, channelId, over, archived = false, actions }: {
  title: string;
  channelId: string;
  over: boolean;
  /** Out of the active lists until its next message, which reopens it. */
  archived?: boolean;
  actions?: ReactNode;
}) {
  const channelName = useChatStore((s) => s.channels.find((c) => c.id === channelId)?.name ?? "");
  const { closePanel } = useThreadStore.getState();
  return (
    <div className="conv-header thread-header">
      {over && <IconButton label={`Back to ${channelName}`} icon={<ArrowLeft />} size="sm" className="thread-header-back" onClick={closePanel} />}
      <h2 className="conv-header-title">{title}</h2>
      <span className="thread-header-where">in {channelName}</span>
      {archived && <Badge className="thread-header-archived">Archived</Badge>}
      <div className="conv-header-actions">
        {actions}
        {/* Side by side the panel closes; in the channel's place its way back says the same. */}
        {!over && <IconButton label="Close thread" icon={<X />} onClick={closePanel} />}
      </div>
    </div>
  );
}

/** What MessageList and MessageInput read for the open thread (or the one being started, by its draft key). */
function useConversation(threadId: string | null, name: string, start: ReactNode, draftKey?: string): ThreadConversation {
  const state = useThreadStore(useShallow((s) => ({
    messages: s.messages, reactions: s.reactions, hasMoreMessages: s.hasMoreMessages, loadingMessages: s.loadingMessages,
    messagesLoad: s.messagesLoad, pendingAttachments: s.pendingAttachments, uploadProgress: s.uploadProgress,
  })));
  const { loadMoreMessages, retryMessages, sendMessage, uploadFile, removePendingAttachment } = useThreadStore.getState();
  return { activeChannelId: threadId, draftKey, name, ...state, loadMoreMessages, retryMessages, sendMessage, uploadFile, removePendingAttachment, start };
}

function OpenThread({ threadId, over }: { threadId: string; over: boolean }) {
  const thread = useThreadStore((s) => s.threads[threadId]);
  const following = useThreadStore((s) => !!s.following[threadId]);
  const starter = useThreadStarter(threadId);
  const selfId = useAuthStore((s) => s.user?.id);
  const isAdmin = useChatStore((s) => {
    const role = s.servers.find((sv) => sv.id === s.activeServerId)?.role;
    return role === "owner" || role === "admin";
  });
  const { setFollowing } = useThreadStore.getState();
  const [renaming, setRenaming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const conversation = useConversation(threadId, thread?.name ?? "", <ThreadStarter message={starter} />);
  if (!thread) return null;

  const menu: MenuEntry[] = [];
  // Its creator and admins rename it; admins delete it.
  if (isAdmin || thread.creatorId === selfId) menu.push({ label: "Rename thread", icon: <Pencil />, onClick: () => setRenaming(true) });
  if (isAdmin) menu.push({ type: "separator" }, { label: "Delete thread", icon: <Trash2 />, danger: true, onClick: () => setDeleting(true) });

  return (
    <>
      <PanelHeader
        title={thread.name}
        channelId={thread.parentChannelId}
        over={over}
        archived={thread.archived}
        actions={(
          <>
            <Button size="sm" variant="ghost" icon={following ? <BellOff /> : <Bell />} onClick={() => void setFollowing(threadId, !following)}>
              {following ? "Unfollow" : "Follow"}
            </Button>
            {menu.length > 0 && <DropdownMenu aria-label="Thread actions" align="end" trigger={<IconButton label="More" icon={<MoreHorizontal />} />} items={menu} />}
          </>
        )}
      />
      <MessageList thread={conversation} />
      <MessageInput thread={conversation} />
      <RenameDialog threadId={threadId} name={thread.name} open={renaming} onClose={() => setRenaming(false)} />
      <DeleteDialog threadId={threadId} name={thread.name} open={deleting} onClose={() => setDeleting(false)} />
    </>
  );
}

/** The open thread's starter: the channel's own copy when it is loaded there (kept current), else the one fetched with the thread. */
function useThreadStarter(threadId: string): Message | null | undefined {
  const starterId = useThreadStore((s) => s.threads[threadId]?.starterMessageId);
  const inChannel = useChatStore((s) => (starterId ? s.messages.find((m) => m.id === starterId) : undefined));
  const fetched = useThreadStore((s) => s.starter);
  if (starterId === null) return null;
  return inChannel ?? fetched;
}

/** Starting a thread: the message it starts from, its name, and the composer for its first message. */
function NewThread({ from, name, over }: { from: Message; name: string; over: boolean }) {
  const startError = useThreadStore((s) => s.startError);
  const { setDraftName } = useThreadStore.getState();
  const id = useId();
  const conversation = useConversation(null, "the new thread", null, newThreadDraftKey(from.id));
  return (
    <>
      <PanelHeader title="New thread" channelId={from.channelId} over={over} />
      <div className="msg-pane">
        <div className="msg-scroll">
          <div className="msg-content">
            <ThreadStarter message={from} />
            <div className="thread-new">
              <label htmlFor={id} className="thread-new-label type-2xs">Thread name</label>
              <Input
                id={id}
                value={name}
                maxLength={100}
                placeholder={defaultThreadName(from)}
                onChange={(e) => setDraftName(e.target.value)}
                onKeyDown={(e) => {
                  // The thread starts with its first message: Enter goes on to write it.
                  if (e.key !== "Enter") return;
                  e.preventDefault();
                  e.currentTarget.closest(".thread-panel")?.querySelector<HTMLElement>(".composer-field")?.focus();
                }}
              />
              {startError && <p className="thread-new-error" role="alert">{startError}</p>}
            </div>
          </div>
        </div>
      </div>
      <MessageInput thread={conversation} />
    </>
  );
}

/**
 * The message a thread started from, at the top of the thread as it reads in its channel, without
 * its actions; a line in its place once it is deleted.
 */
function ThreadStarter({ message }: { message: Message | null | undefined }) {
  const { members, customEmojis } = useChatStore(useShallow((s) => ({ members: s.members, customEmojis: s.customEmojis })));
  const self = useAuthStore((s) => s.user);
  const memberNames = useMemo(() => new Set(members.map((m) => m.username)), [members]);
  const nicknames = nicknamesByUsername(members);
  const ctx = useMemo(
    () => ({ customEmojis, apiBase: API_BASE, memberNames, selfUsername: self?.username, nicknames }),
    [customEmojis, memberNames, self?.username, nicknames],
  );
  if (message === undefined) return null;
  if (message === null) return <p className="thread-starter-gone">The message this thread started from was deleted.</p>;
  const body = renderMessageCached(message, message.content, ctx);
  const author = members.find((m) => m.userId === message.senderId);
  const own = message.senderId === self?.id;
  return (
    <div className="thread-starter">
      <MessageRow
        message={message}
        serverPreviews
        body={body}
        head
        authorId={message.senderId}
        authorName={author ? displayName(author) : own ? (self?.username ?? "You") : message.senderId.slice(0, 8)}
        authorImage={author?.image ?? (own ? self?.image : null)}
        replyAuthorName={body.reply ? (nicknames.get(body.reply.author) ?? body.reply.author) : undefined}
        replyAuthorImage={body.reply ? members.find((m) => m.username === body.reply!.author)?.image : null}
        mentionsMe={body.mentionsMe && !own}
        own={own}
        active={false}
        focusTarget={false}
        toolbar={undefined}
        onHover={NOOP}
        onContextMenu={NOOP}
        onKeyDown={NOOP}
      />
    </div>
  );
}

function RenameDialog({ threadId, name, open, onClose }: { threadId: string; name: string; open: boolean; onClose: () => void }) {
  const [draft, setDraft] = useState(name);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [shownFor, setShownFor] = useState(false);
  if (open !== shownFor) {
    setShownFor(open);
    if (open) {
      setDraft(name);
      setError(null);
    }
  }
  const trimmed = draft.trim();
  const save = async () => {
    if (!trimmed || trimmed === name || saving) return;
    setSaving(true);
    try {
      await useThreadStore.getState().renameThread(threadId, trimmed);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't rename the thread.");
    } finally {
      setSaving(false);
    }
  };
  return (
    <Dialog
      open={open}
      onClose={onClose}
      size="sm"
      title="Rename thread"
      footer={(
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={saving} disabled={!trimmed || trimmed === name} onClick={() => void save()}>Save</Button>
        </>
      )}
    >
      <form onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <Input aria-label="Thread name" value={draft} maxLength={100} invalid={!!error} autoFocus onChange={(e) => setDraft(e.target.value)} />
        {error && <p className="thread-new-error" role="alert">{error}</p>}
      </form>
    </Dialog>
  );
}

function DeleteDialog({ threadId, name, open, onClose }: { threadId: string; name: string; open: boolean; onClose: () => void }) {
  const [failed, setFailed] = useState(false);
  const [shownFor, setShownFor] = useState(false);
  if (open !== shownFor) {
    setShownFor(open);
    if (open) setFailed(false);
  }
  return (
    <Dialog
      open={open}
      onClose={onClose}
      size="sm"
      title="Delete thread"
      description={`${name} will be removed for everyone, with its messages. This can't be undone.`}
      footer={(
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button
            variant="danger"
            onClick={() => {
              useThreadStore.getState().deleteThread(threadId).then(onClose, () => setFailed(true));
            }}
          >
            Delete
          </Button>
        </>
      )}
    >
      {failed && <p className="thread-new-error" role="alert">Couldn't delete the thread.</p>}
    </Dialog>
  );
}
