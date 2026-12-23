// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  act,
  cleanup,
  fireEvent,
  render as rtlRender,
  screen,
  within,
} from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ConsoleError,
  type AmazonConversation,
  type AmazonMessage,
  type AmazonMessageAttachment,
  type AmazonThread,
} from '../../auth/api.ts';
import { NoAmazonMessages } from './amazon-messages.tsx';
import { AMAZON_REPLY_MAX, fileRefusal, notShown, replyTimer } from './amazon-rules.ts';
import { AmazonThreadView } from './amazon-thread.tsx';
import { RECHECK_MS } from './thread-parts.tsx';

const api = vi.hoisted(() => ({
  thread: vi.fn(),
  reply: vi.fn(),
  update: vi.fn(),
  download: vi.fn(),
  templates: vi.fn(),
  saveFile: vi.fn(),
}));
const state = vi.hoisted(() => ({ isAdmin: true }));
const toast = vi.hoisted(() => vi.fn());
vi.mock('../../kit/Toast.tsx', () => ({ useToast: () => toast }));
vi.mock('../../auth/api.ts', async (real) => {
  const actual = await real<typeof import('../../auth/api.ts')>();
  return {
    ...actual,
    saveFile: api.saveFile,
    amazonMessagesApi: { ...actual.amazonMessagesApi, ...api },
    ebayServiceApi: { ...actual.ebayServiceApi, templates: api.templates },
  };
});
vi.mock('../../app/session.tsx', () => ({
  useAppState: () => ({
    session: {
      user: { isAdmin: state.isAdmin },
      tabs: ['orders', 'customer-service'],
      channelAccounts: [{ id: 'acc-1', channel: 'amazon', name: 'Amazon One', companyId: 'c-1' }],
    },
    persona: 'admin',
    companyId: 'all',
    company: () => ({ id: 'c-1', tradingName: 'Example One', badgeColour: '#2F7F7A' }),
  }),
}));
vi.mock('@tanstack/react-router', async (real) => ({
  ...(await real<typeof import('@tanstack/react-router')>()),
  useNavigate: () => vi.fn(),
  Link: ({ children }: { children: ReactNode }) => <a href="/x">{children}</a>,
}));

let qc = new QueryClient();
const render = (ui: ReactNode) => {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return rtlRender(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
};
const answer = (status: number, body?: unknown) => ({
  ok: status < 400,
  status,
  body,
  retryAfter: undefined,
});
const flush = () =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(5);
  });
const click = async (el: HTMLElement) => {
  fireEvent.click(el);
  await flush();
};

const NOW = '2026-12-22T12:00:00.000Z';
const conversation = (over: Partial<AmazonConversation> = {}): AmazonConversation => ({
  id: 'conv-1',
  channel_account_id: 'acc-1',
  company_id: 'c-1',
  buyer_masked: 'k***4',
  order: null,
  last_message_at: '2026-12-22T09:00:00.000Z',
  last_message_from: 'buyer',
  unread: 0,
  done: false,
  reply_due_at: '2026-12-23T09:00:00.000Z',
  content: 'present',
  ...over,
});
const message = (over: Partial<AmazonMessage> = {}): AmazonMessage => ({
  id: 'm-1',
  from: 'buyer',
  sent_by: null,
  at: '2026-12-22T09:00:00.000Z',
  text: 'PIIMARK-When does it arrive?',
  attachments: [],
  attachments_left_out: 0,
  state: 'sent',
  ...over,
});
const file = (over: Partial<AmazonMessageAttachment> = {}): AmazonMessageAttachment => ({
  id: 'f-1',
  filename: 'PIIMARK-photo.jpg',
  content_type: 'image/jpeg',
  size_bytes: 2048,
  state: 'clean',
  ...over,
});
const thread = (over: Partial<AmazonThread> = {}): AmazonThread => ({
  conversation: conversation(),
  subject: 'PIIMARK-Delivery date',
  messages: [message()],
  older_deleted: false,
  delete_after: '2027-01-21T09:00:00.000Z',
  ...over,
});
const gone = () =>
  thread({
    conversation: conversation({ content: 'deleted', buyer_masked: null, reply_due_at: null }),
    subject: null,
    messages: [],
    delete_after: null,
  });
