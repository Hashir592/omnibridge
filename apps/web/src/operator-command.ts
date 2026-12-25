import { parseArgs } from 'node:util';
import { OperatorRefused, type OperatorAccounts, type OperatorLink } from '@omnibridge/db';
import { z } from 'zod';

/**
 * The operator command (T-2203: PLAT-1, ADR-107), run by hand on the server as its own one-off
 * container; no route reaches it. It makes the first operator of an empty database, gives an
 * operator a new link, and takes the console away from somebody who leaves. And, when Amazon asks for
 * it, it ends every Amazon Ads account of the platform (ADR-116 8, docs/ops/runbooks/amazon-ads.md).
 *
 * The link it prints is a way into the console. It goes to the terminal of whoever runs the
 * command and nowhere else: never through the logger, and the container keeps no log of its own.
 */
export interface OperatorCommandDeps {
  accounts: Pick<OperatorAccounts, 'add' | 'newLink' | 'remove'>;
  endAllAds(at: Date): Promise<number>;
  /** The app's address, https://app.example: the link points at it. */
  appOrigin: string;
  now: () => Date;
  print: (line: string) => void;
}

const USAGE = [
  'How to use it:',
  '  operator add --email <email> --name <name>     a new operator, and their first link',
  '  operator new-link --email <email>              a new link for an operator',
  '      --reset-two-step                           also clears a lost phone and the old password',
  '  operator remove --email <email>                takes the console away and signs them out',
  '  operator ads-delete-all --yes                  deletes all Amazon Ads data, for good',
].join('\n');

const REFUSED = {
  normal_user:
    'Refused: this email already has an ordinary sign-in. Use another address for the operator.',
  already_operator: 'Refused: this person is an operator already. For a new link, use new-link.',
  not_operator: 'Refused: no operator has this email.',
} as const;

const Email = z.string().trim().toLowerCase().pipe(z.email().max(254));
const Name = z.string().trim().min(1).max(200);

/** Resolves with the exit code: 0 done, 1 refused, 2 when the words are wrong. */
export async function operatorCommand(
  argv: readonly string[],
  deps: OperatorCommandDeps,
): Promise<number> {
  const asked = read(argv);
  if (asked === undefined) {
    deps.print(USAGE);
    return 2;
  }
  const { accounts, print } = deps;
  const now = deps.now();
  if (asked.verb === 'ads-delete-all') {
    const ended = await deps.endAllAds(now);
    print(`Amazon Ads accounts ended: ${String(ended)}. Nothing more is read from Amazon.`);
    print('Their data is deleted within the next hour. Check it as the runbook says.');
    return 0;
  }
  try {
    switch (asked.verb) {
      case 'add': {
        const link = await accounts.add({ email: asked.email, name: asked.name }, now);
        print(`${asked.email} is now an operator.`);
        printLink(link, deps);
        return 0;
      }
      case 'new-link': {
        const link = await accounts.newLink(
          { email: asked.email, resetSignIn: asked.resetSignIn },
          now,
        );
        if (asked.resetSignIn) {
          print('Their two-step sign-in and old password are cleared, and they are signed out.');
        }
        printLink(link, deps);
        return 0;
      }
      case 'remove': {
        const { sessions } = await accounts.remove({ email: asked.email }, now);
        print(`${asked.email} is no longer an operator. Sign-ins ended: ${String(sessions)}.`);
        return 0;
      }
    }
  } catch (err) {
    if (!(err instanceof OperatorRefused)) throw err;
    print(REFUSED[err.code]);
    return 1;
  }
}

function printLink(link: OperatorLink, { appOrigin, now, print }: OperatorCommandDeps): void {
  const url = new URL('/reset-password', appOrigin);
  url.searchParams.set('token', link.token);
  const minutes = Math.round((link.expiresAt.getTime() - now().getTime()) / 60_000);
  print(`Link to set a password. It works once, for ${String(minutes)} minutes:`);
  print(url.href);
  print('Give it only to this person. Older links have stopped working.');
}

type Asked =
  | { verb: 'add'; email: string; name: string }
  | { verb: 'new-link'; email: string; resetSignIn: boolean }
  | { verb: 'remove'; email: string }
  | { verb: 'ads-delete-all' };

/** The words typed; undefined unless they are exactly what one of the commands takes. */
function read(argv: readonly string[]): Asked | undefined {
  const [verb, ...rest] = argv;
  if (verb === 'ads-delete-all') return rest.join(' ') === '--yes' ? { verb } : undefined;
  const values = words(rest);
  const email = Email.safeParse(values?.email);
  if (values === undefined || !email.success) return undefined;
  const { name, 'reset-two-step': resetSignIn } = values;
  if (verb === 'add' && resetSignIn === undefined) {
    const who = Name.safeParse(name);
    return who.success ? { verb, email: email.data, name: who.data } : undefined;
  }
  if (name !== undefined) return undefined;
  if (verb === 'new-link') {
    return { verb, email: email.data, resetSignIn: resetSignIn === true };
  }
  return verb === 'remove' && resetSignIn === undefined ? { verb, email: email.data } : undefined;
}

function words(args: string[]) {
  try {
    return parseArgs({
      args,
      options: {
        email: { type: 'string' },
        name: { type: 'string' },
        'reset-two-step': { type: 'boolean' },
      },
    }).values;
  } catch {
    return undefined;
  }
}
