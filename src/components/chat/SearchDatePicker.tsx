import { useState, useImperativeHandle, type Ref } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import type { DateFilterKey } from "./SearchFilterDropdown.js";

const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

const LABELS: Record<DateFilterKey, string> = { before: "Before Date", on: "On Date", after: "After Date" };

const daysInMonth = (year: number, month: number) => new Date(year, month + 1, 0).getDate();

const formatDate = (year: number, month: number, day: number) =>
  `${year}-${String(month + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;

/** A typed YYYY-MM-DD, or today. */
function initialDate(typed: string | null) {
  const m = typed?.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) {
    const year = parseInt(m[1]);
    const month = parseInt(m[2]) - 1;
    return { year, month, day: Math.min(parseInt(m[3]), daysInMonth(year, month)) };
  }
  const today = new Date();
  return { year: today.getFullYear(), month: today.getMonth(), day: today.getDate() };
}

export interface SearchDatePickerHandle {
  apply: () => void;
}

function Stepper({ value, onStep }: { value: string | number; onStep: (delta: number) => void }) {
  return (
    <div className="search-date-stepper">
      <button onMouseDown={(e) => { e.preventDefault(); onStep(-1); }}><ChevronLeft size={11} /></button>
      <span>{value}</span>
      <button onMouseDown={(e) => { e.preventDefault(); onStep(1); }}><ChevronRight size={11} /></button>
    </div>
  );
}

export function SearchDatePicker({ ref, mode, onApply, initialDate: typed }: {
  ref: Ref<SearchDatePickerHandle>;
  mode: DateFilterKey;
  onApply: (date: string) => void;
  initialDate: string | null;
}) {
  const [date, setDate] = useState(() => initialDate(typed));
  const { year, month, day } = date;

  // Changing year or month clamps the day to the new month's length.
  const update = (next: { year: number; month: number; day: number }) =>
    setDate({ ...next, day: Math.min(next.day, daysInMonth(next.year, next.month)) });
  const apply = () => onApply(formatDate(year, month, Math.min(day, daysInMonth(year, month))));

  useImperativeHandle(ref, () => ({ apply }));

  return (
    <>
      <div className="search-filter-section-label">{LABELS[mode]}</div>
      <div className="search-date-picker">
        <div className="search-date-picker-fields">
          <div className="search-date-picker-field">
            <span className="search-date-picker-label">Year</span>
            <Stepper value={year} onStep={(delta) => update({ ...date, year: year + delta })} />
          </div>
          <div className="search-date-picker-field">
            <span className="search-date-picker-label">Month</span>
            <select className="search-date-select" value={month} onChange={(e) => update({ ...date, month: parseInt(e.target.value) })}>
              {MONTH_NAMES.map((name, i) => <option key={i} value={i}>{name}</option>)}
            </select>
          </div>
          <div className="search-date-picker-field">
            <span className="search-date-picker-label">Day</span>
            <Stepper
              value={String(day).padStart(2, "0")}
              onStep={(delta) => setDate({ ...date, day: Math.max(1, Math.min(daysInMonth(year, month), day + delta)) })}
            />
          </div>
        </div>
        <div className="search-date-preview">{formatDate(year, month, day)}</div>
        <button className="search-date-apply" onMouseDown={(e) => { e.preventDefault(); apply(); }}>Apply</button>
      </div>
    </>
  );
}
