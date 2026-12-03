import { useImperativeHandle, useMemo, useState, type Ref } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { IconButton } from "@/components/ui/index.js";
import type { DateFilterKey } from "./SearchFilterDropdown.js";

const LABELS: Record<DateFilterKey, string> = { before: "Sent before", on: "Sent on", after: "Sent after" };
const WEEKDAYS = ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"];

const daysInMonth = (year: number, month: number) => new Date(year, month + 1, 0).getDate();
const pad = (n: number) => String(n).padStart(2, "0");
export const formatDateValue = (year: number, month: number, day: number) => `${year}-${pad(month + 1)}-${pad(day)}`;

/** A typed YYYY-MM-DD, or today. */
function initialDate(typed: string | null) {
  const m = typed?.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) {
    const year = parseInt(m[1]);
    const month = Math.min(11, Math.max(0, parseInt(m[2]) - 1));
    return { year, month, day: Math.min(Math.max(1, parseInt(m[3])), daysInMonth(year, month)) };
  }
  const today = new Date();
  return { year: today.getFullYear(), month: today.getMonth(), day: today.getDate() };
}

/** The month as weeks starting Monday, with nulls before the 1st and after the last day. */
export function monthGrid(year: number, month: number): (number | null)[][] {
  const lead = (new Date(year, month, 1).getDay() + 6) % 7;
  const cells: (number | null)[] = [...Array(lead).fill(null), ...Array.from({ length: daysInMonth(year, month) }, (_, i) => i + 1)];
  while (cells.length % 7) cells.push(null);
  const weeks: (number | null)[][] = [];
  for (let i = 0; i < cells.length; i += 7) weeks.push(cells.slice(i, i + 7));
  return weeks;
}

export interface SearchDatePickerHandle {
  apply: () => void;
  /** Move the marked day (the arrow keys in the search field). */
  step: (days: number) => void;
}

/** A month calendar for before:, on: and after:. A day applies at once; Enter applies the marked day. */
export function SearchDatePicker({ ref, mode, onApply, initialDate: typed }: {
  ref: Ref<SearchDatePickerHandle>;
  mode: DateFilterKey;
  onApply: (date: string) => void;
  initialDate: string | null;
}) {
  const [date, setDate] = useState(() => initialDate(typed));
  const { year, month, day } = date;
  const weeks = useMemo(() => monthGrid(year, month), [year, month]);
  const today = new Date();
  const isToday = (d: number) => d === today.getDate() && month === today.getMonth() && year === today.getFullYear();
  const title = new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric" }).format(new Date(year, month, 1));

  const stepMonth = (delta: number) => {
    const next = new Date(year, month + delta, 1);
    setDate({ year: next.getFullYear(), month: next.getMonth(), day: Math.min(day, daysInMonth(next.getFullYear(), next.getMonth())) });
  };

  useImperativeHandle(ref, () => ({
    apply: () => onApply(formatDateValue(year, month, day)),
    step: (days) => {
      const next = new Date(year, month, day + days);
      setDate({ year: next.getFullYear(), month: next.getMonth(), day: next.getDate() });
    },
  }));

  // Presses keep focus in the search field.
  return (
    <div className="search-calendar" onMouseDown={(e) => e.preventDefault()}>
      <div className="suggest-label">{LABELS[mode]}</div>
      <div className="search-calendar-head">
        <IconButton label="Previous month" icon={<ChevronLeft />} size="sm" tabIndex={-1} onClick={() => stepMonth(-1)} />
        <span className="search-calendar-title">{title}</span>
        <IconButton label="Next month" icon={<ChevronRight />} size="sm" tabIndex={-1} onClick={() => stepMonth(1)} />
      </div>
      <div className="search-calendar-grid" role="grid" aria-label={title}>
        <div role="row" className="search-calendar-week">
          {WEEKDAYS.map((w) => <span key={w} role="columnheader" className="search-calendar-weekday">{w}</span>)}
        </div>
        {weeks.map((week, i) => (
          <div key={i} role="row" className="search-calendar-week">
            {week.map((d, j) => (d === null ? <span key={j} role="gridcell" /> : (
              <button
                key={j}
                type="button"
                role="gridcell"
                tabIndex={-1}
                className="search-calendar-day"
                aria-selected={d === day}
                data-today={isToday(d) || undefined}
                onClick={() => onApply(formatDateValue(year, month, d))}
                onMouseEnter={() => setDate({ year, month, day: d })}
              >
                {d}
              </button>
            )))}
          </div>
        ))}
      </div>
    </div>
  );
}
