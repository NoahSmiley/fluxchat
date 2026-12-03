import { X } from "lucide-react";

/** An applied filter inside the search field: "from: noah", with a remove button. */
export function SearchFilterTag({ label, value, onRemove }: { label: string; value: string; onRemove: () => void }) {
  return (
    <span className="search-tag search-filter-tag">
      <span className="search-tag-key">{label}:</span>
      <span className="search-tag-value">{value}</span>
      <button
        type="button"
        className="search-tag-remove"
        aria-label={`Remove ${label} filter`}
        tabIndex={-1}
        onMouseDown={(e) => {
          e.preventDefault();
          onRemove();
        }}
      >
        <X />
      </button>
    </span>
  );
}
