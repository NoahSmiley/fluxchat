import { memo, useEffect, useRef, useState } from "react";

/** The meters' range: -60 dBFS (silence, for a microphone) to 0 dBFS (full scale). */
const FLOOR_DB = -60;
const TICKS = [-60, -48, -36, -24, -12, 0];
/** Above this the signal is clipping or about to. */
const CLIP_DB = -1;
/** How long the peak tick holds its highest level. */
const PEAK_HOLD_MS = 1500;

const fraction = (db: number) => Math.min(Math.max((db - FLOOR_DB) / -FLOOR_DB, 0), 1);
const MINUS = "−";

/** dBFS to one decimal with a real minus sign: "−23.4". */
function formatDb(db: number | undefined): string {
  if (db === undefined || !Number.isFinite(db) || db <= -100) return `${MINUS}∞`;
  const text = Math.abs(db).toFixed(1);
  return db < 0 && text !== "0.0" ? `${MINUS}${text}` : text;
}

/** The highest value seen in the last PEAK_HOLD_MS. */
function usePeakHold(value: number | undefined): number | undefined {
  const samples = useRef<{ at: number; value: number }[]>([]);
  const [peak, setPeak] = useState<number | undefined>(undefined);
  useEffect(() => {
    if (value === undefined) {
      samples.current = [];
      setPeak(undefined);
      return;
    }
    const now = performance.now();
    samples.current = [...samples.current.filter((s) => now - s.at < PEAK_HOLD_MS), { at: now, value }];
    setPeak(Math.max(...samples.current.map((s) => s.value)));
  }, [value]);
  return peak;
}

/** A horizontal level meter in dBFS: fill to the level, a peak-hold tick, and the value in tabular numbers. */
export function LevelMeter({ label, dbfs }: { label: string; dbfs: number | undefined }) {
  const peak = usePeakHold(dbfs);
  const clipping = dbfs !== undefined && dbfs > CLIP_DB;
  return (
    <div className="level-meter" data-clipping={clipping || undefined}>
      <span className="level-meter-label">{label}</span>
      <div
        className="level-meter-track"
        role="meter"
        aria-label={label}
        aria-valuemin={FLOOR_DB}
        aria-valuemax={0}
        aria-valuenow={Math.round(Math.max(dbfs ?? FLOOR_DB, FLOOR_DB))}
        aria-valuetext={`${formatDb(dbfs)} dBFS`}
      >
        {/* Scaled and moved, never sized or placed: the compositor runs them without a layout. */}
        <div className="level-meter-fill" style={{ transform: `scaleX(${fraction(dbfs ?? FLOOR_DB).toFixed(3)})` }} />
        {peak !== undefined && peak > FLOOR_DB && (
          <div className="level-meter-peak" style={{ transform: `translateX(${(fraction(peak) * 100).toFixed(1)}%)` }} />
        )}
      </div>
      <span className="level-meter-value">{formatDb(dbfs)} dB</span>
    </div>
  );
}

/** The dBFS scale under a stack of LevelMeters, on the same columns. Static: the meters' updates skip it. */
export const MeterScale = memo(function MeterScale() {
  return (
    <div className="level-meter level-meter-scale" aria-hidden="true">
      <span />
      <div className="level-meter-ticks">
        {TICKS.map((db) => (
          <span key={db} className="level-meter-tick" style={{ left: `${fraction(db) * 100}%` }}>
            {db === 0 ? "0" : `${MINUS}${-db}`}
          </span>
        ))}
      </div>
      <span />
    </div>
  );
});
