// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, fireEvent } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { auditSearch, type Entry } from './audit-rules.ts';
import { ACTIONS, actionLabel } from './audit-labels.ts';
import { AuditDetail, AuditSection } from './audit.tsx';

vi.mock('@tanstack/react-router', async (real) => ({
  ...(await real<typeof import('@tanstack/react-router')>()),
  useNavigate: () => vi.fn(),
}));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(Element.prototype, 'scrollTo');
});
const id = '28d603d1-e313-44c1-beae-0f66bfd64b78';
const entry: Entry = {
  at: '2026-11-01T12:30:00.000Z',
  id,
  result: 'done',
  user_id: id,
  workspace: { id, name: null },
  details: { enabled: false, module: 'website_connector' },
  action: 'workspace.module_changed',
};

it('[PLAT-2] [PLAT-3] retains only valid audit filters and paging on a shared link', () => {
  const link = {
    user_id: id,
    workspace_id: id,
    page: 3,
    size: 20,
    from: '2026-11-01',
    to: '2026-11-30',
    action: 'platform.future_event',
    result: 'done',
  };
  expect(auditSearch({ ...link, setup: 'new' })).toEqual(link);
  expect(
    auditSearch({
      user_id: 'not an ID',
      workspace_id: 'demo',
      from: '2026-02-30',
      to: 'tomorrow',
      size: 30,
      page: 501,
      result: 'bad',
      action: 'invalid action',
    }),
  ).toEqual({});
});

it('[PLAT-2] labels platform actions and handles a new action without printing code names', () => {
  for (const code of Object.keys(ACTIONS)) expect(actionLabel(code)).not.toMatch(/[_.]/);
  for (const code of ['workspace.created', 'company.created', 'workspace.first_admin_invited']) {
    expect(ACTIONS, code).toHaveProperty([code]);
  }
  expect(actionLabel('platform.future_action')).toBe('Recorded an action on the platform');
});

it('[PLAT-2] [PLAT-3] only shows a supplied change, even for false, and preserves IDs and counts', () => {
  render(
    <AuditDetail
      entry={{ ...entry, details: { ...entry.details, request_id: id, sessions_ended: 0 } }}
      change={vi.fn()}
    />,
  );
  expect(screen.getByText('Website connector')).toBeTruthy();
  expect(screen.getByText('No')).toBeTruthy();
  expect(screen.getByText('0')).toBeTruthy();
  expect(screen.getByText('Not recorded')).toBeTruthy();
  expect(screen.queryByText('Yes')).toBeNull();
  expect(screen.getAllByText(id).length).toBeGreaterThanOrEqual(2);
});

it('[PLAT-3] an unnamed refusal offers neither a workspace nor a person filter', () => {
  render(
    <AuditDetail
      entry={{
        ...entry,
        action: 'operator.refused',
        result: 'refused',
        user_id: null,
        workspace: null,
        details: { reason: 'not_operator', command: 'new-link' },
      }}
      change={vi.fn()}
    />,
  );
  expect(screen.getByText('Not an operator')).toBeTruthy();
  expect(screen.getByText('Refused')).toBeTruthy();
  expect(screen.queryByRole('button')).toBeNull();
});

it('[PLAT-2] loading, a failed read and a retry with no matches keep the filters', async () => {
  Object.defineProperty(Element.prototype, 'scrollTo', {
    configurable: true,
    value: () => undefined,
  });
  let fail = true;
  const urls: URL[] = [];
  vi.stubGlobal('fetch', (request: Request) => {
    const url = new URL(request.url);
    if (url.pathname === '/api/platform/workspaces')
      return Promise.resolve(Response.json({ items: [] }));
    urls.push(url);
    if (fail) {
      fail = false;
      return Promise.resolve(new Response(null, { status: 500 }));
    }
    return Promise.resolve(
      Response.json({ items: [], total: 0, limit: 20, page: 1, totalCapped: false }),
    );
  });
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <AuditSection search={{ to: '2026-11-01', size: 20, result: 'done' }} />
    </QueryClientProvider>,
  );
  expect(screen.getByRole('region', { name: 'Audit history' }).getAttribute('aria-busy')).toBe(
    'true',
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
  expect(await screen.findByText('No entries match these filters')).toBeTruthy();
  const expected = { to: '2026-11-01', limit: '20', page: '1', result: 'done' };
  expect(urls.map((url) => Object.fromEntries(url.searchParams))).toEqual([expected, expected]);
});
