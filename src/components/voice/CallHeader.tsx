import { Volume2 } from "lucide-react";
import { Badge, SegmentedControl } from "@/components/ui/index.js";
import { CallSecurity } from "./CallSecurity.js";
import type { CallTab } from "@/stores/voice/call-tab.js";
import { ConnectionReadout } from "./ConnectionReadout.js";

export type { CallTab };

interface CallHeaderProps {
  channelName: string;
  people: number;
  streams: number;
  tab: CallTab;
  onTab: (tab: CallTab) => void;
}

/** The room, how many are in it, the call's views, its encryption, and the connection. */
export function CallHeader({ channelName, people, streams, tab, onTab }: CallHeaderProps) {
  return (
    <header className="call-header">
      <div className="call-header-title">
        <Volume2 className="call-header-icon" aria-hidden="true" />
        <h1 className="call-header-name">{channelName}</h1>
        <span className="call-header-count">{people === 1 ? "1 person" : `${people} people`}</span>
      </div>
      <SegmentedControl<CallTab>
        aria-label="Call view"
        size="sm"
        value={tab}
        onChange={onTab}
        options={[
          { value: "voice", label: "Voice" },
          {
            value: "streams",
            label: streams > 0 ? <span className="call-header-tab">Streams<Badge count={streams} /></span> : "Streams",
            "aria-label": streams > 0 ? `Streams, ${streams} live` : "Streams",
          },
          { value: "music", label: "Music" },
          { value: "sounds", label: "Sounds" },
        ]}
      />
      <div className="call-header-end">
        <CallSecurity />
        <ConnectionReadout />
      </div>
    </header>
  );
}
