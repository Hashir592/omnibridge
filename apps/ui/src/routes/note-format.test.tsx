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
