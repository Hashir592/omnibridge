import type { ReactNode } from 'react';

const marker = /^(?:- |(\d{1,3})\. )/;

// Pair exact runs of two stars within this line. A longer run is ordinary text.
function inline(line: string) {
  const parts: ReactNode[] = [];
  let from = 0;
  let open: number | undefined;
  for (const mark of line.matchAll(/\*+/g)) {
    if (mark[0] !== '**') continue;
    if (open === undefined) {
      open = mark.index;
    } else {
      parts.push(
        line.slice(from, open),
        <strong key={open}>{line.slice(open + 2, mark.index)}</strong>,
      );
      from = mark.index + 2;
      open = undefined;
    }
  }
  parts.push(line.slice(from));
  return parts;
}

export function NoteBody({ body }: { body: string }) {
  const lines = body.split(/\r\n?|\n/);
  const blocks: ReactNode[] = [];
  for (let i = 0; i < lines.length;) {
    const first = i;
    const line = lines[i] ?? '';
    const prefix = marker.exec(line);
    if (!prefix) {
      blocks.push(
        <p key={i} className="min-h-lh">
          {inline(line)}
        </p>,
      );
      i++;
      continue;
    }
    const numbered = prefix[1] !== undefined;
    const items: ReactNode[] = [];
    while (i < lines.length) {
      const item = lines[i] ?? '';
      const match = marker.exec(item);
      if (!match || (match[1] !== undefined) !== numbered) break;
      items.push(<li key={i}>{inline(item.slice(match[0].length))}</li>);
      i++;
    }
    blocks.push(
      numbered ? (
        <ol key={first} start={Number(prefix[1])} className="list-decimal pl-10">
          {items}
        </ol>
      ) : (
        <ul key={first} className="list-disc pl-6">
          {items}
        </ul>
      ),
    );
  }
  return (
    <div className="min-h-48 text-sm leading-6 whitespace-pre-wrap wrap-anywhere">{blocks}</div>
  );
}

export type Format = 'bold' | 'bullet' | 'number';

// Keep offsets in textarea coordinates. A selection ending just after a newline
// doesn't include the first character of the next line.
export function formatSelection(body: string, start: number, end: number, format: Format) {
  const left = body.slice(0, start).lastIndexOf('\n') + 1;
  const trailing = end > start && body[end - 1] === '\n';
  const right = trailing ? end - 1 : body.indexOf('\n', end);
  const stop = right < 0 ? body.length : right;
  const lines = body.slice(left, stop).split('\n');
  const removeList =
    format !== 'bold' &&
    lines.every((line) => (format === 'bullet' ? line.startsWith('- ') : /^\d{1,3}\. /.test(line)));
  let pos = left;
  let nextStart = start;
  let nextEnd = end;
  const changed = lines.map((line, index) => {
    const old = marker.exec(line)?.[0] ?? '';
    const a = Math.max(old.length, start === end ? 0 : start - pos);
    const b = start === end ? line.length : Math.min(line.length, end - pos);
    pos += line.length + 1;
    if (format === 'bold') {
      if (b < a || (b === a && start !== end)) return line;
      // After formatting the selection is inside the marks. A manual selection
      // can include them instead, and on a multiline selection both cases occur.
      const before = a >= old.length + 2 && line.slice(a - 2, a) === '**';
      const after = line.slice(b, b + 2) === '**';
      const from = before ? a - 2 : a;
      const to = after ? b + 2 : b;
      const part = line.slice(from, to);
      const remove = part.length >= 4 && part.startsWith('**') && part.endsWith('**');
      const content = remove ? part.slice(2, -2) : line.slice(a, b);
      const first = remove ? from : a;
      const last = remove ? to : b;
      const replacement = remove ? content : '**' + content + '**';
      if (index === 0) nextStart = left + first + (remove ? 0 : 2);
      if (index === lines.length - 1 && !trailing) {
        const previousEnd = start === end ? start - left : b;
        nextEnd += first + content.length + (remove ? 0 : 2) - previousEnd;
      } else nextEnd += replacement.length - (last - first);
      return line.slice(0, first) + replacement + line.slice(last);
    }
    const prefix = removeList ? '' : format === 'bullet' ? '- ' : String(index + 1) + '. ';
    if (index === 0) nextStart = left + prefix.length + Math.max(0, start - left - old.length);
    nextEnd += prefix.length - old.length;
    return prefix + line.slice(old.length);
  });
  return {
    body: body.slice(0, left) + changed.join('\n') + body.slice(stop),
    start: nextStart,
    end: Math.max(nextStart, nextEnd),
  };
}
