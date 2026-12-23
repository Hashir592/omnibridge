import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';

/** One email the mock took, as it came over the wire. */
export interface MockSentMail {
  from: string;
  to: string[];
  raw: string;
}

/**
 * The sending side of the Amazon messages mailbox: as much of SMTP as the worker uses. The password
 * `wrong` is refused, `down` closes every connection, `answer` is what it says to a whole email in
 * place of taking it, and `silent` takes the email and closes without a word.
 */
export class MockOutbox {
  down = false;
  silent = false;
  answer: string | undefined;
  /** What it says to a recipient in place of accepting it. */
  recipient: string | undefined;
  readonly sent: MockSentMail[] = [];
  /** Each email taken, for a mock that delivers what comes back to its own mailbox. */
  onSent: ((mail: MockSentMail) => void) | undefined;
  #server: Server | undefined;
  readonly #open = new Set<Socket>();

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
    const say = (text: string) => socket.write(`${text}\r\n`);
    let rest = '';
    let from = '';
    let to: string[] = [];
    let data = false;
    const command = (line: string) => {
      const verb = line.slice(0, 4).toUpperCase();
      const address = /<([^>]*)>/.exec(line)?.[1] ?? '';
      switch (verb) {
        case 'EHLO':
        case 'HELO':
          say('250-mock mailbox');
          say('250 AUTH PLAIN');
          return;
        case 'AUTH': {
          const [, , password] = Buffer.from(line.split(' ')[2] ?? '', 'base64')
            .toString('utf8')
            .split('\0');
          say(password === 'wrong' ? '535 Authentication Failed' : '235 Authentication Successful');
          return;
        }
        case 'MAIL':
          from = address;
          to = [];
          say('250 Sender OK');
          return;
        case 'RCPT':
          if (this.recipient === undefined) to.push(address);
          say(this.recipient ?? '250 Recipient OK');
          return;
        case 'DATA':
          data = true;
          say('354 Ok Send data');
          return;
        case 'QUIT':
          say('221 Bye');
          socket.end();
          return;
        default:
          say(`500 ${verb} is not in the mock`);
      }
    };
    say('220 mock mailbox ESMTP');
    socket.on('data', (chunk) => {
      rest += chunk.toString('utf8');
      for (;;) {
        if (data) {
          const end = rest.indexOf('\r\n.\r\n');
          if (end < 0) return;
          const mail = { from, to, raw: rest.slice(0, end).replace(/^\.\./gm, '.') };
          rest = rest.slice(end + 5);
          data = false;
          if (this.answer === undefined) {
            this.sent.push(mail);
            this.onSent?.(mail);
          }
          if (this.silent) {
            socket.destroy();
            return;
          }
          say(this.answer ?? '250 Message received');
          continue;
        }
        const end = rest.indexOf('\r\n');
        if (end < 0) return;
        const line = rest.slice(0, end);
        rest = rest.slice(end + 2);
        command(line);
      }
    });
  }
}
