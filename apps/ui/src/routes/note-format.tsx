import type { ReactNode } from 'react';

const marker = /^(?:- |(\d{1,3})\. )/;

// Pair exact runs of two stars within this line. A longer run is ordinary text.
function spans(line: string) {
  const parts: Array<{ text: string; bold: boolean; start: number }> = [];
  let from = 0;
  let open: number | undefined;
  for (const mark of line.matchAll(/\*+/g)) {
    if (mark[0] !== '**') continue;
    if (open === undefined) {
      open = mark.index;
    } else {
      if (open > from) parts.push({ text: line.slice(from, open), bold: false, start: from });
      parts.push({ text: line.slice(open + 2, mark.index), bold: true, start: open + 2 });
      from = mark.index + 2;
      open = undefined;
    }
  }
  if (from < line.length) parts.push({ text: line.slice(from), bold: false, start: from });
  return parts;
}

function inline(line: string) {
  return spans(line).map(({ text, bold, start }) =>
    bold ? <strong key={start}>{text}</strong> : text,
  );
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

// Work on the same runs of visible text as Read. Marks and list prefixes are never
// selected text. A caret inside a bold run targets just that run, otherwise the line.
function boldSelection(
  body: string,
  lines: string[],
  left: number,
  stop: number,
  start: number,
  end: number,
  trailing: boolean,
) {
  let pos = left;
  const rows = lines.map((line) => {
    const prefix = marker.exec(line)?.[0] ?? '';
    const parts = spans(line.slice(prefix.length));
    const offset = pos + prefix.length;
    pos += line.length + 1;
    const hit =
      start === end
        ? parts.find(
            (p) => p.bold && start >= offset + p.start && start <= offset + p.start + p.text.length,
          )
        : undefined;
    const pieces = parts.flatMap((part) => {
      const { text, bold } = part;
      if (start === end) return [{ text, bold, selected: !hit || hit === part }];
      const at = offset + part.start;
      const a = Math.max(0, start - at);
      const b = Math.min(text.length, end - at);
      if (a >= b) return [{ text, bold, selected: false }];
      return [
        { text: text.slice(0, a), bold, selected: false },
        { text: text.slice(a, b), bold, selected: true },
        { text: text.slice(b), bold, selected: false },
      ].filter((piece) => piece.text.length > 0);
    });
    return { prefix, pieces };
  });
  const add = rows.some((row) => row.pieces.some((piece) => piece.selected && !piece.bold));
  let first: number | undefined;
  let last = end;
  pos = left;
  const changed = rows.map(({ prefix, pieces }) => {
    let line = prefix;
    let bold = false;
    for (const piece of pieces) {
      const next = piece.selected ? add : piece.bold;
      if (next !== bold) line += '**';
      bold = next;
      if (piece.selected) first ??= pos + line.length;
      line += piece.text;
      if (piece.selected) last = pos + line.length;
    }
    if (bold) line += '**';
    pos += line.length + 1;
    return line;
  });
  // An unmatched literal star beside an inserted mark could change where Read
  // pairs it. Leave the input intact when the new marks cannot represent the text.
  if (
    first === undefined ||
    changed.some((line, i) => {
      const row = rows[i];
      if (!row) return false;
      const plain = spans(line.slice(row.prefix.length))
        .map((p) => p.text)
        .join('');
      return plain !== row.pieces.map((p) => p.text).join('');
    })
  )
    return { body, start, end };
  return {
    body: body.slice(0, left) + changed.join('\n') + body.slice(stop),
    start: first,
    end: trailing ? pos : last,
  };
}

// Keep offsets in textarea coordinates. A selection ending just after a newline
// doesn't include the first character of the next line.
export function formatSelection(body: string, start: number, end: number, format: Format) {
  const left = body.slice(0, start).lastIndexOf('\n') + 1;
  const trailing = end > start && body[end - 1] === '\n';
  const right = trailing ? end - 1 : body.indexOf('\n', end);
  const stop = right < 0 ? body.length : right;
  const lines = body.slice(left, stop).split('\n');
  if (format === 'bold') return boldSelection(body, lines, left, stop, start, end, trailing);
  const removeList = lines.every((line) =>
    format === 'bullet' ? line.startsWith('- ') : /^\d{1,3}\. /.test(line),
  );
  let nextStart = start;
  let nextEnd = end;
  const changed = lines.map((line, index) => {
    const old = marker.exec(line)?.[0] ?? '';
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
