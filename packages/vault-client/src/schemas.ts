import { z } from 'zod';

/**
 * The pii-vault API (T-0402, DP-4 to DP-7, ADR-007): one shape for the vault and its callers.
 * Requests carry IDs and, for ingest only, the PII itself. Responses carry pii_refs, IDs, masked
 * strings computed on request, or a full record for one logged purpose.
 */

const uuid = z.uuid();

/** DP-5: the only things the vault holds, grouped by what they belong to. */
export const RECORD_FIELDS = {
  buyer_contact: [
    'name',
    'email',
    'phone',
    'address_line1',
    'address_line2',
    'address_line3',
    'city',
    'county',
    'postcode',
    'country',
    'delivery_instructions',
    'channel_buyer_id',
    'channel_username',
  ],
  /** The buyer is the sender of their own message, and `buyer_username` on the seller's (CS-2). */
  ebay_message: ['message_body', 'sender_username', 'buyer_username'],
  ebay_feedback: ['buyer_username'],
  /**
   * CS-6: the buyer is their anonymous address at Amazon, the sender of their own message and
   * `buyer_address` on the seller's. `file_names`: a JSON list, in the order of the message's files.
   */
  amazon_message: ['message_body', 'subject', 'sender_address', 'buyer_address', 'file_names'],
} as const;

export type RecordKind = keyof typeof RECORD_FIELDS;
export const RECORD_KINDS = Object.keys(RECORD_FIELDS) as [RecordKind, ...RecordKind[]];
export type FieldName = (typeof RECORD_FIELDS)[RecordKind][number];

/** A delivery address (ADR-081 7): line 1 and the postcode; outside the UK the town is enough. */
export function hasDeliveryAddress(
  fields: Readonly<Partial<Record<FieldName, string | undefined>>>,
): boolean {
  const given = (v: string | undefined) => v !== undefined && v.trim() !== '';
  // No country counts as the UK.
  const abroad = given(fields.country) && fields.country?.trim().toUpperCase() !== 'GB';
  return given(fields.address_line1) && (given(fields.postcode) || (abroad && given(fields.city)));
}

/** The capabilities of invariant 8. Each caller's token carries a fixed set of them. */
export const CAPABILITIES = [
  'ingest',
  'read_full',
  'mask',
  'search',
  'match',
  'delete',
  // SEC-12 (T-0503): counts and IDs of reads, for the security alerts; the worker's token only.
  'signals',
] as const;
export type Capability = (typeof CAPABILITIES)[number];

/** DP-7: why a full record is read. Logged with every read. */
export const READ_PURPOSES = [
  'label',
  'order_detail',
  'inbox',
  'subject_access',
  'packing_slip',
] as const;
export type ReadPurpose = (typeof READ_PURPOSES)[number];

/** DP-7: which kinds of record each purpose may open (a label never needs a message). */
export const PURPOSE_KINDS: Readonly<Record<ReadPurpose, readonly RecordKind[]>> = {
  label: ['buyer_contact'],
  order_detail: ['buyer_contact'],
  /** SHP-6: the delivery name and address on a slip rendered on demand, never stored. */
  packing_slip: ['buyer_contact'],
  inbox: ['buyer_contact', 'ebay_message', 'ebay_feedback', 'amazon_message'],
  /** DEL-5: everything held about one buyer, for the export the buyer asked for. */
  subject_access: ['buyer_contact', 'ebay_message', 'ebay_feedback', 'amazon_message'],
};

/** Why a search runs (ORD-2 order search, DEL-4 erasure, DEL-5 access request). Logged. */
export const SEARCH_PURPOSES = [
  'order_search',
  'erasure',
  'access_request',
  'ebay_account_deletion',
] as const;
export type SearchPurpose = (typeof SEARCH_PURPOSES)[number];

const FIELD_MAX = 4000;
const fieldValue = z.string().min(1).max(FIELD_MAX);
/** An Amazon message comes with the text Amazon puts around it (CS-6). */
export const AMAZON_MESSAGE_TEXT_MAX = 20_000;

