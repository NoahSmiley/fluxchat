import { useEffect, useMemo, useState, type ReactNode } from "react";
import { ChartBarBig, Check } from "lucide-react";
import type { Poll } from "@/types/shared.js";
import { useChatStore } from "@/stores/chat/index.js";
import { endPoll, refreshPoll, votePoll } from "@/stores/chat/polls.js";
import { Button, Dialog, Tooltip } from "@/components/ui/index.js";
import { MessageHtml } from "../formatting/MessageHtml.js";
import { answerHtml, chosenBy, pollStatus, share } from "./pollText.js";
import "./polls.css";

/** The line under a poll counts down at this pace; its end is timed exactly. */
const TICK_MS = 30_000;
/** At its end the server sends the results; asked for when they haven't come after this. */
const RESULTS_GRACE_MS = 1_500;
const RESULTS_TRIES = 5;
/** A vote waits this long for the server before its button works again. */
const PENDING_MS = 5_000;
/** The longest a timer can wait: a longer one fires at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

export interface PollCardProps {
  messageId: string;
  poll: Poll;
  /** The question as the message's text renders (emoji, mentions, links); else plain. */
  questionHtml?: string;
  /** You posted it: you may end it (admins may end any). */
  own: boolean;
  selfId?: string;
  nameOf?: (userId: string) => string;
  /** The message's own marks (pinned), after the footer's status. */
  trailing?: ReactNode;
}

/**
 * A poll in a message: its question, then its answers as rows you pick and Vote. Once you have
 * voted, or it has ended, each answer shows its share as a bar behind the row (yours in the accent
 * tint), its count and percentage, and who chose it on hover. The line under it says how many
 * have voted and how long is left; it closes at its end without waiting for the server.
 */
