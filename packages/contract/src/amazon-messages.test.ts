import { describe, expect, it } from 'vitest';
import {
  AMAZON_REPLY_MAX,
  AmazonConversationSchema,
  amazonMessageRoutes,
  downloadAmazonAttachment,
  listAmazonConversations,
  replyAmazonConversation,
  updateAmazonConversation,
  viewAmazonConversation,
} from './index.ts';

const REF = 'a3f1c1de-7c1b-4b6e-9a55-0d6a1c2b3e4f';

describe('the Amazon buyer messages contract (T-1803)', () => {
  it('[CS-6] the inbox is Amazon’s alone, and no route starts a conversation', () => {
    for (const route of amazonMessageRoutes) {
      expect(route.path).toMatch(/\/amazon(\/|$)|\/amazon-messages(\/|$)/);
      expect(route.companyScoped).toBe(true);
    }
    const posts = amazonMessageRoutes.filter(
      (r) => r.method === 'POST' && r.path.startsWith('/customer-service'),
    );
    expect(posts.every((r) => r.path.includes('/:conversationId/'))).toBe(true);
  });

  it('[CS-6] only an admin sets an account’s address up', () => {
    const setup = amazonMessageRoutes.filter((r) => r.path.startsWith('/connections/'));
    expect(setup).toHaveLength(3);
    expect(setup.every((r) => r.adminOnly)).toBe(true);
  });

  it('[CS-6][DP-8] a list row has a masked buyer and no words; the words and files are logged reads', () => {
    const row = Object.keys(AmazonConversationSchema.shape);
    expect(row).toEqual(expect.arrayContaining(['buyer_masked', 'reply_due_at']));
    expect(row.filter((k) => /text|body|subject|address|preview|filename/.test(k))).toEqual([]);
    expect(viewAmazonConversation.method).toBe('POST');
    expect(downloadAmazonAttachment.method).toBe('POST');
    expect(listAmazonConversations.query.parse({}).view).toBe('open');
  });

  it('[CS-6] a reply is plain text of at most 4,000 characters, with a reference of its own', () => {
    const ok = (body: object) => replyAmazonConversation.body.safeParse(body).success;
    expect(AMAZON_REPLY_MAX).toBe(4000);
    expect(ok({ client_ref: REF, text: 'x'.repeat(4000) })).toBe(true);
    expect(ok({ client_ref: REF, text: 'x'.repeat(4001) })).toBe(false);
    expect(ok({ client_ref: REF, text: '  \n ' })).toBe(false);
    expect(ok({ text: 'Sent today.' })).toBe(false);
    // Where it goes is never the caller's to say.
    expect(ok({ client_ref: REF, text: 'Sent today.', to: 'x@example.test' })).toBe(false);
  });

  it('[CS-6] a change of state names read, done or both, and nothing else', () => {
    const ok = (body: object) => updateAmazonConversation.body.safeParse(body).success;
    expect(ok({ read: false })).toBe(true);
    expect(ok({ read: true, done: true })).toBe(true);
    expect(ok({})).toBe(false);
    expect(ok({ archived: true })).toBe(false);
  });
});
