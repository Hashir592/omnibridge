import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { crc32 } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { zipSize, zipStream, type ZipEntry } from './zip.ts';

const file = (name: string, body: Buffer, sizeBytes = body.length): ZipEntry => ({
  name,
  sizeBytes,
  day: '2026-08-31',
  read: () => Promise.resolve(Readable.from([body.subarray(0, 3), body.subarray(3)])),
});

/** Reads a ZIP the way an unpacker does: from the end, through the directory, to each file. */
function unzip(zip: Buffer): { name: string; body: Buffer; day: number }[] {
  const end = zip.length - 22;
  expect(zip.readUInt32LE(end)).toBe(0x06054b50);
  let at = zip.readUInt32LE(end + 16);
  expect(at + zip.readUInt32LE(end + 12)).toBe(end);
  return Array.from({ length: zip.readUInt16LE(end + 10) }, () => {
    expect(zip.readUInt32LE(at)).toBe(0x02014b50);
    const [crc, stored, size] = [16, 20, 24].map((o) => zip.readUInt32LE(at + o));
    const nameLength = zip.readUInt16LE(at + 28);
    const name = zip.toString('ascii', at + 46, at + 46 + nameLength);
    const local = zip.readUInt32LE(at + 42);
    expect(zip.readUInt32LE(local)).toBe(0x04034b50);
    // Version to name length: the same in both headers.
    expect(zip.subarray(local + 4, local + 28)).toEqual(zip.subarray(at + 6, at + 30));
    expect(zip.toString('ascii', local + 30, local + 30 + nameLength)).toBe(name);
    const start = local + 30 + nameLength;
    const body = zip.subarray(start, start + (size ?? 0));
    expect([stored, crc32(body)]).toEqual([size, crc]);
    const day = zip.readUInt16LE(at + 14);
    at += 46 + nameLength;
    return { name, body, day };
  });
}

describe('zipStream', () => {
  it('[XP-1] holds every file as it is, and its size is known ahead', async () => {
    const files = [
      file('2026-08-31_paper-co_1.pdf', Buffer.from('%PDF-1.7 one')),
      file('2026-08-31_paper-co_2.png', Buffer.alloc(70_000, 7)),
      file('empty.pdf', Buffer.alloc(0)),
    ];
    const zip = await buffer(zipStream(files));
    expect(zip.length).toBe(zipSize(files));
    const read = unzip(zip);
    expect(read.map((f) => [f.name, f.body.length])).toEqual(
      files.map((f) => [f.name, f.sizeBytes]),
    );
    expect(read[0]?.body.toString()).toBe('%PDF-1.7 one');
    expect(read[0]?.day).toBe(((2026 - 1980) << 9) | (8 << 5) | 31);
  });

  it('[XP-1] stops when a file is not the size it should be, and reads one at a time', async () => {
    let opened = 0;
    const counted = (f: ZipEntry): ZipEntry => ({
      ...f,
      read: () => {
        opened += 1;
        return f.read();
      },
    });
    const files = [
      file('a.pdf', Buffer.from('12345')),
      file('b.pdf', Buffer.from('12345'), 6),
      file('c.pdf', Buffer.from('12345')),
    ].map(counted);
    await expect(buffer(zipStream(files))).rejects.toThrow('not the size');
    expect(opened).toBe(2);
  });
});
