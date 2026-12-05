import type { CompareTagView } from "@/lib/comparison";

const TONE: Record<CompareTagView["tone"], string> = {
  up: "text-success",
  down: "text-muted",
  flat: "text-muted",
  reference: "text-muted",
};

/**
 * fase-1 B — the ONLY line under a results card's value: «▲ 84 % vs oct». The previous value is the
 * hover title and, for screen readers, said after the tag. The rule is `compareTag` (lib/comparison).
 */
export function CompareTag({ view, className = "" }: { view: CompareTagView | null; className?: string }) {
  if (!view) return null;
  return (
    <span className={`text-xs tabular-nums ${TONE[view.tone]} ${className}`} title={view.title} data-compare={view.tone}>
      {view.text}
      <span className="sr-only"> ({view.title})</span>
    </span>
  );
}
