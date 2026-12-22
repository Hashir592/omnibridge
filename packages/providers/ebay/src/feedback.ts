/**
 * eBay seller feedback through the Trading API (CS-3, EBAY-6): GetFeedback and RespondToFeedback,
 * as eBay's schema. The buyer's username is buyer PII (DP-5): it leaves here only for pii-vault.
 */
import { withoutContacts } from '@omnibridge/core';
import {
  cleanId,
  defineParser,
  freeText,
  ProviderParserError,
  type AccessToken,
} from '@omnibridge/provider-kit';
import { z } from 'zod';
import { elements, escapeXml, text, XmlRefused } from './xml.ts';

/** GetFeedback's largest page. */
export const EBAY_FEEDBACK_PAGE = 200;

export type EbayFeedbackRating = 'positive' | 'neutral' | 'negative' | 'withdrawn';

export interface EbayFeedback {
  readonly feedbackId: string;
  readonly rating: EbayFeedbackRating;
  /** Without any email address or phone number the buyer typed (invariant 6). */
  readonly comment: string | null;
  readonly leftAt: Date;
  /** The buyer's username, for the vault only. */
  readonly buyer: string;
  readonly itemId: string | null;
  readonly itemTitle: string | null;
  /** eBay's order line; none for some auctions. */
  readonly transactionId: string | null;
  /** The seller's one public reply. */
  readonly reply: string | null;
}

/** eBay's own counts, per period in days. */
export type EbayFeedbackCounts = Record<
  '30' | '180' | '365',
  { positive: number; neutral: number; negative: number }
>;

export interface EbayFeedbackApi {
  /**
   * One page of the feedback this seller received, 1 first. An entry that cannot be read is
   * counted in `unreadable`; the rest of the page is kept. eBay does not promise an order.
   */
  feedback(
    access: AccessToken,
    page: number,
  ): Promise<{ items: EbayFeedback[]; pages: number; unreadable: number }>;
  /** eBay's counts for 30 days, 6 months and 12 months (GetFeedback without details). */
  feedbackCounts(access: AccessToken): Promise<EbayFeedbackCounts>;
  /** The reply eBay shows under one feedback; null when it shows none. */
  feedbackReply(
    access: AccessToken,
    feedback: { feedbackId: string; itemId: string | null },
  ): Promise<string | null>;
  /** CS-3: a public reply. eBay takes one, and it can never be changed. */
  respondToFeedback(
    access: AccessToken,
    reply: { feedbackId: string; buyer: string; text: string },
  ): Promise<void>;
}

const RATINGS: Readonly<Record<string, EbayFeedbackRating>> = {
  Positive: 'positive',
  Neutral: 'neutral',
  Negative: 'negative',
  Withdrawn: 'withdrawn',
  IndependentlyWithdrawn: 'withdrawn',
};

const words = (max: number) =>
  freeText(max)
    .nullish()
    .transform((v) => (v === null || v === undefined || v.trim() === '' ? null : v.trim()));

const FeedbackV1 = defineParser(
  'ebay',
  'trading_feedback',
  1,
  z
    .object({
      feedbackId: cleanId(40),
      rating: z.enum(Object.keys(RATINGS) as [string, ...string[]]),
      comment: words(2000),
      leftAt: z.iso.datetime({ offset: true }).transform((v) => new Date(v)),
      buyer: z.string().max(200).nullish(),
      itemId: cleanId(40).nullish(),
      itemTitle: words(500),
      transactionId: cleanId(40).nullish(),
      reply: words(2000),
    })
    .transform((f): EbayFeedback => ({
      feedbackId: f.feedbackId,
      rating: RATINGS[f.rating] ?? 'withdrawn',
      comment: f.comment === null ? null : withoutContacts(f.comment),
      leftAt: f.leftAt,
      buyer: f.buyer ?? '',
      itemId: f.itemId ?? null,
      itemTitle: f.itemTitle,
      transactionId: f.transactionId === '0' ? null : (f.transactionId ?? null),
      reply: f.reply,
    })),
);
const PagesV1 = defineParser(
  'ebay',
  'trading_feedback_page',
  1,
  z.object({ pages: z.coerce.number().int().min(0) }),
);
const Count = z.coerce.number().int().min(0);
const Counts = z.object({ '30': Count, '180': Count, '365': Count });
const CountsV1 = defineParser(
  'ebay',
  'trading_feedback_counts',
  1,
  z.object({ positive: Counts, neutral: Counts, negative: Counts }),
);

