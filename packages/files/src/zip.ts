import { Readable } from 'node:stream';
import { crc32 } from 'node:zlib';

/*
 * A ZIP of files as they are (XP-1): PDFs and pictures do not get smaller, so nothing is
 * compressed. The size is known before the first byte, and only one file is in memory at a time.
 */

export interface ZipEntry {
  /** Plain ASCII, no folder; each name once. */
  name: string;
  sizeBytes: number;
  /** YYYY-MM-DD, 1980 or later: the file's date in the ZIP. */
  day: string;
  read: () => Promise<Readable>;
}

/** What the format's own count holds without its 64-bit extension. */
export const ZIP_MAX_FILES = 65_535;

const LOCAL_BYTES = 30;
const CENTRAL_BYTES = 46;
const END_BYTES = 22;
/** 1.0: a stored file. */
const VERSION = 10;

/** The size of the whole ZIP. */
export function zipSize(entries: readonly Pick<ZipEntry, 'name' | 'sizeBytes'>[]): number {
  return entries.reduce(
    (sum, e) => sum + LOCAL_BYTES + CENTRAL_BYTES + 2 * e.name.length + e.sizeBytes,
    END_BYTES,
  );
}

function dosDay(day: string): number {
  const [y = 1980, m = 1, d = 1] = day.split('-').map(Number);
  return ((y - 1980) << 9) | (m << 5) | d;
}

/** What the local and the central header have in common, from the version to the name's length. */
function common(e: ZipEntry, crc: number): Buffer {
  const b = Buffer.alloc(24);
  b.writeUInt16LE(VERSION, 0);
  // Flags, method 0 (stored) and the time stay 0.
  b.writeUInt16LE(dosDay(e.day), 8);
  b.writeUInt32LE(crc, 10);
  b.writeUInt32LE(e.sizeBytes, 14);
  b.writeUInt32LE(e.sizeBytes, 18);
  b.writeUInt16LE(e.name.length, 22);
  return b;
}

const signature = (last: number, then: number) => Buffer.from([0x50, 0x4b, last, then]);

async function* parts(entries: readonly ZipEntry[]): AsyncGenerator<Buffer> {
  const central: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const chunks: Buffer[] = [];
    for await (const chunk of await e.read()) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks);
    // The headers and the length sent ahead say another size: stop, never a broken ZIP that looks whole.
    if (body.length !== e.sizeBytes) throw new Error('A file is not the size it was stored with');
    const name = Buffer.from(e.name, 'ascii');
    const head = common(e, crc32(body));
    const local = Buffer.concat([signature(3, 4), head, Buffer.alloc(2), name]);
    const place = Buffer.alloc(16);
    place.writeUInt32LE(offset, 12);
    central.push(Buffer.concat([signature(1, 2), Buffer.from([VERSION, 0]), head, place, name]));
    offset += local.length + body.length;
    yield local;
    yield body;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(END_BYTES - 4);
  end.writeUInt16LE(entries.length, 4);
  end.writeUInt16LE(entries.length, 6);
  end.writeUInt32LE(directory.length, 8);
  end.writeUInt32LE(offset, 12);
  yield directory;
  yield Buffer.concat([signature(5, 6), end]);
}

export function zipStream(entries: readonly ZipEntry[]): Readable {
  if (entries.length > ZIP_MAX_FILES) throw new RangeError('Too many files for one ZIP');
  return Readable.from(parts(entries), { objectMode: false });
}
