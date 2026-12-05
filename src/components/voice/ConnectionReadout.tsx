import { Popover } from "@/components/ui/index.js";
import { isNativeVoice } from "@/stores/voice/native.js";
import { useCallQuality, useNativePlayout, type CallQuality, type QualityGrade } from "./callQuality.js";

const GRADE_LABELS: Record<QualityGrade, string> = {
  good: "Good",
  fair: "Fair",
  poor: "Poor",
  unknown: "Not measured",
};

const ms = (v: number) => `${Math.round(v)} ms`;
const percent = (v: number) => `${v.toFixed(1)}%`;

/** Three bars, filled to the grade: all three when good, one (in danger) when poor. */
function SignalBars({ grade }: { grade: QualityGrade }) {
  return (
    <span className="call-signal" data-grade={grade} aria-hidden="true">
      <span /><span /><span />
    </span>
  );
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
  const { rttMs, lossPercent, jitterMs, reconnecting } = quality;
  const playout = useNativePlayout();
  return (
    <div className="call-quality-details">
      <div className="call-quality-head">
        <span className="type-2xs call-quality-heading">Connection</span>
        <span className="call-quality-grade" data-grade={quality.grade}>
          {reconnecting ? "Reconnecting" : GRADE_LABELS[quality.grade]}
        </span>
      </div>
      <dl>
        <Row label="Round trip" value={rttMs === null ? null : ms(rttMs)} />
        <Row label="Packet loss" value={lossPercent === null ? null : percent(lossPercent)} />
        <Row label="Jitter" value={jitterMs === null ? null : ms(jitterMs)} />
        {playout && (
          <>
            <Row label="Playout buffer" value={`${ms(playout.bufferMs)} (target ${ms(playout.targetMs)})`} />
            <Row label="Audio concealed" value={ms(playout.concealedMs)} />
            <Row label="Buffer underruns" value={String(playout.underruns)} />
          </>
        )}
      </dl>
      <p className="call-quality-note">
        {isNativeVoice()
          ? "Round trip to the voice server, measured every 2 seconds. The voice engine reports its playout buffer; it does not report loss."
          : "Your microphone's path to the voice server, as the server reports it, every 2 seconds."}
      </p>
    </div>
  );
}

/** The call's connection in the header: signal bars, round trip and loss, with details on click. */
export function ConnectionReadout() {
  const quality = useCallQuality();
  const { rttMs, lossPercent, grade, reconnecting } = quality;
  const figures = reconnecting
    ? ["Reconnecting"]
    : [rttMs !== null ? ms(rttMs) : null, lossPercent !== null ? `${percent(lossPercent)} loss` : null].filter((f) => f !== null);
  const summary = figures.length > 0 ? figures : [GRADE_LABELS[grade]];

  return (
    <Popover
      side="bottom"
      align="end"
      aria-label="Connection details"
      trigger={
        <button type="button" className="call-quality" data-grade={grade} aria-label={`Connection: ${summary.join(", ")}. Show details`}>
          <SignalBars grade={grade} />
          {summary.map((figure) => <span key={figure} className="call-quality-figure">{figure}</span>)}
        </button>
      }
    >
      <Details quality={quality} />
    </Popover>
  );
}
