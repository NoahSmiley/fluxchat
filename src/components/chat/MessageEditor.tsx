import { useLayoutEffect, useRef } from "react";
import { getDivPlainText, setEditableText, twemojifyKeepingCaret } from "@/lib/contentEditable.js";

/** Editing a message in place: the field takes the message's text; Enter saves, Escape cancels. */
export function MessageEditor({ initialText, onSave, onCancel }: {
  initialText: string;
  onSave: (text: string) => void;
  onCancel: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const div = ref.current;
    if (!div) return;
    setEditableText(div, initialText, initialText.length);
    div.focus({ preventScroll: true });
    // The field is taller than the text was; a list pinned to the bottom grows upward and can
    // push this message out of view. Once that has settled, bring the whole message into view.
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => div.closest(".msg")?.scrollIntoView({ block: "nearest" }));
    });
    return () => cancelAnimationFrame(frame);
    // Only when editing starts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const save = () => {
    const text = ref.current ? getDivPlainText(ref.current).trim() : "";
    if (text && text !== initialText.trim()) onSave(text);
    else onCancel();
  };

  return (
    <div className="msg-editor message-edit-form">
      <div
        ref={ref}
        contentEditable
        suppressContentEditableWarning
        role="textbox"
        aria-multiline="true"
        aria-label="Edit message"
        className="msg-editor-field composer-field"
        onInput={(e) => twemojifyKeepingCaret(e.currentTarget)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            save();
          } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            onCancel();
          }
        }}
        onPaste={(e) => {
          e.preventDefault();
          document.execCommand("insertText", false, e.clipboardData.getData("text/plain"));
          twemojifyKeepingCaret(e.currentTarget);
        }}
      />
      <p className="msg-editor-hint">
        Escape to <button type="button" onClick={onCancel}>cancel</button>
        <span aria-hidden="true"> · </span>
        Enter to <button type="button" onClick={save}>save</button>
      </p>
    </div>
  );
}
