import { TRACKING_RETRY } from '@omnibridge/provider-kit';
import { describe, expect, it } from 'vitest';
import { outboundOperations } from './outbound.ts';

const unused = () => Promise.reject(new Error('no adapter in this test'));

describe('the worker outbound operations (TRK-2)', () => {
  it('[TRK-2][WEB-5] both tracking pushes retry on TRK-2’s schedule; the website one keeps its alert', () => {
    const ops = outboundOperations({ ebay: unused, website: unused });
    expect(ops['ebay.shipping_fulfilment']?.retry).toBe(TRACKING_RETRY);
    expect(ops['website.shipment']?.retry).toBe(TRACKING_RETRY);
    expect(ops['website.shipment']?.deadLetterAlert).toBe('website.delivery_failed');
    // A stock push keeps WEB-5's own day of retries.
    expect(ops['website.stock_push']?.retry).not.toBe(TRACKING_RETRY);
  });
});