const readFeedback = (xml: string): EbayFeedback =>
  FeedbackV1.parse({
    feedbackId: text(xml, 'FeedbackID'),
    rating: text(xml, 'CommentType'),
    comment: text(xml, 'CommentText'),
    leftAt: text(xml, 'CommentTime'),
    buyer: text(xml, 'CommentingUser'),
    itemId: text(xml, 'ItemID'),
    itemTitle: text(xml, 'ItemTitle'),
    transactionId: text(xml, 'TransactionID'),
    reply: text(xml, 'FeedbackResponse'),
  });

const details = (xml: string) =>
  elements(elements(xml, 'FeedbackDetailArray')[0] ?? '', 'FeedbackDetail');

export function ebayFeedback(
  trading: (access: AccessToken, call: string, inner: string) => Promise<string>,
  pageSize = EBAY_FEEDBACK_PAGE,
): EbayFeedbackApi {
  const asSeller = '<FeedbackType>FeedbackReceivedAsSeller</FeedbackType>';
  const all = '<DetailLevel>ReturnAll</DetailLevel>';
  return {
    async feedback(access, page) {
      const xml = await trading(
        access,
        'GetFeedback',
        `${all}${asSeller}<Pagination><EntriesPerPage>${String(pageSize)}</EntriesPerPage><PageNumber>${String(page)}</PageNumber></Pagination>`,
      );
      const { pages } = PagesV1.parse({
        pages: text(elements(xml, 'PaginationResult')[0] ?? '', 'TotalNumberOfPages') ?? '0',
      });
      const items: EbayFeedback[] = [];
      let unreadable = 0;
      for (const one of details(xml)) {
        try {
          items.push(readFeedback(one));
        } catch (err) {
          if (!(err instanceof ProviderParserError) && !(err instanceof XmlRefused)) throw err;
          unreadable += 1;
        }
      }
      return { items, pages, unreadable };
    },

    async feedbackCounts(access) {
      const xml = await trading(access, 'GetFeedback', asSeller);
      const summary = elements(xml, 'FeedbackSummary')[0] ?? '';
      const of = (kind: string) =>
        Object.fromEntries(
          elements(elements(summary, `${kind}FeedbackPeriodArray`)[0] ?? '', 'FeedbackPeriod').map(
            (p) => [text(p, 'PeriodInDays') ?? '', text(p, 'Count')],
          ),
        );
      const c = CountsV1.parse({
        positive: of('Positive'),
        neutral: of('Neutral'),
        negative: of('Negative'),
      });
      const period = (days: '30' | '180' | '365') => ({
        positive: c.positive[days],
        neutral: c.neutral[days],
        negative: c.negative[days],
      });
      return { '30': period('30'), '180': period('180'), '365': period('365') };
    },

    async feedbackReply(access, { feedbackId, itemId }) {
      // By listing where there is one (at most 100 entries), else the newest page.
      const which =
        itemId === null
          ? `<Pagination><EntriesPerPage>${String(pageSize)}</EntriesPerPage></Pagination>`
          : `<ItemID>${escapeXml(itemId)}</ItemID>`;
      const xml = await trading(access, 'GetFeedback', `${all}${asSeller}${which}`);
      const one = details(xml).find((d) => text(d, 'FeedbackID') === feedbackId);
      return one === undefined ? null : readFeedback(one).reply;
    },

    async respondToFeedback(access, { feedbackId, buyer, text: words }) {
      await trading(
        access,
        'RespondToFeedback',
        `<FeedbackID>${escapeXml(feedbackId)}</FeedbackID><TargetUserID>${escapeXml(buyer)}</TargetUserID><ResponseType>Reply</ResponseType><ResponseText>${escapeXml(words)}</ResponseText>`,
      );
    },
  };
}
