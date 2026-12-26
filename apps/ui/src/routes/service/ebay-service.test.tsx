// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  act,
  cleanup,
  fireEvent,
  render as rtlRender,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ConsoleError,
  type EbayConversation,
  type EbayFeedback,
  type EbayMessage,
  type EbayThread,
} from '../../auth/api.ts';
import { Counts, EbayRating, FeedbackDetail } from './ebay-feedback.tsx';
import { NothingHere } from './ebay-messages.tsx';
import { aboutOf, textError, withTemplate } from './ebay-rules.ts';
import { RECHECK_MS, Thread } from './ebay-thread.tsx';
import { TemplatesDialog, TemplatesForm } from './reply-templates.tsx';

const api = vi.hoisted(() => ({
  thread: vi.fn(),
  reply: vi.fn(),
  update: vi.fn(),
  templates: vi.fn(),
  setTemplates: vi.fn(),
  replyFeedback: vi.fn(),
}));
const state = vi.hoisted(() => ({ isAdmin: true }));
const toast = vi.hoisted(() => vi.fn());
vi.mock('../../kit/Toast.tsx', () => ({ useToast: () => toast }));
vi.mock('../../auth/api.ts', async (real) => {
  const actual = await real<typeof import('../../auth/api.ts')>();
  return { ...actual, ebayServiceApi: { ...actual.ebayServiceApi, ...api } };
});
vi.mock('../../app/session.tsx', () => ({
  useAppState: () => ({
    session: {
      user: { isAdmin: state.isAdmin },
      tabs: ['orders', 'customer-service'],
      channelAccounts: [{ id: 'acc-1', channel: 'ebay', name: 'eBay One', companyId: 'c-1' }],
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

const conversation = (over: Partial<EbayConversation> = {}): EbayConversation => ({
  id: 'conv-1',
  channel_account_id: 'acc-1',
  company_id: 'c-1',
  buyer_masked: 'j***7',
  listing: { item_id: '110000000001', title: 'Glass jar' },
  order: null,
  last_message_at: '2026-12-22T09:00:00.000Z',
  last_message_from: 'buyer',
  unread: 0,
  archived: false,
  content: 'present',
  ...over,
});
const message = (over: Partial<EbayMessage> = {}): EbayMessage => ({
  id: 'm-1',
  from: 'buyer',
  sent_by: null,
  at: '2026-12-22T09:00:00.000Z',
  text: 'PIIMARK-Is it in stock?',
  attachments: 0,
  state: 'sent',
  ...over,
});
const thread = (over: Partial<EbayThread> = {}): EbayThread => ({
  conversation: conversation(),
  messages: [message()],
  older_on_ebay: false,
  delete_after: '2027-01-21T09:00:00.000Z',
  ...over,
});
const open = async (t: EbayThread) => {
  api.thread.mockResolvedValue(t);
  render(<Thread id="conv-1" onClose={() => undefined} />);
  await flush();
};
const box = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: /^Reply/ });
const write = (text: string) => fireEvent.change(box(), { target: { value: text } });
const send = () => click(screen.getByRole('button', { name: 'Send reply' }));
const sentRefs = () =>
  api.reply.mock.calls.map((c) => (c[1] as { client_ref: string; text: string }).client_ref);

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  state.isAdmin = true;
  api.templates.mockResolvedValue([]);
  api.update.mockImplementation((_id: string, b: { read?: boolean; archived?: boolean }) =>
    Promise.resolve(
      answer(
        200,
        conversation({ unread: b.read === false ? 1 : 0, archived: b.archived ?? false }),
      ),
    ),
  );
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.resetAllMocks();
});

describe('an eBay conversation', () => {
  it('[CS-1] opening one marks it read once, and Mark unread then stays', async () => {
    await open(thread({ conversation: conversation({ unread: 2 }) }));
    expect(api.update.mock.calls).toEqual([['conv-1', { read: true }]]);
    await click(screen.getByRole('button', { name: 'Mark unread' }));
    expect(api.update).toHaveBeenLastCalledWith('conv-1', { read: false });
    await flush();
    expect(api.update).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('button', { name: 'Mark read' })).toBeTruthy();
    // Neither change is a reason for another logged read.
    expect(api.thread).toHaveBeenCalledTimes(1);
  });

  it('[CS-2] is not read again on focus or as time passes, and its text leaves memory', async () => {
    api.thread.mockResolvedValue(thread());
    const ui = render(<Thread id="conv-1" onClose={() => undefined} />);
    await flush();
    act(() => {
      window.dispatchEvent(new Event('focus'));
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await act(() => vi.advanceTimersByTimeAsync(10 * RECHECK_MS));
    expect(api.thread).toHaveBeenCalledTimes(1);
    ui.unmount();
    await vi.advanceTimersByTimeAsync(5);
    expect(
      JSON.stringify(
        qc
          .getQueryCache()
          .getAll()
          .map((q) => q.state.data),
      ),
    ).not.toContain('PIIMARK');
  });

  it('[CS-1] a reply shows from the answer, then one more read a minute later and no more', async () => {
    await open(thread());
    const mine = message({
      id: 'm-2',
      from: 'seller',
      sent_by: 'Sam',
      text: 'Yes',
      state: 'sending',
    });
    api.reply.mockResolvedValue(answer(202, mine));
    write('  Yes ');
    await send();
    expect(api.reply.mock.calls[0]?.[1]).toMatchObject({ text: 'Yes' });
    expect(screen.getByText('On its way to eBay')).toBeTruthy();
    expect(box().value).toBe('');
    expect(api.thread).toHaveBeenCalledTimes(1);
    api.thread.mockResolvedValue(thread({ messages: [message(), mine] }));
    await act(() => vi.advanceTimersByTimeAsync(RECHECK_MS));
    expect(api.thread).toHaveBeenCalledTimes(2);
    await act(() => vi.advanceTimersByTimeAsync(5 * RECHECK_MS));
    expect(api.thread).toHaveBeenCalledTimes(2);
  });

  it('[CS-1] the same reply tried again keeps its client_ref; another text gets a new one', async () => {
    await open(thread());
    api.reply.mockRejectedValueOnce(new Error('offline'));
    write('Yes, it is.');
    await send();
    expect(screen.getByRole('alert').textContent).toContain('Press Send again');
    expect(box().value).toBe('Yes, it is.');
    api.reply.mockResolvedValueOnce(answer(503));
    await send();
    expect(screen.getByRole('alert').textContent).toContain('Your text is still here');
    expect(box().value).toBe('Yes, it is.');
    write('Yes, it is in stock.');
    api.reply.mockResolvedValueOnce(answer(202, message({ id: 'm-3', from: 'seller' })));
    await send();
    // Writing the same words again later is a new reply.
    write('Yes, it is in stock.');
    api.reply.mockResolvedValueOnce(answer(202, message({ id: 'm-4', from: 'seller' })));
    await send();
    const refs = sentRefs();
    expect(refs[0]).toBe(refs[1]);
    expect(new Set(refs).size).toBe(3);
    for (const r of refs) expect(r).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('[CS-1] an empty or too long reply is stopped before it is sent', async () => {
    await open(thread());
    await send();
    expect(screen.getByText('Write a reply first.')).toBeTruthy();
    write('x'.repeat(2001));
    expect(screen.getByText('Too long by 1 characters.')).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Send reply' }).disabled).toBe(
      true,
    );
    expect(api.reply).not.toHaveBeenCalled();
  });

  it('[CS-1] a failed reply says to check eBay first and offers no resend', async () => {
    await open(
      thread({ messages: [message(), message({ id: 'm-2', from: 'seller', state: 'failed' })] }),
    );
    const log = screen.getByRole('log', { name: 'Messages' });
    expect(log.textContent).toContain('Not confirmed by eBay.');
    expect(log.textContent).toContain('before you write it again');
    expect(within(log).queryByRole('button')).toBeNull();
  });

  it('[CS-1] text is shown as text: no HTML and no links; files and older ones point to eBay', async () => {
    const text = 'PIIMARK-<b>Hi</b> https://example.com/pay';
    await open(
      thread({
        older_on_ebay: true,
        messages: [
          message({ text, attachments: 2 }),
          message({ id: 'm-2', from: 'seller', sent_by: null }),
        ],
      }),
    );
    const log = screen.getByRole('log', { name: 'Messages' });
    expect(screen.getByText(text)).toBeTruthy();
    expect(log.querySelector('a, b')).toBeNull();
    expect(log.textContent).toContain('2 files, open on eBay');
    expect(log.textContent).toContain('Older messages are on eBay');
    expect(log.textContent).toContain('Sent on eBay');
  });

  it('[CS-2] says when the text goes; once deleted there is no text and no reply box', async () => {
    await open(thread());
    expect(screen.getByText(/The text is deleted on 21\/01\/2027/)).toBeTruthy();
    cleanup();
    await open(
      thread({
        conversation: conversation({ content: 'deleted', buyer_masked: null }),
        messages: [],
        delete_after: null,
      }),
    );
    expect(screen.getByText('The text of this conversation was deleted')).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('[CS-2] a reply to a conversation deleted meanwhile reads it again', async () => {
    await open(thread());
    api.thread.mockResolvedValue(
      thread({
        conversation: conversation({ content: 'deleted' }),
        messages: [],
        delete_after: null,
      }),
    );
    api.reply.mockResolvedValue(answer(409, { code: 'conflict' }));
    write('Hello');
    await send();
    expect(api.thread).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('[CS-1] a reply that fails after its conversation was closed is still reported', async () => {
    api.thread.mockResolvedValue(thread());
    const ui = render(<Thread id="conv-1" onClose={() => undefined} />);
    await flush();
    let refuse: (r: unknown) => void = () => undefined;
    api.reply.mockReturnValue(new Promise((done) => (refuse = done)));
    write('Hello');
    await send();
    ui.unmount();
    refuse(answer(503));
    await flush();
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'The reply was not sent', tone: 'error' }),
    );
  });

  it('[CS-1] a read that started before a reply does not take the reply away', async () => {
    const first = message({ id: 'm-2', from: 'seller', text: 'One', state: 'sending' });
    await open(thread({ messages: [message(), first] }));
    let old: (t: EbayThread) => void = () => undefined;
    api.thread.mockReturnValue(new Promise((done) => (old = done)));
    await act(() => vi.advanceTimersByTimeAsync(RECHECK_MS));
    expect(api.thread).toHaveBeenCalledTimes(2);
    api.reply.mockResolvedValue(
      answer(202, message({ id: 'm-3', from: 'seller', text: 'Two', state: 'sending' })),
    );
    write('Two');
    await send();
    old(thread({ messages: [message(), first] }));
    await flush();
    expect(screen.getByRole('log').textContent).toContain('Two');
  });

  it('[CS-1] not found and an unreachable buyer store each say what happened', async () => {
    api.thread.mockRejectedValue(new ConsoleError(404));
    render(<Thread id="conv-1" onClose={() => undefined} />);
    await flush();
    expect(screen.getByText('Conversation not found')).toBeTruthy();
    cleanup();
    api.thread.mockReset();
    api.thread.mockRejectedValue(new ConsoleError(503));
    render(<Thread id="conv-1" onClose={() => undefined} />);
    await flush();
    expect(screen.getByText('Buyer messages cannot be reached right now')).toBeTruthy();
    expect(api.thread).toHaveBeenCalledTimes(1);
    await click(screen.getByRole('button', { name: 'Try again' }));
    expect(api.thread).toHaveBeenCalledTimes(2);
  });
});

describe('the eBay inbox words', () => {
  it('[CS-1] a row is named by its listing, then its item number', () => {
    expect(aboutOf(conversation())).toBe('Glass jar');
    expect(aboutOf({ listing: { item_id: '110000000001', title: null } })).toBe(
      'eBay item 110000000001',
    );
    expect(aboutOf({ listing: null })).toBe('No listing');
  });

  it('[CS-1] no account, not read yet and nothing to do are three different things', () => {
    const at = '2026-12-22T09:00:00.000Z';
    render(<NothingHere view="open" page={{ updated_at: null }} connected={false} />);
    expect(screen.getByRole('button', { name: 'Open Connections' })).toBeTruthy();
    cleanup();
    render(<NothingHere view="open" page={{ updated_at: null }} connected />);
    expect(screen.getByText('The first read is on its way')).toBeTruthy();
    cleanup();
    render(<NothingHere view="open" page={{ updated_at: at }} connected />);
    expect(screen.getByText('Nothing needs a reply')).toBeTruthy();
  });

  it('[CS-1] a saved reply goes under what is written, never over it', () => {
    expect(withTemplate(' ', 'Thanks')).toBe('Thanks');
    expect(withTemplate('Hello,', 'Thanks')).toBe('Hello,\n\nThanks');
    expect(textError('  ', 10, 'Empty')).toBe('Empty');
    expect(textError(`  ${'x'.repeat(10)}  `, 10, 'Empty')).toBeUndefined();
  });

  it('[CS-1] the saved replies are read afresh before they are changed', async () => {
    const one = { id: '0c0a1e9d-0000-4000-8000-000000000001', name: 'First', text: 'One' };
    const two = { id: '0c0a1e9d-0000-4000-8000-000000000002', name: 'Second', text: 'Two' };
    api.templates.mockResolvedValue([one, two]);
    qc = new QueryClient();
    qc.setQueryData(['reply-templates', 'admin'], [one]);
    rtlRender(
      <QueryClientProvider client={qc}>
        <TemplatesDialog onClose={() => undefined} />
      </QueryClientProvider>,
    );
    await flush();
    expect(screen.getAllByRole('textbox', { name: 'Name' })).toHaveLength(2);
  });

  it('[CS-1] saved replies are saved as one whole list, each with an id of its own', async () => {
    api.setTemplates.mockResolvedValue(answer(200, { templates: [] }));
    const done = vi.fn();
    render(
      <form>
        <TemplatesFormHost done={done} />
      </form>,
    );
    await click(screen.getByRole('button', { name: 'Add a reply' }));
    await click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByText('Give it a short name.')).toBeTruthy();
    expect(api.setTemplates).not.toHaveBeenCalled();
    fireEvent.change(screen.getAllByRole('textbox', { name: 'Name' })[1] as HTMLElement, {
      target: { value: 'Second' },
    });
    fireEvent.change(screen.getAllByRole('textbox', { name: 'Reply' })[1] as HTMLElement, {
      target: { value: 'Two' },
    });
    await click(screen.getByRole('button', { name: 'Move Second up' }));
    await click(screen.getByRole('button', { name: 'Save' }));
    const sent = api.setTemplates.mock.calls[0]?.[0] as Array<{ id: string; name: string }>;
    expect(sent.map((t) => t.name)).toEqual(['Second', 'First']);
    expect(new Set(sent.map((t) => t.id)).size).toBe(2);
    expect(done).toHaveBeenCalled();
  });
});

function TemplatesFormHost({ done }: { done: () => void }) {
  return (
    <>
      <TemplatesForm
        id="tpl"
        saved={[{ id: '0c0a1e9d-0000-4000-8000-000000000001', name: 'First', text: 'One' }]}
        onSaving={() => undefined}
        onDone={done}
      />
      <button type="submit" form="tpl">
        Save
      </button>
    </>
  );
}

describe('eBay feedback', () => {
  const feedback = (over: Partial<EbayFeedback> = {}): EbayFeedback => ({
    id: 'f-1',
    channel_account_id: 'acc-1',
    company_id: 'c-1',
    rating: 'negative',
    comment: 'PIIMARK-Broken',
    comment_removed: false,
    left_at: '2026-12-20T09:00:00.000Z',
    buyer_masked: 'j***7',
    item_title: 'Glass jar',
    order: null,
    reply: null,
    can_reply: true,
    ...over,
  });
  const show = (f: EbayFeedback, onChanged = vi.fn()) =>
    render(<FeedbackDetail f={f} account="eBay One" onChanged={onChanged} />);

  it('[DEL-4] a child cannot clear feedback even when allowed to reply', () => {
    state.isAdmin = false;
    show(feedback());
    expect(box()).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Clear text' })).toBeNull();
  });

  it('[DEL-4] only a comment with words offers clearing', () => {
    const { rerender } = show(feedback());
    expect(screen.getByRole('button', { name: 'Clear text' })).toBeTruthy();
    for (const comment of [null, '  ']) {
      rerender(
        <QueryClientProvider client={qc}>
          <FeedbackDetail f={feedback({ comment })} account="eBay One" onChanged={vi.fn()} />
        </QueryClientProvider>,
      );
      expect(screen.queryByRole('button', { name: 'Clear text' })).toBeNull();
    }
  });

  it('[CS-3] a reply is posted only after a step that says it is public and final', async () => {
    const changed = vi.fn();
    const next = feedback({ can_reply: false });
    api.replyFeedback.mockResolvedValue(answer(202, next));
    show(feedback(), changed);
    fireEvent.change(box(), { target: { value: ' Sorry about that. ' } });
    await click(screen.getByRole('button', { name: 'Reply…' }));
    const ask = screen.getByRole('alertdialog');
    expect(ask.textContent).toContain('It is public, and it cannot be changed or deleted later.');
    expect(ask.textContent).toContain('Sorry about that.');
    expect(api.replyFeedback).not.toHaveBeenCalled();
    await click(within(ask).getByRole('button', { name: 'Post reply' }));
    expect(api.replyFeedback).toHaveBeenCalledWith('f-1', 'Sorry about that.');
    await waitFor(() => {
      expect(changed).toHaveBeenCalledWith(next);
    });
  });

  it('[CS-3] there is a reply box only when eBay still takes one', () => {
    show(feedback({ can_reply: false }));
    expect(screen.queryByRole('textbox')).toBeNull();
    cleanup();
    // After a failed one it is open again, with a warning to look on eBay first.
    show(
      feedback({
        reply: { text: 'Sorry', by: 'Sam', at: '2026-12-20T10:00:00.000Z', state: 'failed' },
      }),
    );
    expect(screen.getByText(/Check this feedback on eBay before you write/)).toBeTruthy();
    expect(box()).toBeTruthy();
  });

  it('[CS-3] a rating without words can be answered', () => {
    show(feedback({ comment: null }));
    expect(screen.getByText('Negative')).toBeTruthy();
    expect(screen.getByText('No comment to show')).toBeTruthy();
    expect(screen.queryByText('Comment removed')).toBeNull();
    expect(box()).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Reply…' })).toBeTruthy();
  });

  it('[CS-3] a removed comment says so, keeps its rating and date, and takes no reply', () => {
    show(feedback({ comment: null, comment_removed: true, buyer_masked: null, can_reply: false }));
    expect(screen.getByText('Negative')).toBeTruthy();
    expect(screen.getByText('Comment removed')).toBeTruthy();
    expect(screen.queryByText('No comment to show')).toBeNull();
    expect(screen.getByText(/20\/12\/2026/)).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reply…' })).toBeNull();
  });

  it('[CS-3] a second reply is refused in words, and what was typed stays', async () => {
    api.replyFeedback.mockResolvedValue(answer(409, { code: 'conflict' }));
    show(feedback());
    fireEvent.change(box(), { target: { value: 'Sorry' } });
    await click(screen.getByRole('button', { name: 'Reply…' }));
    await click(screen.getByRole('button', { name: 'Post reply' }));
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('already has a reply');
    });
    expect(box().value).toBe('Sorry');
  });

  it('[CS-3][DP-8] a public reply the server refuses says what to take out, and what was typed stays', async () => {
    api.replyFeedback.mockResolvedValue(answer(422, { code: 'validation_failed' }));
    show(feedback());
    fireEvent.change(box(), { target: { value: 'Ring 07700 900123' } });
    await click(screen.getByRole('button', { name: 'Reply…' }));
    await click(screen.getByRole('button', { name: 'Post reply' }));
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('phone number');
    });
    expect(box().value).toBe('Ring 07700 900123');
  });

  it('[CS-3] counts before the first read are dashes, never 0', () => {
    render(
      <Counts
        accounts={1}
        failed={false}
        rows={[{ channel_account_id: 'acc-1', company_id: 'c-1', periods: [], updated_at: null }]}
      />,
    );
    const row = screen.getByRole('row', { name: /eBay One/ });
    expect(within(row).getAllByLabelText('Not read yet')).toHaveLength(9);
    expect(row.textContent).not.toContain('0');
  });

  it('[CS-3] a withdrawn rating is grey and named, not a status colour', () => {
    const { container } = render(<EbayRating rating="withdrawn" />);
    expect(container.textContent).toBe('Withdrawn');
    expect(container.querySelector('.text-danger, .text-warning, .text-success')).toBeNull();
  });
});
