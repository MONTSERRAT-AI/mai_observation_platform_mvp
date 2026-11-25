import type { ReactNode } from "react";

/** The ficha system's icons: 16px line glyphs on currentColor, decorative (aria-hidden). */
function Glyph({ children, className = "size-4" }: { children: ReactNode; className?: string }) {
  return (
    <svg aria-hidden viewBox="0 0 16 16" className={`${className} shrink-0`} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      {children}
    </svg>
  );
}

export const IconChat = () => (
  <Glyph>
    <path d="M3 3.5h10a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H7l-3 2.5v-2.5H3a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1Z" />
  </Glyph>
);
export const IconPhone = () => (
  <Glyph>
    <path d="M5.5 2.5 4 2 2.5 3.5c0 5.5 4.5 10 10 10L14 12l-.5-1.5-2.5-1-1.5 1.5a6 6 0 0 1-4-4L7 5.5l-1-2.5Z" />
  </Glyph>
);
export const IconCalendarPlus = () => (
  <Glyph>
    <rect x="2.5" y="3.5" width="11" height="10" rx="1.5" />
    <path d="M2.5 6.5h11M5.5 2v3M10.5 2v3M8 8.5v3M6.5 10h3" />
  </Glyph>
);
export const IconRecord = () => (
  <Glyph>
    <rect x="2.5" y="2.5" width="11" height="11" rx="1.5" />
    <circle cx="8" cy="6.5" r="1.75" />
    <path d="M5 11.5c.6-1.3 1.7-2 3-2s2.4.7 3 2" />
  </Glyph>
);
export const IconClose = () => (
  <Glyph>
    <path d="m4 4 8 8M12 4l-8 8" />
  </Glyph>
);
export const IconMore = () => (
  <Glyph>
    <circle cx="3.5" cy="8" r=".75" fill="currentColor" />
    <circle cx="8" cy="8" r=".75" fill="currentColor" />
    <circle cx="12.5" cy="8" r=".75" fill="currentColor" />
  </Glyph>
);
export const IconChevron = ({ open = false }: { open?: boolean }) => (
  <Glyph className={`size-3.5 transition-transform motion-reduce:transition-none ${open ? "rotate-90" : ""}`}>
    <path d="m6 4 4 4-4 4" />
  </Glyph>
);
export const IconSearch = () => (
  <Glyph>
    <circle cx="7" cy="7" r="4.25" />
    <path d="m10.25 10.25 3.25 3.25" />
  </Glyph>
);
export const IconCheck = () => (
  <Glyph className="size-3.5">
    <path d="m3.5 8.5 3 3 6-7" />
  </Glyph>
);