export function PollCard({ messageId, poll, questionHtml, own, selfId, nameOf, trailing }: PollCardProps) {
  const admin = useChatStore((s) => {
    const role = s.servers.find((sv) => sv.id === s.activeServerId)?.role;
    return role === "owner" || role === "admin";
  });
  const endsAt = Date.parse(poll.endsAt);
  const [now, setNow] = useState(() => Date.now());
  const ended = poll.ended || now >= endsAt;
  const [selected, setSelected] = useState<number[]>([]);
  /** The poll as it was when you voted: waiting for the server until it changes. */
  const [pendingFor, setPendingFor] = useState<Poll | null>(null);
  const pending = pendingFor === poll;
  const [confirmingEnd, setConfirmingEnd] = useState(false);
  const answers = useMemo(() => poll.answers.map(answerHtml), [poll.answers]);

  useEffect(() => {
    if (poll.ended) return;
    const tick = setInterval(() => setNow(Date.now()), TICK_MS);
    const end = setTimeout(() => setNow(Date.now()), Math.min(MAX_TIMER_MS, Math.max(0, endsAt - Date.now()) + 50));
    return () => {
      clearInterval(tick);
      clearTimeout(end);
    };
  }, [poll.ended, endsAt]);

  // Ended here, but the results haven't come over the gateway (it was down, say): ask, again a
  // little later if the server's clock hasn't reached the end yet.
  const missing = ended && !(poll.ended && poll.results);
  useEffect(() => {
    if (!missing) return;
    let tries = 0;
    let timer: ReturnType<typeof setTimeout>;
    const ask = () => {
      timer = setTimeout(async () => {
        const fresh = await refreshPoll(messageId);
        if (!fresh?.ended && ++tries < RESULTS_TRIES) ask();
      }, RESULTS_GRACE_MS * 2 ** tries);
    };
    ask();
    return () => clearTimeout(timer);
  }, [missing, messageId]);

  useEffect(() => {
    if (!pendingFor) return;
    const timer = setTimeout(() => setPendingFor(null), PENDING_MS);
    return () => clearTimeout(timer);
  }, [pendingFor]);

  const mine = poll.results?.flatMap((r, i) => (selfId && r.voterIds.includes(selfId) ? [i] : [])) ?? [];
  const voted = mine.length > 0;
  // Until results come the answers stay rows to pick, closed at the end: the card keeps its
  // height until its message changes, which is when the list measures rows again.
  const choosing = !poll.results;
  // Results that come in as you vote (or as the poll ends) grow their bars from nothing; results
  // the message opens with just show.
  const [wasChoosing, setWasChoosing] = useState(choosing);
  if (choosing && !wasChoosing) setWasChoosing(true);
  const resultsArrived = !choosing && wasChoosing;

  function vote() {
    if (selected.length === 0 || pending) return;
    if (votePoll(messageId, [...selected].sort((a, b) => a - b))) setPendingFor(poll);
  }

  function removeVote() {
    if (pending) return;
    if (votePoll(messageId, [])) {
      setPendingFor(poll);
      setSelected([]);
    }
  }

  return (
    <div className="poll" data-ended={ended || undefined}>
      {questionHtml
        ? <MessageHtml as="div" className="poll-question" html={questionHtml} messageId={messageId} />
        : <div className="poll-question">{poll.question}</div>}
      <div className="poll-hint">{poll.multi ? "Select one or more answers" : "Select one answer"}</div>
      {choosing ? (
        <div className="poll-answers" role={poll.multi ? "group" : "radiogroup"} aria-label={poll.question}>
          {answers.map((answer, i) => {
            const checked = selected.includes(i);
            return (
              <label key={i} className="poll-answer" data-checked={checked || undefined} data-closed={ended || undefined}>
                <input
                  type={poll.multi ? "checkbox" : "radio"}
                  className="poll-check"
                  name={`poll-${messageId}`}
                  checked={checked}
                  disabled={pending || ended}
                  onChange={() => setSelected(poll.multi ? (checked ? selected.filter((s) => s !== i) : [...selected, i]) : [i])}
                />
                <MessageHtml className="poll-answer-text" html={answer} />
              </label>
            );
          })}
        </div>
      ) : (
        <div className="poll-answers" role="list" aria-label={poll.question} data-arrived={resultsArrived || undefined}>
          {answers.map((answer, i) => {
            const tally = poll.results?.[i];
            const percent = tally ? share(tally.count, poll.voterCount) : 0;
            const yours = mine.includes(i);
            const row = (
              <div key={i} className="poll-answer" role="listitem" data-result="" data-mine={yours || undefined}>
                {tally && <span className="poll-bar" style={{ "--share": percent / 100 }} aria-hidden="true" />}
                <MessageHtml className="poll-answer-text" html={answer} />
                {yours && <Check className="poll-mine" role="img" aria-label="Your vote" />}
                {tally && (
                  <span className="poll-numbers tabular-nums">
                    <span className="poll-count">{tally.count}</span>
                    <span className="poll-share">{percent}%</span>
                  </span>
                )}
              </div>
            );
            return tally && tally.count > 0 && nameOf
              ? <Tooltip key={i} content={chosenBy(tally.voterIds, nameOf, selfId)} delay={300}>{row}</Tooltip>
              : row;
          })}
        </div>
      )}
      <div className="poll-footer">
        <span className="poll-status tabular-nums">{pollStatus(poll, ended, endsAt - now)}{trailing}</span>
        {!ended && (
          <span className="poll-actions">
            {(own || admin) && <Button size="sm" variant="ghost" onClick={() => setConfirmingEnd(true)}>End poll</Button>}
            {voted
              ? <Button size="sm" variant="ghost" disabled={pending} onClick={removeVote}>Remove vote</Button>
              : <Button size="sm" variant="primary" disabled={selected.length === 0} loading={pending} onClick={vote}>Vote</Button>}
          </span>
        )}
      </div>

      <Dialog
        open={confirmingEnd}
        onClose={() => setConfirmingEnd(false)}
        size="sm"
        title="End poll"
        description="Voting stops now, and everyone sees the results."
        footer={(
          <>
            <Button variant="ghost" onClick={() => setConfirmingEnd(false)}>Cancel</Button>
            <Button
              variant="primary"
              onClick={() => {
                endPoll(messageId);
                setConfirmingEnd(false);
              }}
            >
              End poll
            </Button>
          </>
        )}
      />
    </div>
  );
}

/** Before a poll's question in search results, which show no card. */
export function PollMark() {
  return <ChartBarBig className="poll-mark" role="img" aria-label="Poll" />;
}