/** The sales channels a buyer can come from. */
export const CHANNELS = ['amazon', 'ebay', 'website'] as const;

export const IngestRequest = z
  .object({
    workspace_id: uuid,
    kind: z.enum(RECORD_KINDS),
    channel_account_id: uuid.optional(),
    subject_type: z.enum(['order', 'conversation', 'feedback']),
    subject_id: z.string().min(1).max(200),
    /** Set by the caller from delivery or dispatch + pii_expiry_days (DEL-1); may come later. */
    delete_after: z.iso.datetime({ offset: true }).optional(),
    /**
     * When the order was placed, or the message or feedback written. ADR-068: a buyer named in an eBay deletion notice
     * by username alone is refused for orders placed before the notice; a later order under a
     * reused username belongs to someone else.
     */
    placed_at: z.iso.datetime({ offset: true }).optional(),
    /** The channel the buyer came from. The eBay deletion check covers eBay; absent means eBay. */
    channel: z.enum(CHANNELS).optional(),
    /** The channel's time of the update these fields came with (orders only). */
    source_updated_at: z.iso.datetime({ offset: true }).optional(),
    fields: z.record(z.string(), z.string().min(1).max(AMAZON_MESSAGE_TEXT_MAX)),
  })
  .strict()
  .superRefine((req, ctx) => {
    const allowed: readonly string[] = RECORD_FIELDS[req.kind];
    const names = Object.keys(req.fields);
    if (names.length === 0)
      ctx.addIssue({ code: 'custom', path: ['fields'], message: 'no fields' });
    for (const name of names) {
      if (!allowed.includes(name)) {
        ctx.addIssue({
          code: 'custom',
          path: ['fields', name],
          message: `not a ${req.kind} field`,
        });
      }
      const long = req.kind === 'amazon_message' && name === 'message_body';
      if (!long && (req.fields[name]?.length ?? 0) > FIELD_MAX) {
        ctx.addIssue({ code: 'custom', path: ['fields', name], message: 'too long' });
      }
    }
  });
export type IngestRequest = z.infer<typeof IngestRequest>;
export const IngestResponse = z.object({ pii_ref: uuid }).strict();
export type IngestResponse = z.infer<typeof IngestResponse>;

/**
 * The buyer block of an order's one record, corrected by the channel before dispatch. Same
 * pii_ref, same delete_after; it never makes a record. `changed` is false whenever nothing was
 * written: no live record, an older update, the same values, or a block that is no address.
 */
export const ReplaceRequest = z
  .object({
    workspace_id: uuid,
    pii_ref: uuid,
    channel: z.enum(CHANNELS).optional(),
    subject_id: z.string().min(1).max(200),
    placed_at: z.iso.datetime({ offset: true }).optional(),
    source_updated_at: z.iso.datetime({ offset: true }),
    fields: z.partialRecord(z.enum(RECORD_FIELDS.buyer_contact), fieldValue),
  })
  .strict();
export type ReplaceRequest = z.infer<typeof ReplaceRequest>;
export const ReplaceResponse = z.object({ changed: z.boolean() }).strict();
export type ReplaceResponse = z.infer<typeof ReplaceResponse>;

/**
 * Why an expiry moves (DEL-1): the order was dispatched or delivered, so the live copy goes
 * `pii_expiry_days` after that date; or the nightly sweep found a record no order points at
 * (FA-10), which then goes at the next hourly expiry run. Each change is journalled off-site
 * (ADR-068), so a restore re-applies it.
 */
/**
 * `void`: a label void undid a dispatch, so the date moves back (ADR-089 3). `activity`: something
 * was written in an eBay conversation, so all its messages go 30 days after that (CS-2).
 */
export const EXPIRY_REASONS = ['dispatch', 'delivery', 'orphan', 'void', 'activity'] as const;
export type ExpiryReason = (typeof EXPIRY_REASONS)[number];

