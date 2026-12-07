/**
 * "GIF" in a rounded frame, drawn on lucide's 24px grid with its round caps and joins, so it sits
 * with the lucide icons beside it (base.css draws every `svg.lucide` at 1.75).
 */
export function GifIcon() {
  return (
    <svg
      className="lucide"
      xmlns="http://www.w3.org/2000/svg"
      width="24"
      height="24"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="2" y="5" width="20" height="14" rx="2.5" />
      <path d="M9.5 9.5H7.5a2.5 2.5 0 0 0 0 5H9.5V12H8" />
      <path d="M12.5 9.5v5" />
      <path d="M18.5 9.5H15.5v5M15.5 12h2.25" />
    </svg>
  );
}
