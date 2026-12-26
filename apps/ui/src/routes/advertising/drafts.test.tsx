// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { getResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setPersona } from '../../app/persona.ts';
import { handlers } from '../../mocks/handlers.ts';
import type { AdsCampaignDraft, AdsProfile } from './api.ts';
import { UnfinishedCampaigns } from './drafts.tsx';
import { CampaignWizard } from './wizard.tsx';

const toast = vi.hoisted(() => vi.fn());
const set = vi.hoisted(() => vi.fn());
vi.mock('../../kit/Toast.tsx', () => ({ useToast: () => toast }));
vi.mock('../../app/session.tsx', () => ({
  useAppState: () => ({ session: {}, persona: 'admin', companyId: 'all' }),
}));
vi.mock('./parts.tsx', () => ({
  useAdsSearch: () => ({ search: {}, set }),
  canEdit: (ps: AdsProfile[], id: string) => ps.some((p) => p.id === id && p.can_edit),
}));

const profile = (can_edit: boolean) => ({ id: 'p1', name: 'One', can_edit }) as AdsProfile;
const stopped: AdsCampaignDraft = {
  id: '0c0a1e9d-0000-4000-8000-000000000001',
  profile_id: 'p1',
  name: 'Lamps (OB-0c0a1e9d)',
  targeting: 'auto',
  state: 'stopped',
  step: 'products',
  problem: 'refused_by_amazon',
  switched_on: false,
  campaign_id: null,
  created_at: '2026-12-26T09:00:00.000Z',
};
/** What the server holds, so a new screen finds it again. */
let held: AdsCampaignDraft[] = [];
let answer: (method: string, path: string) => Response | undefined = () => undefined;
const page = (items: AdsCampaignDraft[]) =>
  Response.json({ items, page: 1, limit: 50, total: items.length, totalCapped: false });
const refuse = (status: number, code: string) =>
  Response.json({ type: 'about:blank', title: 'Error', status, code }, { status });

beforeEach(() => {
  setPersona('admin');
  held = [stopped];
  answer = () => undefined;
  toast.mockReset();
  set.mockReset();
  vi.stubGlobal('fetch', async (input: Request | string | URL, init?: RequestInit) => {
    const req = new Request(input instanceof Request ? input : new URL(input, location.href), init);
    const { pathname } = new URL(req.url);
    const own = answer(req.method, pathname);
    if (own) return own;
    if (pathname.endsWith('/campaign-drafts')) return page(held.filter((d) => d.state !== 'done'));
    if (pathname.endsWith('/resume')) {
      held = held.map((d) => ({ ...d, state: 'making', problem: null }));
      return Response.json(held[0], { status: 202 });
    }
    if (pathname.includes('/campaign-drafts/')) return Response.json(held[0]);
    return (await getResponse(handlers, req)) ?? new Response(null, { status: 599 });
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** Each call is a page just loaded: nothing of the one before is kept. */
const open = (canEdit = true) =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <UnfinishedCampaigns profiles={[profile(canEdit)]} />
    </QueryClientProvider>,
  );
const list = () => screen.findByRole('list', { name: 'New campaigns that are not done' });

describe('new campaigns that are not finished', () => {
  it('[AD-2] a stopped one says its name, the step and why, also after a reload', async () => {
    for (let load = 0; load < 2; load++) {
      const { unmount } = open();
      const row = await list();
      expect(row.textContent).toContain('Lamps (OB-0c0a1e9d)');
      expect(row.textContent).toContain('Stopped at: the products.');
      expect(row.textContent).toContain('Amazon refused this part.');
      expect(within(row).getByRole('button', { name: /^Resume/ })).toBeTruthy();
      unmount();
    }
  });

  it('[AD-2] Resume goes on, and a finished one leaves the list and says so', async () => {
    open();
    fireEvent.click(await screen.findByRole('button', { name: /^Resume/ }));
    await waitFor(async () => {
      expect((await list()).textContent).toContain('Being made at Amazon, now at: the products.');
    });
    expect(screen.queryByRole('button', { name: /^Resume/ })).toBeNull();
    // The keyboard stays in the row when Resume goes away.
    expect(document.activeElement?.textContent).toBe('See how far it is');
    held = held.map((d) => ({ ...d, state: 'done', step: 'switch_on' }));
    await waitFor(
      () => {
        expect(screen.queryByRole('list')).toBeNull();
      },
      { timeout: 5_000 },
    );
    await waitFor(() => {
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({ title: '“Lamps (OB-0c0a1e9d)” is at Amazon' }),
      );
    });
  });

  it('[AD-2] nothing shows when there are none, or on a server without the list', async () => {
    let asked = 0;
    for (const none of [() => page([]), () => refuse(404, 'not_found')]) {
      asked = 0;
      answer = () => {
        asked += 1;
        return none();
      };
      const { container, unmount } = open();
      await waitFor(() => {
        expect(asked).toBe(1);
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(container.textContent).toBe('');
      unmount();
    }
    // Any other failure is said: a stopped campaign must not go missing quietly.
    answer = () => refuse(503, 'unavailable');
    open();
    expect(await screen.findByText(/This list could not load/)).toBeTruthy();
  });

  it('[AD-2] a read-only profile offers no Resume, and a refusal says why', async () => {
    const { unmount } = open(false);
    await list();
    expect(screen.queryByRole('button', { name: /^Resume/ })).toBeNull();
    unmount();
    answer = (_, path) => (path.endsWith('/resume') ? refuse(409, 'edit_refused') : undefined);
    open();
    fireEvent.click(await screen.findByRole('button', { name: /^Resume/ }));
    expect(await screen.findByText(/can only be read now/)).toBeTruthy();
  });

  it('[AD-2] the open window shows how it stands when somebody else resumed it first', async () => {
    answer = (_, path) => {
      if (!path.endsWith('/resume')) return undefined;
      held = held.map((d) => ({ ...d, state: 'making', problem: null }));
      return refuse(409, 'conflict');
    };
    render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <CampaignWizard
          profiles={[profile(true)]}
          draftId={stopped.id}
          onDraft={vi.fn()}
          onClose={vi.fn()}
        />
      </QueryClientProvider>,
    );
    fireEvent.click(await screen.findByRole('button', { name: /Resume|Go on/ }));
    expect(await screen.findByText('Somebody resumed it already.')).toBeTruthy();
    await waitFor(() => {
      expect(screen.queryByText(/Amazon refused this part/)).toBeNull();
    });
  });
});
