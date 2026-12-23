import { randomUUID } from 'node:crypto';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';

/** An email as Amazon's relay would send it, through Zoho; every part can be made wrong. */
export interface MockRelayEmail {
  /** The inbound address it went to. */
  to: string;
  /** Zoho's own line about where it went, when it is not `to`. */
  deliveredTo?: string;
  /** What the sender wrote in To, when it is not `to`. */
  toLine?: string;
  from?: string;
  subject?: string;
  text?: string;
  html?: string;
  messageId?: string;
  files?: { name: string; contentType?: string; content: Buffer }[];
  /** Zoho's own line about the signature; empty for none. */
  authentication?: string;
  /** Header lines the sender put in, below Zoho's. */
  senderHeaders?: string[];
}

export const MOCK_BUYER = 'piimark-k3jx94@marketplace.amazon.co.uk';
export const GOOD_SIGNATURE =
  'mx.zohomail.eu; dkim=pass header.i=@marketplace.amazon.co.uk; ' +
  'spf=pass (zohomail.eu: domain of relay@bounces.amazon.co.uk designates 192.0.2.10 as permitted sender) ' +
  'smtp.mailfrom=relay@bounces.amazon.co.uk';

/** The email as bytes, as the mailbox holds it. */
export function relayEmail(mail: MockRelayEmail): Buffer {
  const boundary = `mock-${randomUUID()}`;
  const signature = mail.authentication ?? GOOD_SIGNATURE;
  const base64 = (b: Buffer) => b.toString('base64').replace(/.{76}/g, '$&\r\n');
  const parts = [
    ...(mail.text === undefined && mail.html !== undefined
      ? []
      : [
          [
            'Content-Type: text/plain; charset=utf-8',
            'Content-Transfer-Encoding: base64',
            '',
            base64(Buffer.from(mail.text ?? 'PIIMARK-Where is my parcel?', 'utf8')),
          ].join('\r\n'),
        ]),
    ...(mail.html === undefined
      ? []
      : [`Content-Type: text/html; charset=utf-8\r\n\r\n${mail.html}`]),
    ...(mail.files ?? []).map((f) =>
      [
        `Content-Type: ${f.contentType ?? 'application/octet-stream'}`,
        `Content-Disposition: attachment; filename="${f.name}"`,
        'Content-Transfer-Encoding: base64',
        '',
        base64(f.content),
      ].join('\r\n'),
    ),
  ];
  return Buffer.from(
    [
      `Delivered-To: ${mail.deliveredTo ?? mail.to}`,
      ...(signature === '' ? [] : [`Authentication-Results: ${signature}`]),
      'Received: from relay.amazon.example by mx.zohomail.eu with ESMTPS; Mon, 1 Dec 2026 09:00:00 +0000',
      ...(mail.senderHeaders ?? []),
      `Message-ID: ${mail.messageId ?? `<${randomUUID()}@relay.amazon.example>`}`,
      `From: ${mail.from ?? `PIIMARK-Kim <${MOCK_BUYER}>`}`,
      `To: ${mail.toLine ?? mail.to}`,
      `Subject: ${mail.subject ?? 'PIIMARK-Question from an Amazon customer'}`,
      'MIME-Version: 1.0',
      `Content-Type: multipart/mixed; boundary="${boundary}"`,
      '',
      ...parts.map((p) => `--${boundary}\r\n${p}`),
      `--${boundary}--`,
      '',
    ].join('\r\n'),
    'utf8',
  );
}

const MONTHS = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');
const two = (n: number) => String(n).padStart(2, '0');
const imapDate = (d: Date) =>
  `${two(d.getUTCDate())}-${MONTHS[d.getUTCMonth()] ?? ''}-${String(d.getUTCFullYear())} ` +
  `${two(d.getUTCHours())}:${two(d.getUTCMinutes())}:${two(d.getUTCSeconds())} +0000`;

/**
 * The Amazon messages mailbox: one inbox over IMAP4rev1, as much of it as the worker uses. The
 * password `wrong` is refused, `refuses` names commands it says no to, and `down` closes every connection, as a mail server that is away.
 */
export class MockMailbox {
  down = false;
  /** The commands it answers NO to, as a read-only or a troubled mailbox does. */
  readonly refuses = new Set<'SEARCH' | 'STORE' | 'EXPUNGE'>();
  readonly #mails = new Map<number, { raw: Buffer; at: Date; flags: Set<string> }>();
  #next = 1;
  #server: Server | undefined;
  readonly #open = new Set<Socket>();

  /** Puts an email in the inbox and answers its UID. */
  deliver(raw: Buffer, at = new Date()): number {
    const uid = this.#next++;
    this.#mails.set(uid, { raw, at, flags: new Set() });
    return uid;
  }