export const ExpiryRequest = z
  .object({
    workspace_id: uuid,
    pii_refs: z.array(uuid).min(1).max(500),
    delete_after: z.iso.datetime({ offset: true }),
    reason: z.enum(EXPIRY_REASONS),
  })
  .strict();
export type ExpiryRequest = z.infer<typeof ExpiryRequest>;
export const ExpiryResponse = z.object({ updated: z.number().int().min(0) }).strict();
export type ExpiryResponse = z.infer<typeof ExpiryResponse>;

export const ReadFullRequest = z
  .object({
    workspace_id: uuid,
    pii_ref: uuid,
    purpose: z.enum(READ_PURPOSES),
    /** The signed-in user the read is for, when there is one (ORD-5: user, order, time). */
    actor_user_id: uuid.optional(),
  })
  .strict();
export type ReadFullRequest = z.infer<typeof ReadFullRequest>;
export const ReadFullResponse = z
  .object({
    pii_ref: uuid,
    kind: z.enum(RECORD_KINDS),
    subject_type: z.string(),
    subject_id: z.string(),
    fields: z.record(z.string(), z.string()),
  })
  .strict();
export type ReadFullResponse = z.infer<typeof ReadFullResponse>;

/** The most messages one read of a conversation opens. */
export const CONVERSATION_READ_MAX = 200;
/**
 * CS-1: the text of a conversation's messages, in one read for the inbox, logged once with how many
 * it opened (DP-7). A ref that is not a live message of that conversation is left out.
 */
export const ReadConversationRequest = z
  .object({
    workspace_id: uuid,
    conversation_id: z.string().min(1).max(200),
    pii_refs: z.array(uuid).min(1).max(CONVERSATION_READ_MAX),
    actor_user_id: uuid.optional(),
  })
  .strict();
export type ReadConversationRequest = z.infer<typeof ReadConversationRequest>;
export const ReadConversationResponse = z
  .object({
    messages: z.array(
      z
        .object({
          pii_ref: uuid,
          text: z.string(),
          /** CS-6: an Amazon email's subject, and the names of its files in their order. */
          subject: z.string().optional(),
          file_names: z.array(z.string()).optional(),
        })
        .strict(),
    ),
  })
  .strict();
export type ReadConversationResponse = z.infer<typeof ReadConversationResponse>;

export const MaskRequest = z
  .object({ workspace_id: uuid, pii_refs: z.array(uuid).min(1).max(200) })
  .strict();
export type MaskRequest = z.infer<typeof MaskRequest>;
export const MaskResponse = z
  .object({
    records: z.array(
      z.object({ pii_ref: uuid, fields: z.record(z.string(), z.string()) }).strict(),
    ),
  })
  .strict();
export type MaskResponse = z.infer<typeof MaskResponse>;

export const SearchRequest = z
  .object({
    workspace_id: uuid,
    purpose: z.enum(SEARCH_PURPOSES),
    actor_user_id: uuid.optional(),
    query: z
      .object({
        name: fieldValue.optional(),
        email: fieldValue.optional(),
        phone: fieldValue.optional(),
        postcode: fieldValue.optional(),
        buyer: fieldValue.optional(),
      })
      .strict()
      .refine((q) => Object.values(q).some((v) => v !== undefined), 'at least one identifier'),
  })
  .strict();
export type SearchRequest = z.infer<typeof SearchRequest>;
const Subject = z
  .object({
    pii_ref: uuid,
    kind: z.enum(RECORD_KINDS),
    subject_type: z.string(),
    subject_id: z.string(),
    channel_account_id: uuid.nullable(),
  })
  .strict();
/** truncated: more matched than one answer holds; an erasure must narrow the query and search again. */
export const SearchResponse = z
  .object({ matches: z.array(Subject), truncated: z.boolean() })
  .strict();
export type SearchResponse = z.infer<typeof SearchResponse>;

