import { describe, expect, it } from 'vitest';
import {
  EBAY_METRICS,
  EbayConversationSchema,
  EbayFeedbackSchema,
  EbayHealthCardSchema,
  ebayServiceRoutes,
  EbayStandardsSchema,
  getEbayHealth,
  listEbayConversations,
  replyEbayConversation,
  replyEbayFeedback,
  updateEbayConversation,
  updateReplyTemplates,
  viewEbayConversation,
} from './index.ts';

const REF = 'a3f1c1de-7c1b-4b6e-9a55-0d6a1c2b3e4f';

describe('the eBay messages, feedback and health contract (T-1502)', () => {
  it('[AT-22][HLT-3] a card holds eBay figures only, and every figure’s path says ebay', () => {
    const names = JSON.stringify([
      Object.keys(EbayHealthCardSchema.shape),
      Object.keys(EbayStandardsSchema.shape),
      EBAY_METRICS,
    ]);
    expect(names).not.toMatch(/amazon|order_defect|valid_tracking|score/i);
    for (const route of ebayServiceRoutes) {
      expect(route.path).toMatch(/\/ebay(\/|$)|^\/customer-service\/reply-templates$/);
    }
    expect(getEbayHealth).toMatchObject({ tab: 'account-health', companyScoped: true });
  });

  it('[HLT-2][HLT-5] a card has both cycles, the next evaluation and its age', () => {
    expect(Object.keys(EbayHealthCardSchema.shape)).toEqual(
      expect.arrayContaining(['current', 'projected', 'next_evaluation', 'updated_at']),
    );
  });

  it('[CS-2][DP-8] a list row has a masked buyer and no message text; only the logged view has text', () => {
    const row = Object.keys(EbayConversationSchema.shape);
    expect(row).toContain('buyer_masked');
    expect(row.filter((k) => /text|body|subject|username|preview/.test(k))).toEqual([]);
    expect(Object.keys(EbayFeedbackSchema.shape).filter((k) => /username/.test(k))).toEqual([]);
    expect(viewEbayConversation.method).toBe('POST');
    expect(listEbayConversations.query.parse({}).view).toBe('open');
  });

  it('[CS-3] a feedback says whether its comment was removed, apart from one that never had words', () => {
    expect(EbayFeedbackSchema.shape.comment_removed.safeParse(true).success).toBe(true);
    expect(EbayFeedbackSchema.shape.comment_removed.safeParse(undefined).success).toBe(false);
  });

  it('[CS-1] a reply is plain text of eBay’s length, and carries a reference of its own', () => {
    const ok = (body: object) => replyEbayConversation.body.safeParse(body).success;
    expect(ok({ client_ref: REF, text: 'Sent today.' })).toBe(true);
    expect(ok({ client_ref: REF, text: 'x'.repeat(2000) })).toBe(true);
    expect(ok({ client_ref: REF, text: 'x'.repeat(2001) })).toBe(false);
    expect(ok({ client_ref: REF, text: '  \n ' })).toBe(false);
    expect(ok({ text: 'Sent today.' })).toBe(false);
  });

  it('[CS-1] a change of state names read, archived or both, and nothing else', () => {
    const ok = (body: object) => updateEbayConversation.body.safeParse(body).success;
    expect(ok({ read: false })).toBe(true);
    expect(ok({ read: true, archived: true })).toBe(true);
    expect(ok({})).toBe(false);
    expect(ok({ deleted: true })).toBe(false);
  });

  it('[CS-3] a feedback reply keeps to eBay’s length', () => {
    expect(replyEbayFeedback.body.safeParse({ text: 'x'.repeat(500) }).success).toBe(true);
    expect(replyEbayFeedback.body.safeParse({ text: 'x'.repeat(501) }).success).toBe(false);
  });

  it('[CS-1] only an admin changes the saved replies, each with an id of its own', () => {
    expect(updateReplyTemplates.adminOnly).toBe(true);
    const one = { id: REF, name: 'Sent today', text: 'Your order was sent today.' };
    const ok = (templates: object[]) => updateReplyTemplates.body.safeParse({ templates }).success;
    expect(ok([one])).toBe(true);
    expect(ok([])).toBe(true);
    expect(ok([one, { ...one, name: 'Again' }])).toBe(false);
  });
});
