import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { create } from "zustand";
import { Plus, X } from "lucide-react";
import { postPoll } from "@/stores/chat/polls.js";
import { Button, Dialog, IconButton, Input, Select, Toggle } from "@/components/ui/index.js";
import { DialogError, DialogField } from "@/components/modals/DialogField.js";
import { checkPoll, DEFAULT_DURATION, DURATIONS, MAX_ANSWER, MAX_ANSWERS, MAX_QUESTION, MIN_ANSWERS, type DurationValue } from "./pollText.js";
import "./polls.css";

/** The channel Create poll posts in while it's open, and a key that empties it each time it opens. */
const usePollDialog = create<{ channelId: string | null; key: number }>(() => ({ channelId: null, key: 0 }));

/** Opens Create poll for a channel (the composer's "+"). */
export const openCreatePoll = (channelId: string) => usePollDialog.setState((s) => ({ channelId, key: s.key + 1 }));

/** Create poll where the channel view mounts it, opened by openCreatePoll. */
export function CreatePollHost() {
  const { channelId, key } = usePollDialog();
  return <CreatePollDialog key={key} open={channelId !== null} channelId={channelId} onClose={() => usePollDialog.setState({ channelId: null })} />;
}

/**
 * Create poll, from the composer's "+" in a channel: the question, two answers to start (Add
 * answer up to ten, remove buttons from the third), Allow multiple answers and the duration. Post
 * enables once the server would take it; empty answer fields are left out. Give it a new `key`
 * each time it opens, so it starts empty, and keep it mounted so it can close.
 */
export function CreatePollDialog({ open, channelId, onClose }: {
  open: boolean;
  /** Where it posts. */
  channelId: string | null;
  onClose: () => void;
}) {
  const formId = useId();
  const multiLabel = useId();
  const questionRef = useRef<HTMLInputElement>(null);
  const answersRef = useRef<HTMLDivElement>(null);
  const [question, setQuestion] = useState("");
  const [answers, setAnswers] = useState(() => Array<string>(MIN_ANSWERS).fill(""));
  const [multi, setMulti] = useState(false);
  const [duration, setDuration] = useState<DurationValue>(DEFAULT_DURATION);
  const [offline, setOffline] = useState(false);
  const [focusAnswer, setFocusAnswer] = useState<number | null>(null);
  const check = checkPoll(question, answers);
  const removable = answers.length > MIN_ANSWERS;

  // A field just added, or the one after a removed one, takes the caret.
  useEffect(() => {
    if (focusAnswer === null) return;
    answersRef.current?.querySelectorAll("input")[focusAnswer]?.focus();
    setFocusAnswer(null);
  }, [focusAnswer]);

  function post(e: FormEvent) {
    e.preventDefault();
    if (!check.ok || !channelId) return;
    const sent = postPoll(channelId, { question: question.trim(), answers: check.answers, multi, durationHours: Number(duration) });
    if (sent) onClose();
    else setOffline(true);
  }

  return (
    <Dialog
      open={open}
      onClose={onClose}
      size="sm"
      initialFocus={questionRef}
      title="Create poll"
      footer={(
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button type="submit" form={formId} variant="primary" disabled={!check.ok}>Post</Button>
        </>
      )}
    >
      <form id={formId} className="dialog-form" onSubmit={post}>
        <DialogField label="Question">
          <Input
            ref={questionRef}
            value={question}
            maxLength={MAX_QUESTION}
            placeholder="What do you want to ask?"
            onChange={(e) => setQuestion(e.target.value)}
          />
        </DialogField>
        <div className="dialog-field" role="group" aria-label="Answers">
          <span className="dialog-field-label" aria-hidden="true">Answers</span>
          <div ref={answersRef} className="poll-form-answers">
            {answers.map((answer, i) => (
              <div key={i} className="poll-form-answer">
                <Input
                  value={answer}
                  maxLength={MAX_ANSWER}
                  placeholder={`Answer ${i + 1}`}
                  aria-label={`Answer ${i + 1}`}
                  invalid={check.repeats.includes(i)}
                  onChange={(e) => setAnswers(answers.map((a, j) => (j === i ? e.target.value : a)))}
                />
                {i >= MIN_ANSWERS ? (
                  <IconButton
                    label={`Remove answer ${i + 1}`}
                    icon={<X />}
                    size="sm"
                    onClick={() => {
                      setAnswers(answers.filter((_, j) => j !== i));
                      setFocusAnswer(Math.min(i, answers.length - 2));
                    }}
                  />
                ) : removable && <span className="poll-form-answer-spacer" aria-hidden="true" />}
              </div>
            ))}
          </div>
          {answers.length < MAX_ANSWERS && (
            <Button
              className="poll-form-add"
              size="sm"
              variant="ghost"
              icon={<Plus />}
              onClick={() => {
                setAnswers([...answers, ""]);
                setFocusAnswer(answers.length);
              }}
            >
              Add answer
            </Button>
          )}
        </div>
        <div className="poll-form-rows">
          <div className="poll-form-row">
            <span id={multiLabel} className="poll-form-row-label">Allow multiple answers</span>
            <Toggle checked={multi} onChange={setMulti} aria-labelledby={multiLabel} />
          </div>
          <div className="poll-form-row">
            <span className="poll-form-row-label" aria-hidden="true">Duration</span>
            <Select
              value={duration}
              onChange={setDuration}
              options={DURATIONS.map(({ value, label }) => ({ value, label }))}
              width={140}
              aria-label="Duration"
            />
          </div>
        </div>
        {check.error && <DialogError>{check.error}</DialogError>}
        {offline && !check.error && <DialogError>Reconnecting. Post again in a moment.</DialogError>}
      </form>
    </Dialog>
  );
}