/**
 * AT-10 (FA-14): an eBay deletion notice names an eBay user, not a workspace. The vault checks
 * every workspace that holds PII for records of that user (the `buyer_exact` blind index, by user
 * ID or username) and answers the refs per workspace. Nothing is deleted here.
 *
 * A-001 (ADR-069): one answer holds at most 5,000 refs. `next` says where the next page starts
 * (workspace, then pii_ref order); the caller asks again with it as `cursor` until it is null, so
 * every record is found.
 */
export const EbayUserMatchCursor = z.object({ workspace_id: uuid, pii_ref: uuid }).strict();
export type EbayUserMatchCursor = z.infer<typeof EbayUserMatchCursor>;
export const EbayUserMatchRequest = z
  .object({
    user_id: z.string().min(1).max(200).optional(),
    username: z.string().min(1).max(200).optional(),
    /** The notice's eventDate; absent means now, and it never counts as later than now. */
    noticed_at: z.iso.datetime({ offset: true }).optional(),
    cursor: EbayUserMatchCursor.optional(),
  })
  .strict()
  .refine((r) => r.user_id !== undefined || r.username !== undefined, 'user_id or username');
export type EbayUserMatchRequest = z.infer<typeof EbayUserMatchRequest>;
export const EbayUserMatchResponse = z
  .object({
    workspaces: z.array(z.object({ workspace_id: uuid, matches: z.array(Subject) }).strict()),
    next: EbayUserMatchCursor.nullable(),
  })
  .strict();
export type EbayUserMatchResponse = z.infer<typeof EbayUserMatchResponse>;

/** The most records one match call compares (the vault takes 256 KB a request). */
export const MATCH_MAX = 5_000;
/** ORD-9 (C3.2): one call per recompute, with all the records it asks about. */
export const MatchRequest = z
  .object({
    workspace_id: uuid,
    channel_account_id: uuid,
    pii_refs: z.array(uuid).min(1).max(MATCH_MAX),
  })
  .strict();
export type MatchRequest = z.infer<typeof MatchRequest>;
/**
 * ORD-9, ADR-055: the subject IDs, of the records asked about, that share a buyer and delivery
 * address on that channel account; one list per buyer, two or more in each. Nothing else.
 */
export const MatchResponse = z.object({ groups: z.array(z.array(z.string()).min(2)) }).strict();
export type MatchResponse = z.infer<typeof MatchResponse>;

/**
 * CS-1: which of these records belong to the same eBay buyer as this one, on one account. It links a
 * conversation to its order: references in, references out, and never the name.
 */
export const SameBuyerRequest = z
  .object({
    workspace_id: uuid,
    channel_account_id: uuid,
    pii_ref: uuid,
    among: z.array(uuid).min(1).max(500),
  })
  .strict();
export type SameBuyerRequest = z.infer<typeof SameBuyerRequest>;
export const SameBuyerResponse = z.object({ pii_refs: z.array(uuid) }).strict();
export type SameBuyerResponse = z.infer<typeof SameBuyerResponse>;

/**
 * CS-6: which conversations of one Amazon account are with this buyer, the newest first. An email
 * names its buyer by address only, so this is how it finds its thread: an address in, the caller's
 * own conversation IDs out.
 */
export const SameSenderRequest = z
  .object({ workspace_id: uuid, channel_account_id: uuid, address: z.string().min(3).max(254) })
  .strict();
export type SameSenderRequest = z.infer<typeof SameSenderRequest>;
export const SameSenderResponse = z.object({ subject_ids: z.array(z.string()) }).strict();
export type SameSenderResponse = z.infer<typeof SameSenderResponse>;

// ---- Files a buyer sent (CS-6): the worker stores one once it is scanned, web hands it out --------

export const MESSAGE_FILE_MAX_BYTES = 10 * 1024 * 1024;
export const MessageFileStoreRequest = z
  .object({
    workspace_id: uuid,
    file_id: uuid,
    /** The message it came with: the file goes when that does. */
    pii_ref: uuid,
    content_base64: z.base64().min(4),
  })
  .strict();
