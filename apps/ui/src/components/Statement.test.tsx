// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { Statement } from './Statement.tsx';

afterEach(cleanup);

it('[NFR-8] the keyboard reaches a statement to scroll it: the box itself, or a figure in it', () => {
  const line = { label: 'Sales', values: [100] };
  const { rerender } = render(<Statement label="Profit" columns={['Amount']} lines={[line]} />);
  const box = screen.getByRole('region', { name: 'Profit' });
  expect(box.contains(screen.getByRole('table', { name: 'Profit' }))).toBe(true);
  box.focus();
  expect(document.activeElement).toBe(box);

  // A figure that opens its rows is a stop already, so the box is not a second one.
  const open = () => undefined;
  rerender(<Statement label="Profit" columns={['Amount']} lines={[{ ...line, onOpen: open }]} />);
  expect(screen.getByRole('button', { name: /Sales: show the rows/ })).toBeTruthy();
  expect(screen.queryByRole('region')).toBeNull();
  // A dash cannot be opened.
  rerender(
    <Statement
      label="Profit"
      columns={['Amount']}
      lines={[{ ...line, values: [null], onOpen: open }]}
    />,
  );
  expect(screen.getByRole('region', { name: 'Profit' })).toBeTruthy();
});