  /** The UIDs still in the inbox. */
  get uids(): number[] {
    return [...this.#mails.keys()];
  }

  /** The flags an email has, as the server keeps them between connections. */
  flags(uid: number): string[] {
    return [...(this.#mails.get(uid)?.flags ?? [])].sort();
  }

  /** Somebody opens the mailbox by hand and flags an email. */
  flag(uid: number, flag: string): void {
    this.#mails.get(uid)?.flags.add(flag);
  }

  clear(): void {
    this.#mails.clear();
  }

  async listen(port = 0, host = '127.0.0.1'): Promise<number> {
    const server = createServer((socket) => {
      this.#serve(socket);
    });
    this.#server = server;
    await new Promise<void>((resolve) => server.listen(port, host, resolve));
    return (server.address() as AddressInfo).port;
  }

  async close(): Promise<void> {
    for (const s of this.#open) s.destroy();
    await new Promise<void>((resolve) => {
      if (this.#server === undefined) resolve();
      else
        this.#server.close(() => {
          resolve();
        });
    });
  }

  #serve(socket: Socket): void {
    if (this.down) {
      socket.destroy();
      return;
    }
    this.#open.add(socket);
    socket.on('close', () => this.#open.delete(socket));
    socket.on('error', () => undefined);
    let rest = '';
    socket.write('* OK [CAPABILITY IMAP4rev1 UIDPLUS] mock mailbox\r\n');
    socket.on('data', (chunk) => {
      rest += chunk.toString('latin1');
      for (let end = rest.indexOf('\r\n'); end >= 0; end = rest.indexOf('\r\n')) {
        const line = rest.slice(0, end);
        rest = rest.slice(end + 2);
        this.#answer(socket, line);
      }
    });
  }

  #answer(socket: Socket, line: string): void {
    const [tag = '*', first = '', ...more] = line.split(' ');
    const uid = first.toUpperCase() === 'UID';
    const command = (uid ? (more[0] ?? '') : first).toUpperCase();
    const args = (uid ? more.slice(1) : more).join(' ');
    const say = (text: string) => socket.write(`${text}\r\n`);
    const ok = () => say(`${tag} OK done`);
    const all = [...this.#mails.entries()];
    if ([...this.refuses].some((c) => c === command)) {
      say(`${tag} NO [NOPERM] PIIMARK-refused`);
      return;
    }
    switch (command) {
      case 'CAPABILITY':
        say('* CAPABILITY IMAP4rev1 UIDPLUS');
        ok();
        return;
      case 'LOGIN':
        if (/"?wrong"?$/.test(args)) say(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials`);
        else ok();
        return;
      case 'LIST':
      case 'LSUB':
        say(`* ${command} (\\HasNoChildren) "/" "INBOX"`);
        ok();
        return;
      case 'SELECT':
        say(`* ${String(all.length)} EXISTS`);
        say('* 0 RECENT');
        say('* FLAGS (\\Seen \\Answered \\Flagged \\Deleted)');
        say('* OK [PERMANENTFLAGS (\\Seen \\Answered \\Flagged \\Deleted)] flags');
        say('* OK [UIDVALIDITY 1] uids');
        say(`* OK [UIDNEXT ${String(this.#next)}] next`);
        say(`${tag} OK [READ-WRITE] selected`);
        return;
      case 'SEARCH':
        say(`* SEARCH ${all.map(([n]) => String(n)).join(' ')}`.trimEnd());
        ok();
        return;
      case 'FETCH': {
        const [set = '', ...what] = args.split(' ');
        const wanted = new Set(set.split(',').map(Number));
        const part = /BODY(?:\.PEEK)?\[\]<(\d+)\.(\d+)>/i.exec(what.join(' '));
        all.forEach(([n, mail], i) => {
          if (!wanted.has(n)) return;
          const head = `* ${String(i + 1)} FETCH (UID ${String(n)} INTERNALDATE "${imapDate(mail.at)}" FLAGS (${[...mail.flags].join(' ')})`;
          if (part === null) {
            say(`${head})`);
            return;
          }
          const from = Number(part[1]);
          const body = mail.raw.subarray(from, from + Number(part[2]));
          socket.write(`${head} BODY[]<${String(from)}> {${String(body.length)}}\r\n`);
          socket.write(body);
          say(')');
        });
        ok();
        return;
      }
      case 'STORE': {
        const [set = '', how = '', ...rest] = args.split(' ');
        const flags = rest.join(' ').replace(/[()]/g, '').split(' ');
        for (const n of set.split(',').map(Number)) {
          const mail = this.#mails.get(n);
          for (const f of flags) {
            if (how.startsWith('-')) mail?.flags.delete(f);
            else mail?.flags.add(f);
          }
        }
        ok();
        return;
      }
      case 'EXPUNGE':
        for (const [n, mail] of all) {
          if (!mail.flags.has('\\Deleted')) continue;
          const at = [...this.#mails.keys()].indexOf(n);
          this.#mails.delete(n);
          say(`* ${String(at + 1)} EXPUNGE`);
        }
        ok();
        return;
      case 'LOGOUT':
        say('* BYE');
        ok();
        socket.end();
        return;
      case 'NOOP':
      case 'CLOSE':
      case 'UNSELECT':
        ok();
        return;
      default:
        say(`${tag} BAD ${command} is not in the mock`);
    }
  }
}
