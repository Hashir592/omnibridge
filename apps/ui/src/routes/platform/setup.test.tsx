// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  act,
  cleanup,
  fireEvent,
  render as rtlRender,
  screen,
  waitFor,
} from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConsoleWorkspace } from '../../auth/api.ts';
import { isSetup, limitOf, looksLikeEmail, type SetupStep } from './rules.ts';
import { SetupSection } from './setup.tsx';

const api = vi.hoisted(() => ({
  workspaces: vi.fn(),
  createWorkspace: vi.fn(),
  createCompany: vi.fn(),
  inviteFirstAdmin: vi.fn(),
  revokeInvites: vi.fn(),
}));
vi.mock('../../kit/Toast.tsx', () => ({ useToast: () => vi.fn() }));
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => vi.fn() }));
vi.mock('../../auth/api.ts', async (real) => {
  const actual = await real<typeof import('../../auth/api.ts')>();
  return { ...actual, platformApi: { ...actual.platformApi, ...api } };
});

const WS = '7b0c2f0e-1d4a-4c1b-9a51-000000000001';
const workspace = (over: Partial<ConsoleWorkspace> = {}): ConsoleWorkspace => ({
  id: WS,
  name: 'Example workspace',
  status: 'active',
  status_changed_at: null,
  created_at: '2026-12-01T09:00:00.000Z',
  modules: { website_connector: false, advertising: false },
  counts: { users: 0, channel_accounts: 0, companies: 0, open_invites: 0, orders_per_day: null },
  ...over,
});
const counts = (over: Partial<ConsoleWorkspace['counts']>): ConsoleWorkspace['counts'] => ({
  ...workspace().counts,
  ...over,
});
const answer = (status: number, body?: unknown) => ({
  ok: status < 400,
  status,
  body,
  retryAfter: undefined,
});

const left = vi.fn();
/** Holds the address, as the console page does. */
function Page({ start, first }: { start: string; first: SetupStep }) {
  const [at, setAt] = useState({ target: start, step: first });
  return (
    <SetupSection
      target={at.target}
      step={at.step}
      onStep={(target, step) => {
        setAt({ target, step });
      }}
      onLeave={left}
    />
  );
}
const render = (start: string, first: SetupStep) =>
  rtlRender(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <Page start={start} first={first} />
    </QueryClientProvider>,
  );

const type = (label: RegExp, value: string) => {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
};
const press = async (name: string) => {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name }));
    await Promise.resolve();
  });
};
const fillCompany = (tradingName = 'Example One') => {
  type(/^Legal name/, `${tradingName} Ltd`);
  type(/^Trading name/, tradingName);
  type(/^Address line 1/, '1 Example Street');
  type(/^Town or city/, 'Leeds');
  type(/^Postcode/, 'LS1 1AA');
};