const view = () => render(<AmazonThreadView id="conv-1" onClose={() => undefined} />);
const open = async (t: AmazonThread) => {
  api.thread.mockResolvedValue(t);
  const ui = view();
  await flush();
  return ui;
};
const box = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: /^Reply/ });
const write = (text: string) => fireEvent.change(box(), { target: { value: text } });
const send = () => click(screen.getByRole('button', { name: 'Send reply' }));
const log = () => screen.getByRole('log', { name: 'Messages' });

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true, now: new Date(NOW) });
  state.isAdmin = true;
  api.templates.mockResolvedValue([]);
  api.update.mockImplementation((_id: string, b: { read?: boolean; done?: boolean }) =>
    Promise.resolve(
      answer(
        200,
        conversation({
          unread: b.read === false ? 1 : 0,
          done: b.done ?? false,
          ...(b.done ? { reply_due_at: null } : {}),
        }),
      ),
    ),
  );
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.resetAllMocks();
});

describe('the 24-hour reply timer', () => {
  const now = Date.parse(NOW);
  const at = (hours: number) => new Date(now + hours * 3_600_000).toISOString();

  it('[CS-6] shows the time left, and once past it how late the reply is', () => {
    expect(replyTimer(at(21), now)).toEqual({ text: '21 h left to reply', tone: 'neutral' });
    expect(replyTimer(at(3.2), now)).toEqual({ text: '3 h left to reply', tone: 'warning' });
    expect(replyTimer(at(0.5), now).text).toBe('30 min left to reply');
    expect(replyTimer(at(-5.1), now)).toEqual({ text: 'Reply 5 h late', tone: 'danger' });
    expect(replyTimer(at(-0.001), now)).toEqual({ text: 'Reply 1 min late', tone: 'danger' });
    expect(replyTimer(at(-73), now).text).toBe('Reply 3 days late');
  });

  it('[CS-6] counts down on screen without another read, and goes when it is done', async () => {
    await open(thread());
    expect(screen.getByText('21 h left to reply')).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(2 * 3_600_000));
    expect(screen.getByText(/^(18|19) h left to reply$/)).toBeTruthy();
    expect(api.thread).toHaveBeenCalledTimes(1);
    await click(screen.getByRole('button', { name: 'Mark done' }));
    expect(api.update).toHaveBeenLastCalledWith('conv-1', { done: true });
    expect(screen.queryByText(/left to reply/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Move to inbox' })).toBeTruthy();
  });
});

describe('an Amazon conversation', () => {
  it('[CS-6] opening one marks it read once, and Mark unread then stays', async () => {
    await open(thread({ conversation: conversation({ unread: 2 }) }));
    expect(api.update.mock.calls).toEqual([['conv-1', { read: true }]]);
    await click(screen.getByRole('button', { name: 'Mark unread' }));
    await flush();
    expect(api.update).toHaveBeenCalledTimes(2);
    expect(api.thread).toHaveBeenCalledTimes(1);
  });

  it('[CS-6] is not read again on focus or with time, and no buyer word stays in memory', async () => {
    const ui = await open(thread({ messages: [message({ attachments: [file()] })] }));
    act(() => {
      window.dispatchEvent(new Event('focus'));
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await act(() => vi.advanceTimersByTimeAsync(10 * RECHECK_MS));
    expect(api.thread).toHaveBeenCalledTimes(1);
    ui.unmount();
    await vi.advanceTimersByTimeAsync(5);
    const cached = qc.getQueryCache().getAll();
    expect(JSON.stringify(cached.map((q) => [q.queryKey, q.state.data]))).not.toContain('PIIMARK');
  });

  it('[CS-6] a reply shows from its answer, ends the timer and is read once more', async () => {
    await open(thread());
    const mine = message({ id: 'm-2', from: 'seller', sent_by: 'Sam', state: 'sending' });
    api.reply.mockResolvedValue(answer(202, mine));
    write('  Tomorrow. ');
    await send();
    expect(api.reply.mock.calls[0]?.[1]).toMatchObject({ text: 'Tomorrow.' });
    expect(screen.getByText('On its way to Amazon')).toBeTruthy();
    expect(screen.queryByText(/left to reply/)).toBeNull();
    expect(box().value).toBe('');
    expect(api.thread).toHaveBeenCalledTimes(1);
    api.thread.mockResolvedValue(thread({ messages: [message(), mine] }));
    await act(() => vi.advanceTimersByTimeAsync(6 * RECHECK_MS));
    expect(api.thread).toHaveBeenCalledTimes(2);
  });

  it('[CS-6] the same reply tried again keeps its client_ref and its text', async () => {
    await open(thread());
    api.reply.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(answer(503));
    write('Tomorrow.');
    await send();
    await send();
    expect(screen.getByRole('alert').textContent).toContain('Your text is still here');
    expect(box().value).toBe('Tomorrow.');
    const refs = api.reply.mock.calls.map((c) => (c[1] as { client_ref: string }).client_ref);
    expect(refs[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(refs[0]).toBe(refs[1]);
  });

  it('[CS-6] another link is refused at the reply box, and the text stays', async () => {
    await open(thread());
    api.reply.mockResolvedValue(answer(422, { code: 'link_not_allowed' }));
    write('See https://example.com');
    await send();
    expect(screen.getByText(/Take out the link/)).toBeTruthy();
    expect(box().getAttribute('aria-invalid')).toBe('true');
    expect(box().value).toBe('See https://example.com');
    write('See our shop');
    expect(screen.queryByText(/Take out the link/)).toBeNull();
  });

  it('[CS-6] a 409 reads the thread again: text kept when disconnected, no box once deleted', async () => {
    await open(thread());
    api.reply.mockResolvedValue(answer(409, { code: 'conflict' }));
    write('Hello');
    await send();
    expect(api.thread).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('alert').textContent).toContain('Nothing was sent');
    expect(box().value).toBe('Hello');
    api.thread.mockResolvedValue(gone());
    await send();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'The reply was not sent' }),
    );
  });

  it('[CS-6] a failed reply is final: not confirmed as sent, and no resend', async () => {
    await open(
      thread({ messages: [message(), message({ id: 'm-2', from: 'seller', state: 'failed' })] }),
    );
    expect(log().textContent).toContain('Not confirmed as sent.');
    expect(within(log()).queryByRole('button')).toBeNull();
  });

  it('[CS-6] text is shown as text, and the box says what Amazon allows', async () => {
    const text = 'PIIMARK-<b>Hi</b> https://example.com/pay';
    await open(thread({ messages: [message({ text })] }));
    expect(screen.getByText(text)).toBeTruthy();
    expect(log().querySelector('a, b')).toBeNull();
    expect(screen.getByText(/no marketing, and no links but those/)).toBeTruthy();
    write('x'.repeat(AMAZON_REPLY_MAX + 1));
    expect(screen.getByText('Too long by 1 characters.')).toBeTruthy();
  });

  it('[CS-6] says when the text goes; once deleted there is no text and no reply box', async () => {
    await open(thread());
    expect(screen.getByText(/The text is deleted on 21\/01\/2027/)).toBeTruthy();
    cleanup();
    await open(gone());
    expect(screen.getByText('The text was deleted under the 30-day rule')).toBeTruthy();
    expect(screen.getByText(/the order stay here\. If the buyer writes again/)).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('[CS-6] older messages deleted at 90 days: one plain line, and the rest stays', async () => {
    await open(thread({ older_deleted: true }));
    expect(log().textContent).toContain('Older messages were deleted.');
    expect(log().textContent).toContain('PIIMARK-When does it arrive?');
    expect(box()).toBeTruthy();
    expect(notShown(thread())).toEqual([]);
    expect(notShown(thread({ messages: Array.from({ length: 200 }, () => message()) }))).toEqual([
      'The newest 200 messages are shown.',
    ]);
  });

  it('[CS-6] not found and an unreachable buyer store each say what happened', async () => {
    api.thread.mockRejectedValue(new ConsoleError(404));
    view();
    await flush();
    expect(screen.getByText('Conversation not found')).toBeTruthy();
    cleanup();
    api.thread.mockRejectedValue(new ConsoleError(503));
    view();
    await flush();
    expect(screen.getByText('Buyer messages cannot be reached right now')).toBeTruthy();
  });
});

describe('the files of a message', () => {
  it('[CS-6] only a clean file has a Download button; the others say why not', async () => {
    await open(
      thread({
        messages: [
          message({
            attachments: [
              file(),
              file({ id: 'f-2', filename: 'PIIMARK-b.jpg', state: 'scanning' }),
              file({ id: 'f-3', filename: 'PIIMARK-c.zip', state: 'infected' }),
              file({ id: 'f-4', filename: 'PIIMARK-d.pdf', state: 'scan_failed' }),
            ],
            attachments_left_out: 1,
          }),
        ],
      }),
    );
    expect(within(log()).getAllByRole('button')).toHaveLength(1);
    expect(screen.getByText('Removed: it held a virus')).toBeTruthy();
    expect(screen.getByText(/Being checked/)).toBeTruthy();
    expect(screen.getByText(/Could not be checked/)).toBeTruthy();
    expect(screen.getByText(/^1 file was too large/)).toBeTruthy();
    const bytes = new Blob(['x']);
    api.download.mockResolvedValue(answer(200, bytes));
    await click(screen.getByRole('button', { name: 'Download PIIMARK-photo.jpg' }));
    expect(api.download.mock.calls).toEqual([['conv-1', 'f-1']]);
    expect(api.saveFile).toHaveBeenCalledWith(bytes, 'PIIMARK-photo.jpg');
  });

  it('[CS-6] a download that is refused says why beside the file', async () => {
    await open(thread({ messages: [message({ attachments: [file()] })] }));
    api.download.mockResolvedValue(answer(409, { code: 'file_not_ready' }));
    await click(screen.getByRole('button', { name: /^Download/ }));
    expect(within(log()).getByRole('alert').textContent).toContain('did not pass the virus check');
    expect(api.saveFile).not.toHaveBeenCalled();
    expect(fileRefusal(answer(503))).toContain('cannot be reached');
    expect(fileRefusal(undefined)).toContain('Try again');
  });
});

describe('an empty Amazon inbox', () => {
  const empty = (
    updatedAt: string | null,
    connected = true,
    v: 'open' | 'unread' | 'done' = 'open',
  ) => {
    cleanup();
    render(<NoAmazonMessages view={v} updatedAt={updatedAt} connected={connected} />);
  };

  it('[CS-6] no account, not set up and nothing to do are three different things', () => {
    empty(null, false);
    expect(screen.getByText('No Amazon accounts yet')).toBeTruthy();
    empty(null);
    expect(screen.getByText(/Set up buyer messages on the Amazon account/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Open Connections' })).toBeTruthy();
    empty(NOW);
    expect(screen.getByText('Nothing needs a reply')).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
    empty(NOW, true, 'done');
    expect(screen.getByText('Nothing marked done')).toBeTruthy();
  });

  it('[CS-6] [PERM-4] a member is told to ask an admin, with no link to Connections', () => {
    state.isAdmin = false;
    empty(null);
    expect(screen.getByText(/Ask your admin/)).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });
});
