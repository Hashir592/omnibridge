// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { NoteBody, formatSelection } from './note-format.tsx';

afterEach(cleanup);

it('[TOOL-2] only column-one marks group consecutive lines, with bold inside a list and the first number retained', () => {
  const { container } = render(
    <NoteBody
      body={'**Start** here\n- one\n- **two**\n12. a\n13. b\n\n999. end\n - literal\n- - flat'}
    />,
  );
  expect(screen.getAllByRole('list').map((el) => el.tagName)).toEqual(['UL', 'OL', 'OL', 'UL']);
  expect([...container.querySelectorAll('ol')].map((el) => el.start)).toEqual([12, 999]);
  expect([...container.querySelectorAll('strong')].map((el) => el.textContent)).toEqual([
    'Start',
    'two',
  ]);
  expect(screen.getAllByRole('listitem').map((el) => el.textContent)).toEqual([
    'one',
    'two',
    'a',
    'b',
    'end',
    '- flat',
  ]);
  expect(container.textContent).toContain(' - literal');
});

it('[TOOL-2] HTML, links, stray marks, blank lines and old line breaks remain literal', () => {
  const lines = [
    '<b>Hi</b> https://example.org',
    '*',
    'open **',
    '**next',
    '****',
    '',
    '-5',
    '2026. ',
    'tail  ',
    '',
  ];
  const { container } = render(<NoteBody body={lines.join('\r\n')} />);
  expect(container.querySelector('b,a,strong,ul,ol')).toBeNull();
  expect([...container.querySelectorAll('p')].map((p) => p.textContent)).toEqual(lines);
});

it('[TOOL-2] handles 20,000 characters including unbroken runs of stars', () => {
  const body = '*'.repeat(19994) + ' **x**';
  const { container } = render(<NoteBody body={body} />);
  expect(container.querySelector('strong')?.textContent).toBe('x');
  expect(container.textContent).toHaveLength(19996);
});

it('[TOOL-2] list buttons use whole lines, exclude the next unselected line and keep the selection', () => {
  const numbered = formatSelection('a\nb\nc', 0, 4, 'number');
  expect(numbered).toEqual({ body: '1. a\n2. b\nc', start: 3, end: 10 });
  expect(formatSelection('a\nb', 2, 2, 'bullet')).toEqual({ body: 'a\n- b', start: 4, end: 4 });
  expect(formatSelection('- abc', 3, 3, 'bold').body).toBe('- **abc**');
  expect(formatSelection('ab\ncd', 0, 5, 'bold').body).toBe('**ab**\n**cd**');
});

it('[TOOL-2] pressing the same format twice removes it without losing the selection', () => {
  for (const format of ['bold', 'bullet', 'number'] as const) {
    for (const text of ['Pack', 'Pack\nGlass', 'Pack\nGlass\n']) {
      const first = formatSelection(text, 0, text.length, format);
      expect(formatSelection(first.body, first.start, first.end, format)).toEqual({
        body: text,
        start: 0,
        end: text.length,
      });
    }
  }
  expect(formatSelection('a **word** here', 4, 8, 'bold')).toEqual({
    body: 'a word here',
    start: 2,
    end: 6,
  });
  expect(formatSelection('a **word** here', 2, 10, 'bold').body).toBe('a word here');
  expect(formatSelection('- **word**', 5, 5, 'bold').body).toBe('- word');
  expect(formatSelection('12. tea', 5, 5, 'number').body).toBe('tea');
  expect(formatSelection('- tea', 2, 5, 'number').body).toBe('1. tea');
});

it('[TOOL-2] toggles the rendered spans, whether the cursor or a selection chooses the line', () => {
  for (const [line, start, end, marked] of [
    ['**a** and **b**', 0, 15, '**a and b**'],
    ['**a** and **b**', 7, 7, '**a and b**'],
    ['**a** b', 0, 7, '**a b**'],
    ['- **a** b', 0, 9, '- **a b**'],
    ['**a**\nb', 0, 7, '**a**\n**b**'],
    ['abc', 1, 1, '**abc**'],
  ] as const) {
    const first = formatSelection(line, start, end, 'bold');
    expect(first.body).toBe(marked);
    expect(formatSelection(first.body, first.start, first.end, 'bold').body).toBe(
      marked.replaceAll('**', ''),
    );
  }
  expect(formatSelection('say **bold** now', 8, 8, 'bold')).toEqual({
    body: 'say bold now',
    start: 4,
    end: 8,
  });
});

it('[TOOL-2] a partial selection keeps surrounding bold intact and never creates empty or unbalanced pairs', () => {
  expect(formatSelection('**abcd**', 3, 5, 'bold').body).toBe('**a**bc**d**');
  expect(formatSelection('**one** two', 3, 11, 'bold').body).toBe('**one two**');
  for (const input of [
    '',
    '- ',
    'a*b',
    'a**b',
    'open **',
    '**end',
    'mix **a** and b',
    'line\n\nnext',
  ]) {
    for (let i = 0; i <= input.length; i++) {
      const changed = formatSelection(input, i, i, 'bold').body;
      expect(changed).not.toContain('****');
      expect(changed.split('**').length % 2).toBe(input.split('**').length % 2);
    }
  }
});
