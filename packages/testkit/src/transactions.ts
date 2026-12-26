interface Head {
  transactionRef: string;
  orderRef: string | null;
  payoutRef: string | null;
  postedAt: Date;
}

/**
 * Rows of a channel as the whole transactions they are part of, in the order given. A transaction
 * that names a line again starts over: the channel gave it twice.
 */
export function wholeTransactions<Row extends Head & { line: string }>(
  rows: readonly Row[],
): (Head & { parts: Row[] })[] {
  const out: (Head & { parts: Row[] })[] = [];
  const open = new Map<string, Row[]>();
  for (const row of rows) {
    const parts = open.get(row.transactionRef);
    if (parts !== undefined && parts.every((p) => p.line !== row.line)) {
      parts.push(row);
      continue;
    }
    const { transactionRef, orderRef, payoutRef, postedAt } = row;
    const started = [row];
    open.set(transactionRef, started);
    out.push({ transactionRef, orderRef, payoutRef, postedAt, parts: started });
  }
  return out;
}
