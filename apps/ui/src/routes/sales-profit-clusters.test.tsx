// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { getResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setPersona } from '../app/persona.ts';
import { profitHandlers, resetProfitClusters } from '../mocks/profitApi.ts';
import type { ProfitCluster } from './sales-profit-api.ts';
import { ProfitClusters } from './sales-profit-clusters.tsx';
import { clusterProblems } from './sales-profit-rules.ts';

const app = vi.hoisted(() => ({ admin: true }));
const toast = vi.hoisted(() => vi.fn());
vi.mock('../kit/Toast.tsx', () => ({ useToast: () => toast }));
vi.mock('../app/session.tsx', async () => {
  const { channelAccounts } = await import('../mocks/data.ts');
  return {
    useAppState: () => ({
      session: { user: { isAdmin: app.admin }, channelAccounts },
      persona: 'admin',
      company: (id: string) => ({ id, tradingName: `Company ${id}`, badgeColour: '#2F7F7A' }),
    }),
  };
});

/** Every write the screen sent. */
let sent: Array<{ method: string; path: string; body: unknown }> = [];
const call = async (method: string, path = '', body?: object) => {
  const res = await getResponse(
    profitHandlers,
    new Request(`http://localhost/api/profit-clusters${path}`, {
      method,
      ...(body ? { body: JSON.stringify(body) } : {}),
    }),
  );
  return (res?.status === 204 ? null : await res?.json()) as unknown;
};
const clusters = async () => ((await call('GET')) as { items: ProfitCluster[] }).items;
const first = async () => (await clusters())[0] as ProfitCluster;
const ids = (c: ProfitCluster) => c.channel_accounts.map((a) => a.id);
const names = () =>
  within(screen.getByRole('region', { name: 'Clusters' }))
    .getAllByRole('listitem')
    .map((li) => li.firstElementChild?.textContent);

const show = async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ProfitClusters />
    </QueryClientProvider>,
  );
  await screen.findByRole('region', { name: 'Clusters' });
};
const click = (name: string) => {
  fireEvent.click(screen.getByRole('button', { name }));
};
const nameField = () => screen.getByLabelText<HTMLInputElement>(/^Name/);
const typeName = (value: string) => {
  fireEvent.change(nameField(), { target: { value } });
};

