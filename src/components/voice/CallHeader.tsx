import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { Volume2 } from "lucide-react";
import { Badge, SegmentedControl } from "@/components/ui/index.js";
import { CallSecurity } from "./CallSecurity.js";
import type { CallTab } from "@/stores/voice/call-tab.js";
import { ConnectionReadout } from "./ConnectionReadout.js";

/**
 * Narrower than this (a window under about 1040px beside the default sidebar), the encryption and
 * connection readouts keep their icons and drop their words, so they never run under the tabs.
 */
const COMPACT_BELOW_PX = 736;

/** Whether `ref` is narrower than the readouts need, kept current as it resizes. */
function useCompact(ref: RefObject<HTMLElement | null>): boolean {
  const [compact, setCompact] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const check = () => setCompact(el.clientWidth < COMPACT_BELOW_PX);
    check();
    if (typeof ResizeObserver !== "function") return;
    const resize = new ResizeObserver(check);
    resize.observe(el);
    return () => resize.disconnect();
  }, [ref]);
  return compact;
}

interface CallHeaderProps {
  channelName: string;
  people: number;
  streams: number;
  tab: CallTab;
  onTab: (tab: CallTab) => void;
}

/** The room, how many are in it, the call's views, its encryption, and the connection. */
export function CallHeader({ channelName, people, streams, tab, onTab }: CallHeaderProps) {
  const header = useRef<HTMLElement>(null);
  const compact = useCompact(header);

  return (
    <header ref={header} className="call-header">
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
        <CallSecurity compact={compact} />
        <ConnectionReadout compact={compact} />
      </div>
    </header>
  );
}
