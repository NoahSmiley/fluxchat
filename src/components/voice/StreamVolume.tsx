import { Volume1, Volume2, VolumeX } from "lucide-react";
import { Button, IconButton, Popover, type Side } from "@/components/ui/index.js";
import { PersonVolume } from "./PersonVolume.js";

/**
 * The watched stream's own volume, wherever it plays (the Streams tab, theatre mode, the floating
 * player, the pop-out): a button that opens the same 0–200% slider as a person's volume, with
 * Mute under it. Its level is the stream's own, apart from the streamer's voice, and plays under
 * the call's volume. The button shows the stream muted, quieter or as it comes.
 */
export function StreamVolume({ name, volume, muted, onVolume, onMuted, side = "bottom" }: {
  /** Whose stream. */
  name: string;
  /** 0..2, 1 as it comes. */
  volume: number;
  muted: boolean;
  onVolume: (volume: number) => void;
  onMuted: (muted: boolean) => void;
  side?: Side;
}) {
  const icon = muted || volume === 0 ? <VolumeX /> : volume < 1 ? <Volume1 /> : <Volume2 />;
  return (
    <Popover
      side={side}
      align="end"
      aria-label={`Stream volume for ${name}`}
      autoFocus="first"
      trigger={<IconButton size="sm" label={muted ? "Stream muted" : "Stream volume"} icon={icon} tooltipSide="bottom" />}
    >
      <div className="stream-volume">
        <PersonVolume
          username={name}
          label={`Stream volume for ${name}`}
          volume={volume}
          onChange={(v) => {
            onVolume(v);
            // Moving the slider is wanting to hear it.
            if (muted && v > 0) onMuted(false);
          }}
        />
        <Button size="sm" variant="secondary" aria-pressed={muted} onClick={() => onMuted(!muted)}>
          {muted ? "Unmute stream" : "Mute stream"}
        </Button>
      </div>
    </Popover>
  );
}
