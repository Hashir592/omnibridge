import type { ReactNode } from 'react';
import { cn } from '../lib/cn.ts';
import { formatPence } from '../lib/format.ts';

export interface StatementLine {
  label: ReactNode;
  /** Integer pence per column; null shows a dash, or `missing`. */
  values?: Array<number | null>;
  /** What a null means, for example "Not connected". */
  missing?: string;
  /** Opens the rows behind the figure of a column (FIN-2); the figure is then a button. */
  onOpen?: (column: number) => void;
  /** heading: a group title; line: an entry; subtotal and total: sums (total is the result). */
  kind?: 'heading' | 'line' | 'subtotal' | 'total';
  /** Shown under the label, for example where a figure comes from. */
  note?: ReactNode;
  /** A signal mark (Provisional, Estimate) after the label. */
  signal?: ReactNode;
  /** Right-hand text column, for example "+8.2%". */
  extra?: ReactNode;
}

/** A figure that opens the rows it is made of (FIN-2). */
export function FigureButton({
  pence,
  of,
  onClick,
}: {
  pence: number;
  /** What the figure is, for the accessible name. */
  of: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-label={`${formatPence(pence)}, ${of}: show the rows`}
      onClick={onClick}
      className="num -mx-1.5 rounded-[4px] px-1.5 py-0.5 underline decoration-border decoration-1 underline-offset-4 outline-none hover:text-brand-600 hover:decoration-brand-600 focus-visible:outline-2 focus-visible:outline-brand-600"
    >
      {formatPence(pence)}
    </button>
  );
}

/**
 * A money statement (VAT settlement, P&L, contribution profit): labels left, amounts right in
 * tabular figures. Totals are bold with a rule above; only a negative total turns red (a loss).
 */
export function Statement({
  label,
  columns,
  lines,
  extraHeader,
}: {
  label: string;
  columns: string[];
  lines: StatementLine[];
  extraHeader?: string;
}) {
  // With no figure to open in it, the box itself is the stop from which the keyboard scrolls it.
  const opens = lines.some((l) => l.onOpen && l.values?.some((v) => v !== null));
  return (
    <div
      className="overflow-x-auto"
      {...(opens ? {} : { tabIndex: 0, role: 'region', 'aria-label': label })}
    >
      <table aria-label={label} className="w-full border-collapse text-13">
        <thead>
          <tr className="h-10 bg-rail text-xs text-ink-muted">
            <th scope="col" className="border-b border-divider pl-5 text-left font-medium">
              Line
            </th>
            {columns.map((c) => (
              <th
                key={c}
                scope="col"
                className="border-b border-divider px-4 text-right font-medium whitespace-nowrap last:pr-5"
              >
                {c}
              </th>
            ))}
            {extraHeader !== undefined && (
              <th
                scope="col"
                className="border-b border-divider pr-5 text-right font-medium whitespace-nowrap"
              >
                {extraHeader}
              </th>
            )}
          </tr>
        </thead>
        <tbody>
          {lines.map((l, i) => {
            const kind = l.kind ?? 'line';
            if (kind === 'heading') {
              return (
                <tr key={i} className="h-10">
                  <th
                    scope="rowgroup"
                    colSpan={columns.length + 1 + (extraHeader !== undefined ? 1 : 0)}
                    className="border-b border-divider pt-3 pl-5 text-left text-xs font-semibold text-ink-muted"
                  >
                    {l.label}
                  </th>
                </tr>
              );
            }
            const sum = kind === 'subtotal' || kind === 'total';
            return (
              <tr
                key={i}
                className={cn(
                  'border-b border-divider',
                  sum ? 'h-11' : 'h-10',
                  kind === 'total' && 'bg-rail',
                )}
              >
                <th
                  scope="row"
                  className={cn(
                    'py-2 pl-5 text-left',
                    sum ? 'font-semibold text-ink' : 'pl-8 font-normal text-ink',
                  )}
                >
                  <span className="flex flex-wrap items-center gap-2">
                    {l.label}
                    {l.signal}
                  </span>
                  {l.note !== undefined && (
                    <span className="block text-xs font-normal text-ink-muted">{l.note}</span>
                  )}
                </th>
                {(l.values ?? []).map((v, j) => (
                  <td
                    key={j}
                    className={cn(
                      'num px-4 text-right whitespace-nowrap last:pr-5',
                      sum && 'font-semibold',
                      kind === 'total' && v !== null && v < 0 && 'text-danger',
                    )}
                  >
                    {v === null ? (
                      l.missing ? (
                        <span className="text-ink-muted">{l.missing}</span>
                      ) : (
                        <span className="text-ink-faint">-</span>
                      )
                    ) : l.onOpen ? (
                      <FigureButton
                        pence={v}
                        of={`${typeof l.label === 'string' ? l.label : ''}${columns.length > 1 ? `, ${columns[j] ?? ''}` : ''}`}
                        onClick={() => {
                          l.onOpen?.(j);
                        }}
                      />
                    ) : (
                      formatPence(v)
                    )}
                  </td>
                ))}
                {extraHeader !== undefined && (
                  <td className="num pr-5 text-right whitespace-nowrap text-ink-muted">
                    {l.extra}
                  </td>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