export type MessageFileStoreRequest = z.infer<typeof MessageFileStoreRequest>;
export const MessageFileStoreResponse = z.object({ stored: z.boolean() }).strict();
export type MessageFileStoreResponse = z.infer<typeof MessageFileStoreResponse>;
export const MessageFileReadRequest = z
  .object({ workspace_id: uuid, file_id: uuid, pii_ref: uuid, actor_user_id: uuid })
  .strict();
export type MessageFileReadRequest = z.infer<typeof MessageFileReadRequest>;

/**
 * SEC-12 (T-0503): what the security alerts need from one workspace's vault logs, as counts and
 * IDs only: full reads per user since `read_full_since`, and canary reads since `canary_since`.
 */
export const SignalsRequest = z
  .object({ workspace_id: uuid, read_full_since: z.iso.datetime(), canary_since: z.iso.datetime() })
  .strict();
export type SignalsRequest = z.infer<typeof SignalsRequest>;

export const SignalsResponse = z
  .object({
    read_full: z.array(z.object({ actor_user_id: uuid, count: z.number().int().min(0) }).strict()),
    canary: z.array(
      z
        .object({
          id: z.string().regex(/^[1-9]\d{0,18}$/),
          at: z.iso.datetime({ offset: true }),
          caller: z.enum(['web', 'worker', 'deletion']),
          capability: z.enum(['read_full', 'mask']),
          actor_user_id: uuid.nullable(),
        })
        .strict(),
    ),
  })
  .strict();
export type SignalsResponse = z.infer<typeof SignalsResponse>;

export const ErrorBody = z.object({ error: z.string() }).strict();

/** DEL-1: the seven triggers of the one deletion service. */
export const DELETION_TRIGGERS = [
  'expiry',
  'cancellation',
  'erasure',
  'ebay_account_deletion',
  'amazon_revocation',
  'ebay_termination',
  'workspace_closure',
] as const;
export type DeletionTrigger = (typeof DELETION_TRIGGERS)[number];

/**
 * What a run deletes. IDs only, never PII (invariant 7a): an erasure or eBay deletion notice
 * resolves its identifiers to pii_refs with a logged search first (FA-14), then deletes by ref.
 */
export const DeletionScope = z.discriminatedUnion('type', [
  /** Every record of the workspace whose delete_after has passed (the hourly job). */
  z.object({ type: z.literal('expiry') }).strict(),
  /** Every record of these subjects (an order's cancellation). */
  z
    .object({
      type: z.literal('subjects'),
      subject_type: z.enum(['order', 'conversation', 'feedback']),
      subject_ids: z.array(z.string().min(1).max(200)).min(1).max(1000),
    })
    .strict(),
  /** These records (erasure and eBay account deletion, after a search). */
  z.object({ type: z.literal('refs'), pii_refs: z.array(uuid).min(1).max(5000) }).strict(),
  /** Every record of one channel account (Amazon revocation, eBay termination, closure). */
  z.object({ type: z.literal('channel_account'), channel_account_id: uuid }).strict(),
  /** Every record and key of the workspace (closure). */
  z.object({ type: z.literal('workspace') }).strict(),
]);
export type DeletionScope = z.infer<typeof DeletionScope>;

/** Which scope each trigger may use (DEL-1); anything else is refused before it runs. */
export const TRIGGER_SCOPES: Readonly<Record<DeletionTrigger, readonly DeletionScope['type'][]>> = {
  expiry: ['expiry'],
  cancellation: ['subjects'],
  erasure: ['refs'],
  ebay_account_deletion: ['refs'],
  amazon_revocation: ['channel_account'],
  ebay_termination: ['channel_account'],
  workspace_closure: ['workspace', 'channel_account'],
};

/** DEL-4: a feedback text cleared by hand in db-main, for the off-site journal. IDs only. */
export const FeedbackClearedRequest = z
  .object({ workspace_id: uuid, provider: z.enum(['amazon', 'ebay']), feedback_id: uuid })
  .strict();