beforeEach(() => {
  resetProfitClusters();
  setPersona('admin');
  app.admin = true;
  sent = [];
  toast.mockReset();
  document.cookie = '__Host-ob_csrf=synthetic; Path=/; Secure';
  vi.stubGlobal('fetch', async (request: Request) => {
    const { pathname } = new URL(request.url);
    if (request.method !== 'GET')
      sent.push({
        method: request.method,
        path: pathname.replace('/api/profit-clusters', ''),
        body: request.method === 'DELETE' ? null : await request.clone().json(),
      });
    return (
      (await getResponse(profitHandlers, request)) ??
      (pathname.endsWith('/auth/csrf') ? new Response(null, { status: 204 }) : Response.error())
    );
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('clusters of channel accounts', () => {
  it('[PRF-3] a cluster needs a name and 1 to 100 accounts', () => {
    expect(clusterProblems({ name: ' ', accountIds: [] })).toEqual({
      name: expect.any(String) as string,
      accountIds: expect.any(String) as string,
    });
    expect(clusterProblems({ name: 'A', accountIds: ['x'] })).toEqual({});
    const many = Array.from({ length: 101 }, (_, i) => String(i));
    expect(clusterProblems({ name: 'A', accountIds: many }).accountIds).toMatch(/at most 100/);
  });

  it('[PRF-3] an admin makes one from accounts that are in no other cluster', async () => {
    await show();
    click('New cluster');
    click('Save cluster');
    expect(await screen.findByText('Give the cluster a name')).toBeTruthy();
    expect(screen.getByText('Choose at least one channel account')).toBeTruthy();
    expect(sent).toEqual([]);
    typeName('  Website only ');
    const boxes = screen.getAllByRole<HTMLInputElement>('checkbox');
    // One that is taken says where it is and cannot be chosen.
    const taken = boxes.filter((b) => b.disabled);
    expect(taken.length).toBeGreaterThan(0);
    expect(taken[0]?.closest('label')?.textContent).toMatch(/In .+/);
    const free = boxes.find((b) => !b.disabled) as HTMLInputElement;
    fireEvent.click(free);
    click('Save cluster');
    await waitFor(() => {
      expect(names()).toContain('Website only');
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.body).toMatchObject({ name: 'Website only' });
    expect((sent[0]?.body as { channel_account_ids: string[] }).channel_account_ids).toHaveLength(
      1,
    );
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('[PRF-3] a taken name shows the server’s reason and keeps what was typed', async () => {
    const all = await clusters();
    await show();
    click(`Change ${all[0]?.name ?? ''}`);
    typeName(all[1]?.name ?? '');
    click('Save change');
    expect(await screen.findByText('A cluster with that name already exists.')).toBeTruthy();
    expect(nameField().value).toBe(all[1]?.name);
    expect(toast).not.toHaveBeenCalled();
  });

  it('[PRF-3] somebody else’s change keeps what was typed, and saving again goes over it', async () => {
    const c = await first();
    await show();
    click(`Change ${c.name}`);
    typeName('Mine');
    await call('PUT', `/${c.id}`, {
      name: 'Theirs',
      channel_account_ids: ids(c),
      expected_version: c.version,
    });
    click('Save change');
    expect(await screen.findByText(/What you typed is still here/)).toBeTruthy();
    expect(nameField().value).toBe('Mine');
    // The list behind the form is read again.
    await waitFor(() => {
      expect(screen.getByText('Theirs')).toBeTruthy();
    });
    click('Save change');
    await waitFor(() => {
      expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Mine saved' }));
    });
    expect(sent.map((s) => (s.body as { expected_version: number }).expected_version)).toEqual([
      c.version,
      c.version + 1,
    ]);
  });

  it('[PRF-3] a cluster deleted meanwhile, and no answer at all, say what to do', async () => {
    const c = await first();
    await show();
    click(`Change ${c.name}`);
    typeName('Mine');
    await call('DELETE', `/${c.id}`);
    click('Save change');
    expect(await screen.findByText(/is gone\. Close this/)).toBeTruthy();
    vi.stubGlobal('fetch', () => Promise.reject(new TypeError('offline')));
    click('Save change');
    expect(
      await screen.findByText(/The server did not answer.*may have gone through/),
    ).toBeTruthy();
    expect(nameField().value).toBe('Mine');
    click('Cancel');
    expect(await screen.findByText('The clusters could not load')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  });

  it('[PRF-3] reads the list after a lost write, even if the server applied the change', async () => {
    const c = await first();
    await show();
    const original = globalThis.fetch;
    const reads = vi.fn();
    vi.stubGlobal('fetch', async (request: Request) => {
      const answer = await original(request);
      if (request.method === 'GET') reads();
      else if (request.method === 'PUT' || request.method === 'DELETE')
        throw new TypeError('lost reply');
      return answer;
    });
    click(`Change ${c.name}`);
    typeName('Updated');
    click('Save change');
    expect(await screen.findByText(/may have gone through/)).toBeTruthy();
    expect(await screen.findByText('Updated')).toBeTruthy();
    expect(nameField().value).toBe('Updated');
    expect(toast).not.toHaveBeenCalled();
    expect(reads).toHaveBeenCalledTimes(1);
    click('Cancel');
    click('Delete Updated');
    click('Delete cluster');
    await waitFor(() => {
      expect(reads).toHaveBeenCalledTimes(2);
    });
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({
        tone: 'error',
        description: expect.stringContaining('may have gone through') as string,
      }),
    );
  });

  it('[PRF-3] deleting asks first and says that the figures stay', async () => {
    const c = await first();
    await show();
    click(`Delete ${c.name}`);
    expect(screen.getByRole('alertdialog').textContent).toMatch(/figures stay/);
    expect(sent).toEqual([]);
    click('Delete cluster');
    await waitFor(() => {
      expect(names()).not.toContain(c.name);
    });
    expect(sent).toEqual([{ method: 'DELETE', path: `/${c.id}`, body: null }]);
    // Its accounts are free again.
    expect(screen.getByText(/^In no cluster:/).textContent).toContain(
      c.channel_accounts[0]?.name ?? '?',
    );
  });

  it('[PRF-3] a user who is not an admin sees the clusters and no buttons', async () => {
    app.admin = false;
    await show();
    expect(names()).toEqual((await clusters()).map((c) => c.name));
    expect(screen.queryAllByRole('button')).toEqual([]);
  });

  it('[PRF-4][EBAY-11] clusters and accounts come by name, with no share, rank or figure', async () => {
    await show();
    const all = await clusters();
    expect(names()).toEqual(all.map((c) => c.name).sort((a, b) => a.localeCompare(b)));
    const text = screen.getByRole('region', { name: 'Clusters' }).textContent;
    expect(text).not.toMatch(/share|rank|%|£|best|top/i);
  });
});