beforeEach(() => {
  api.workspaces.mockResolvedValue([workspace()]);
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe('setting up a client in the console', () => {
  it('[TEN-7] [TEN-2] [PLAT-1] goes from the workspace to its company to its first admin', async () => {
    api.createWorkspace.mockResolvedValue(answer(201, { id: WS }));
    api.createCompany.mockResolvedValue(answer(201, { id: 'c1' }));
    api.inviteFirstAdmin.mockResolvedValue(answer(201, { id: 'i1' }));
    render('new', 'workspace');

    type(/^Workspace name/, ' Example workspace ');
    type(/^Maximum users/, '5');
    await press('Create workspace');
    expect(api.createWorkspace).toHaveBeenCalledWith({
      name: 'Example workspace',
      max_users: 5,
      max_channel_accounts: null,
    });

    // The first company has both roles, and the server is left to say so.
    expect(screen.getByLabelText<HTMLInputElement>(/^Purchasing company/).checked).toBe(true);
    fillCompany();
    await press('Add company');
    const [id, body] = api.createCompany.mock.calls[0] as [string, Record<string, unknown>];
    expect(id).toBe(WS);
    expect(body).toMatchObject({ trading_name: 'Example One', vat_period: 'stagger_1' });
    expect(body).not.toHaveProperty('is_purchasing_company');
    expect(screen.getByRole('list', { name: 'Companies added now' }).textContent).toContain(
      'Example One',
    );

    await press('Invite the first admin');
    type(/^Email/, 'first.admin@example.test');
    await press('Send invite');
    expect(api.inviteFirstAdmin).toHaveBeenCalledWith(WS, 'first.admin@example.test');
    expect(screen.getByRole('status').textContent).toContain('first.admin@example.test');
    await press('Back to workspaces');
    expect(left).toHaveBeenCalled();
  });

  it('[TEN-2] a second company starts with another badge colour and no role', async () => {
    api.createCompany.mockResolvedValue(answer(201, { id: 'c1' }));
    render(WS, 'companies');
    await screen.findByRole('heading', { name: 'Set up Example workspace' });
    const colour = () => screen.getAllByRole<HTMLInputElement>('radio').find((r) => r.checked);
    const before = colour()?.parentElement?.title;
    fillCompany();
    await press('Add company');
    await press('Add another company');
    expect(screen.getByLabelText<HTMLInputElement>(/^Legal name/).value).toBe('');
    expect(colour()?.parentElement?.title).not.toBe(before);
    expect(screen.getByLabelText<HTMLInputElement>(/^Purchasing company/).checked).toBe(false);
  });

  it('[TEN-2] [PLAT-3] says how many companies the workspace has, a number and no names', async () => {
    api.workspaces.mockResolvedValue([workspace({ counts: counts({ companies: 2 }) })]);
    render(WS, 'companies');
    expect(await screen.findByText(/already has 2 companies/)).toBeTruthy();
    expect(screen.getByRole('button', { name: /^Companies/ }).textContent).toContain('2 companies');
    // Not the first company, so neither role is offered as the default.
    expect(screen.getByLabelText<HTMLInputElement>(/^Purchasing company/).checked).toBe(false);
  });

  it('[TEN-2] a workspace known to be empty starts its first company with both roles', async () => {
    render(WS, 'companies');
    await screen.findByRole('heading', { name: 'Set up Example workspace' });
    expect(screen.queryByText(/already has/)).toBeNull();
    expect(screen.getByLabelText<HTMLInputElement>(/^Purchasing company/).checked).toBe(true);
  });

  it('[TEN-7] an open invite is shown, and can be taken back after a question', async () => {
    api.workspaces.mockResolvedValue([workspace({ counts: counts({ open_invites: 2 }) })]);
    api.revokeInvites.mockResolvedValue(answer(200, { ended: 2 }));
    render(WS, 'admin');
    expect(await screen.findByText(/2 invites are open/)).toBeTruthy();
    await press('Take back open invites');
    expect(api.revokeInvites).not.toHaveBeenCalled();
    api.workspaces.mockResolvedValue([workspace()]);
    await press('Take back 2 invites');
    expect(api.revokeInvites).toHaveBeenCalledWith(WS);
    await waitFor(() => {
      expect(screen.queryByText(/invites are open/)).toBeNull();
    });
    // The form is there for the right address.
    expect(screen.getByLabelText(/^Email/)).toBeTruthy();
  });

  it('[TEN-7] an invite taken back when its reader had already joined says so', async () => {
    api.workspaces.mockResolvedValue([workspace({ counts: counts({ open_invites: 1 }) })]);
    api.revokeInvites.mockResolvedValue(answer(409, { code: 'conflict' }));
    render(WS, 'admin');
    await screen.findByText(/1 invite is open/);
    await press('Take back open invites');
    await press('Take back 1 invite');
    expect(await screen.findByText('This workspace has its admin')).toBeTruthy();
  });

  it('[TEN-2] [NFR-8] a wrong field is named, focused, and nothing is sent', async () => {
    render(WS, 'companies');
    await screen.findByRole('heading', { name: 'Set up Example workspace' });
    fillCompany();
    type(/^VAT number/, 'GB12');
    await press('Add company');
    expect(screen.getByText('It has GB and then 9 or 12 digits.')).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByLabelText(/^VAT number/));
    expect(api.createCompany).not.toHaveBeenCalled();
  });

  it('[TEN-2] a company is sent once however often the button is pressed', async () => {
    let finish: (v: unknown) => void = () => undefined;
    api.createCompany.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    render(WS, 'companies');
    await screen.findByRole('heading', { name: 'Set up Example workspace' });
    fillCompany();
    const form = screen.getByRole('button', { name: 'Add company' }).closest('form');
    if (!form) throw new Error('no form');
    // Two submits in one turn, before React can disable the button.
    act(() => {
      fireEvent.submit(form);
      fireEvent.submit(form);
    });
    expect(api.createCompany).toHaveBeenCalledTimes(1);
    await act(async () => {
      finish(answer(201, { id: 'c1' }));
      await Promise.resolve();
    });
  });

  it('[TEN-2] no answer is not called a failure: the company may exist', async () => {
    api.createCompany.mockRejectedValue(new TypeError('network'));
    render(WS, 'companies');
    await screen.findByRole('heading', { name: 'Set up Example workspace' });
    fillCompany();
    await press('Add company');
    expect(screen.getByRole('alert').textContent).toContain('may have been saved');
    // Nobody can look in Settings yet, so the way on is the invite.
    expect(screen.getByRole('alert').textContent).toContain('Invite the first admin next');
    // What was typed is still there.
    expect(screen.getByLabelText<HTMLInputElement>(/^Trading name/).value).toBe('Example One');
  });

  it('[TEN-2] with no answer the companies are counted again, so a saved one shows', async () => {
    api.createCompany.mockImplementation(() => {
      api.workspaces.mockResolvedValue([workspace({ counts: counts({ companies: 1 }) })]);
      return Promise.reject(new TypeError('network'));
    });
    render(WS, 'companies');
    await screen.findByRole('heading', { name: 'Set up Example workspace' });
    fillCompany();
    await press('Add company');
    expect(await screen.findByText(/already has 1 company/)).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('may have been saved');
  });

  it('[TEN-7] with no answer the open invites are counted again, sent and taken back', async () => {
    api.inviteFirstAdmin.mockImplementation(() => {
      api.workspaces.mockResolvedValue([workspace({ counts: counts({ open_invites: 1 }) })]);
      return Promise.reject(new TypeError('network'));
    });
    api.revokeInvites.mockImplementation(() => {
      api.workspaces.mockResolvedValue([workspace()]);
      return Promise.reject(new TypeError('network'));
    });
    render(WS, 'admin');
    await screen.findByLabelText(/^Email/);
    type(/^Email/, 'new.admin@example.test');
    await press('Send invite');
    expect(await screen.findByText(/1 invite is open/)).toBeTruthy();
    await press('Take back open invites');
    await press('Take back 1 invite');
    await waitFor(() => {
      expect(screen.queryByText(/invite is open/)).toBeNull();
    });
  });

  it('[TEN-7] with no answer the workspace list is read again, so it shows what was created', async () => {
    api.createWorkspace.mockRejectedValue(new TypeError('network'));
    render('new', 'workspace');
    await waitFor(() => {
      expect(api.workspaces).toHaveBeenCalledTimes(1);
    });
    type(/^Workspace name/, 'Example workspace');
    await press('Create workspace');
    expect(screen.getByRole('alert').textContent).toContain('check the Workspaces list');
    await waitFor(() => {
      expect(api.workspaces).toHaveBeenCalledTimes(2);
    });
  });

  it('[TEN-7] nothing leads away while a step saves, and a late answer pulls nobody back', async () => {
    let finish: (v: unknown) => void = () => undefined;
    api.inviteFirstAdmin.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    render(WS, 'admin');
    await screen.findByRole('heading', { name: 'Set up Example workspace' });
    type(/^Email/, 'first.admin@example.test');
    await press('Send invite');
    const off = (name: RegExp) => screen.getByRole<HTMLButtonElement>('button', { name }).disabled;
    expect(off(/^Workspaces$/)).toBe(true);
    expect(off(/^2?Companies/)).toBe(true);
    await act(async () => {
      finish(answer(500));
      await Promise.resolve();
    });
    expect(screen.getByRole('alert').textContent).toContain('could not be sent');
    expect(off(/^Workspaces$/)).toBe(false);
    cleanup();

    const go = vi.fn();
    api.createWorkspace.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const page = rtlRender(
      <QueryClientProvider client={new QueryClient()}>
        <SetupSection target="new" step="workspace" onStep={go} onLeave={left} />
      </QueryClientProvider>,
    );
    type(/^Workspace name/, 'Example workspace');
    await press('Create workspace');
    page.unmount();
    await act(async () => {
      finish(answer(201, { id: WS }));
      await Promise.resolve();
    });
    expect(go).not.toHaveBeenCalled();
  });

  it('[NFR-8] a refusal that names no field on the form is still said', async () => {
    api.createCompany.mockResolvedValue(
      answer(400, {
        code: 'validation_failed',
        errors: [{ location: 'body', path: 'badge_colour', message: 'Invalid' }],
      }),
    );
    render(WS, 'companies');
    await screen.findByRole('heading', { name: 'Set up Example workspace' });
    fillCompany();
    await press('Add company');
    expect(screen.getByRole('alert').textContent).toContain('could not be saved');
  });

  it('[TEN-2] the country can be cleared to look for another one', async () => {
    render(WS, 'companies');
    await screen.findByRole('heading', { name: 'Set up Example workspace' });
    const country = () => screen.getByRole<HTMLInputElement>('combobox', { name: /^Country/ });
    expect(country().value).toBe('United Kingdom');
    fireEvent.change(country(), { target: { value: '' } });
    expect(country().value).toBe('');
    fillCompany();
    await press('Add company');
    expect(screen.getByText('Choose the country.')).toBeTruthy();
    expect(api.createCompany).not.toHaveBeenCalled();
  });

  it('[TEN-7] [PLAT-3] a workspace that has an admin takes no invite from the console', async () => {
    api.workspaces.mockResolvedValue([
      workspace({
        counts: {
          users: 2,
          channel_accounts: 0,
          companies: 0,
          open_invites: 0,
          orders_per_day: null,
        },
      }),
    ]);
    render(WS, 'admin');
    expect(await screen.findByText('This workspace has its admin')).toBeTruthy();
    expect(screen.queryByLabelText(/^Email/)).toBeNull();
  });

  it('[TEN-2] [TEN-7] a workspace with an admin gets its company and no invite step', async () => {
    api.workspaces.mockResolvedValue([
      workspace({
        counts: {
          users: 2,
          channel_accounts: 0,
          companies: 0,
          open_invites: 0,
          orders_per_day: null,
        },
      }),
    ]);
    api.createCompany.mockResolvedValue(answer(201, { id: 'c1' }));
    render(WS, 'companies');
    await screen.findByRole('heading', { name: 'Add a company to Example workspace' });
    fillCompany();
    await press('Add company');
    expect(screen.queryByRole('button', { name: 'Invite the first admin' })).toBeNull();
    await press('Back to workspaces');
    expect(left).toHaveBeenCalled();
  });

  it('[TEN-7] an admin who joined meanwhile, and an archived workspace, are told apart', async () => {
    render(WS, 'admin');
    await screen.findByRole('heading', { name: 'Set up Example workspace' });
    type(/^Email/, 'first.admin@example.test');
    api.inviteFirstAdmin.mockResolvedValue(
      answer(409, { code: 'conflict', detail: 'The workspace is archived' }),
    );
    await press('Send invite');
    expect(screen.getByRole('alert').textContent).toContain('archived');
    api.inviteFirstAdmin.mockResolvedValue(answer(409, { code: 'conflict' }));
    await press('Send invite');
    expect(screen.getByText('This workspace has its admin')).toBeTruthy();
  });

  it('[PLAT-1] a refused session is told what it needs', async () => {
    api.createWorkspace.mockResolvedValue(answer(403, { code: 'forbidden' }));
    render('new', 'workspace');
    type(/^Workspace name/, 'Example workspace');
    await press('Create workspace');
    expect(screen.getByRole('alert').textContent).toContain('platform operator');
  });

  it('[PLAT-2] an archived workspace, a wrong link and a failed read each say what to do', async () => {
    api.workspaces.mockResolvedValue([workspace({ status: 'archived' })]);
    render(WS, 'companies');
    expect(await screen.findByText('This workspace is archived')).toBeTruthy();
    cleanup();
    api.workspaces.mockResolvedValue([]);
    render(WS, 'companies');
    expect(await screen.findByText('This workspace is not here')).toBeTruthy();
    cleanup();
    api.workspaces.mockRejectedValue(new Error('down'));
    render(WS, 'companies');
    await waitFor(() => {
      expect(screen.getByText('This could not be loaded')).toBeTruthy();
    });
  });
});

describe('set-up rules', () => {
  it('[TEN-10] a limit is empty or a whole number from 1', () => {
    expect(limitOf(' ')).toEqual({ ok: true, value: null });
    expect(limitOf('12')).toEqual({ ok: true, value: 12 });
    for (const t of ['0', '-1', '1.5', '1e3', 'ten']) expect(limitOf(t), t).toEqual({ ok: false });
  });

  it('[TEN-7] an email address needs a name, one @ and a domain', () => {
    expect(looksLikeEmail('first.admin@example.test')).toBe(true);
    for (const t of ['', 'first.admin', 'a@b', 'a b@example.test', 'a@@example.test'])
      expect(looksLikeEmail(t), t).toBe(false);
  });

  it('[PLAT-1] the address opens the set-up of a workspace id or a new one only', () => {
    expect(isSetup('new')).toBe(true);
    expect(isSetup(WS)).toBe(true);
    expect(isSetup('../orders')).toBe(false);
  });
});