export type FeedbackClearedRequest = z.infer<typeof FeedbackClearedRequest>;
export const FeedbackClearedResponse = z.object({ journalled: z.literal(true) }).strict();
export type FeedbackClearedResponse = z.infer<typeof FeedbackClearedResponse>;

export const DeleteRequest = z
  .object({
    workspace_id: uuid,
    /** The caller's run id: a retry with the same id reports what that run already deleted. */
    run_id: uuid,
    trigger: z.enum(DELETION_TRIGGERS),
    scope: DeletionScope,
  })
  .strict()
  .refine((r) => TRIGGER_SCOPES[r.trigger].includes(r.scope.type), {
    message: 'scope does not fit the trigger',
    path: ['scope'],
  });
export type DeleteRequest = z.infer<typeof DeleteRequest>;
export const DeleteResponse = z
  .object({
    run_id: uuid,
    /** Every record this run has deleted, this call and any earlier attempt: IDs only. */
    deleted: z.array(z.object({ pii_ref: uuid, channel_account_id: uuid.nullable() }).strict()),
    /** True when the scope had more than one batch: call again with the same run id. */
    more: z.boolean(),
    /** Rows removed by this call: 0 on a repeat (DEL-3: counts, never values). */
    counts: z
      .object({ records: z.number().int(), fields: z.number().int(), index: z.number().int() })
      .strict(),
  })
  .strict();
export type DeleteResponse = z.infer<typeof DeleteResponse>;

/**
 * The nightly orphan sweep (FA-10): order records older than `created_before`, IDs only, in
 * pii_ref order from `after`. The worker compares them with db-main's order references and queues
 * the ones no order points at for deletion.
 */
export const SubjectsRequest = z
  .object({
    workspace_id: uuid,
    subject_type: z.literal('order'),
    created_before: z.iso.datetime({ offset: true }),
    after: uuid.optional(),
    limit: z.number().int().min(1).max(5000).default(1000),
  })
  .strict();
export type SubjectsRequest = z.input<typeof SubjectsRequest>;
export const SubjectsResponse = z
  .object({
    records: z.array(z.object({ pii_ref: uuid, subject_id: z.string() }).strict()),
    next: uuid.nullable(),
  })
  .strict();
export type SubjectsResponse = z.infer<typeof SubjectsResponse>;

// ---- Label files (T-1201, invariant 11): the worker stores, web and worker print -------------

/** A label PDF, base64, at most 2 MB once decoded. */
const LABEL_BASE64_MAX = Math.ceil((2 * 1024 * 1024) / 3) * 4;

export const LabelStoreRequest = z
  .object({
    workspace_id: uuid,
    /** The db-main shipment. */
    label_id: uuid,
    /** The buyer records on the label: deleting any of them deletes the file (DEL-1). */
    pii_refs: z.array(uuid).min(1).max(20),
    pdf_base64: z
      .string()
      .min(8)
      .max(LABEL_BASE64_MAX)
      .regex(/^[A-Za-z0-9+/]+=*$/),
  })
  .strict();
export type LabelStoreRequest = z.infer<typeof LabelStoreRequest>;
export const LabelStoreResponse = z.object({ stored: z.boolean() }).strict();
export type LabelStoreResponse = z.infer<typeof LabelStoreResponse>;

/** SHP-2: up to 200 labels merged into one PDF, logged as reads for printing. */
export const LabelMergeRequest = z
  .object({
    workspace_id: uuid,
    label_ids: z.array(uuid).min(1).max(200),
    actor_user_id: uuid.optional(),
  })
  .strict();
export type LabelMergeRequest = z.infer<typeof LabelMergeRequest>;

export const LabelIdsRequest = z
  .object({ workspace_id: uuid, label_ids: z.array(uuid).min(1).max(200) })
  .strict();
export type LabelIdsRequest = z.infer<typeof LabelIdsRequest>;
export const LabelIdsResponse = z.object({ label_ids: z.array(uuid) }).strict();
export type LabelIdsResponse = z.infer<typeof LabelIdsResponse>;
