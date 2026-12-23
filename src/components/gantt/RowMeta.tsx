import { days2 } from '@/lib/gantt/columns'

// The second line of an activity where the table has no columns for it. A cut float reads as another number, so it
// never shrinks: a long ID gives way first (the name is above it), then the dates.
export function RowMeta({ id, dot, dates, float }: { id: string | null; dot: string; dates: string; float: number | null | undefined }) {
  // whitespace-pre keeps the spaces around the dots, which `truncate` would drop.
  return (
    <span className="flex min-w-0 items-baseline whitespace-pre text-caption tabular-nums text-warm-600">
      <span aria-hidden="true" className={`mr-1.5 inline-block h-2 w-2 flex-shrink-0 rounded-full md:hidden ${dot}`} />
      {id && <span className="min-w-0 overflow-hidden text-ellipsis" style={{ flexShrink: 9999 }}>{id}</span>}
      {dates && <span className="min-w-0 overflow-hidden text-ellipsis">{id ? ' · ' : ''}{dates}</span>}
      {float != null && <span data-float className={`flex-shrink-0 ${float < 0 ? 'font-semibold text-status-at-risk' : ''}`}>{id || dates ? ' · ' : ''}float {days2(float)}d</span>}
    </span>
  )
}
