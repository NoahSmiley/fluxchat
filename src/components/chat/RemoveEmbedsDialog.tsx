import { Button, Dialog } from "@/components/ui/index.js";

/** Confirms removing a message's embeds. Shift-clicking the remove control skips this. */
export function RemoveEmbedsDialog({ open, onCancel, onConfirm }: { open: boolean; onCancel: () => void; onConfirm: () => void }) {
  return (
    <Dialog
      open={open}
      onClose={onCancel}
      size="sm"
      title="Remove embeds"
      description="The previews of this message's links will be removed for everyone. Hold Shift when you click the remove button to skip this."
      footer={(
        <>
          <Button variant="secondary" onClick={onCancel}>Cancel</Button>
          <Button variant="danger" onClick={onConfirm}>Remove embeds</Button>
        </>
      )}
    />
  );
}
