import { Popover } from "@/components/ui/index.js";
import { qualityDetail, qualityLabel, useCallQuality, useNativePlayout, type CallQuality, type QualityGrade } from "./callQuality.js";
import { HeaderReadout } from "./HeaderReadout.js";

const ms = (v: number) => `${Math.round(v)} ms`;

/**
 * Three bars filled to the grade: all three when good, two when fair, one (in danger) when poor,
 * none while measuring. The call header and the voice panel both show the connection with these.
 */
export function SignalBars({ grade }: { grade: QualityGrade }) {
  return <span className="call-signal" data-grade={grade} aria-hidden="true"><span /><span /><span /></span>;
}

function Row({ label, value }: { label: string; value: string | null }) {
  return (
    <div className="call-quality-row">
      <dt>{label}</dt>
      <dd>{value ?? "Not measured"}</dd>
    </div>
  );
}

function Details({ quality }: { quality: CallQuality }) {
  const { rttMs } = quality;
  const playout = useNativePlayout();
  return (
    <div className="call-quality-details">
      <div className="call-quality-head">
        <span className="type-2xs call-quality-heading">Connection</span>
        <span className="call-quality-grade" data-grade={quality.grade}>{qualityLabel(quality)}</span>
      </div>
      <dl>
        <Row label="Round trip" value={rttMs === null ? null : ms(rttMs)} />
        {playout && (
          <>
            <Row label="Playout buffer" value={`${ms(playout.bufferMs)} (target ${ms(playout.targetMs)})`} />
            <Row label="Audio concealed" value={ms(playout.concealedMs)} />
            <Row label="Buffer underruns" value={String(playout.underruns)} />
          </>
        )}
      </dl>
      <p className="call-quality-note">
        The grade is the worse of two measurements: the round trip to the voice server, every 2 seconds, and
        how deep jitter pushes the voice engine's playout buffer. The engine does not report loss.
      </p>
    </div>
  );
}

/**
 * The call's connection in the header: the bars and the grade, with the figures on click. In a
 * narrow header a good or fair connection shows only its bars.
 */
export function ConnectionReadout({ compact = false }: { compact?: boolean }) {
  const quality = useCallQuality();
  const label = qualityLabel(quality);

  return (
    <Popover
      side="bottom"
      align="end"
      aria-label="Connection details"
      trigger={
        <HeaderReadout
          className="call-quality"
          data-grade={quality.grade}
          aria-label={`Connection: ${label}. Show details`}
          icon={<SignalBars grade={quality.grade} />}
          word={label}
          detail={qualityDetail(quality)}
          compact={compact}
          alert={quality.reconnecting || quality.grade === "poor"}
        />
      }
    >
      <Details quality={quality} />
    </Popover>
  );
}
