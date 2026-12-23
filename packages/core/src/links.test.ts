import { describe, expect, it } from 'vitest';
import { hasOtherLink } from './links.ts';

const own = ['https://www.shop.example.co.uk/omnibridge', 'https://parts.example.com'];

describe('links in a reply to an Amazon buyer (CS-6)', () => {
  it('[CS-6] a link to the seller’s own website may stay, and ordinary words are no link', () => {
    for (const text of [
      'It left today. You have it by Friday.',
      'See https://www.shop.example.co.uk/returns?id=4#top.',
      'See https://shop.example.co.uk, or http://help.shop.example.co.uk/a',
      'Our site is shop.example.co.uk/sizes (or www.parts.example.com).',
      'Write to help@shop.example.co.uk',
      'It is 2.5 kg, part no.7, e.g. the invoice.pdf you sent. Order 202-1234567-7654321',
      'It left yesterday.To be safe, wait until Friday.It is on its way',
      'a.b.c...d',
    ])
      expect([text, hasOtherLink(text, own)]).toEqual([text, false]);
  });

  it.each([
    'https://other.example.com',
    'Look here:http://other.example.com/a',
    'HTTPS://OTHER.EXAMPLE.COM',
    'www.anything.example',
    'other-shop.com',
    'bit.ly/3abc',
    'wa.me/447700900000',
    'https://shop.example.co.uk.evil.example/x',
    'https://notshop.example.co.uk',
    'https://shop.example.co.uk@evil.example/x',
    'https://user:pw@shop.example.co.uk/',
    'https://shop.example.co.uk/go?to=other-shop.com',
    'https://127.0.0.1/x',
    'https://',
    'ftp://shop.example.co.uk/a',
    'javascript://shop.example.co.uk/%0aalert(1)',
    'me@other-shop.com',
  ])('[CS-6] %s is a link to somewhere else', (link) => {
    expect(hasOtherLink(`Hello, ${link} thanks`, own)).toBe(true);
  });

  it('[CS-6] with no website of the seller’s, every link is somewhere else', () => {
    expect(hasOtherLink('See https://shop.example.co.uk', [])).toBe(true);
    expect(hasOtherLink('Thank you', [])).toBe(false);
  });
});
