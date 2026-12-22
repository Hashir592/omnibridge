import type { Keyring } from '@omnibridge/crypto';
import {
  AuthStore,
  MemberAccessRepository,
  MembershipRepository,
  OperatorRefused,
  Tenancy,
  UserRepository,
  type Access,
  type MainDbHandle,
  type OperatorAccounts,
} from '@omnibridge/db';
import type { Passwords } from './passwords.ts';
import { PlatformKeys, totpAad } from './platform-keys.ts';
import { base32, recoveryCodeHmac, totpStep } from './totp.ts';

/**
 * DEV ONLY. The demo sign-in for localhost and the e2e test (T-0203, ADR-050). Every value is
 * synthetic and published here on purpose: it exists only in dev and test databases, because the
 * seed refuses to run anywhere else (seed-dev.ts). Never reuse any of it.
 */
export const DEV_ONLY_DEMO_USER = {
  id: '5eed0000-0000-4000-8000-0000000000d1',
  email: 'demo.admin@example.test',
  name: 'Demo Admin',
  /** DEV ONLY password. */
  password: 'DEV ONLY lantern harbour 2026',
  /** DEV ONLY TOTP secret: 20 bytes, as an authenticator app takes it in base32. */
  totpSecret: Buffer.from('DEV-ONLY-TOTP-SECRET', 'utf8'),
  /** DEV ONLY recovery codes. */
  recoveryCodes: [
    'DEVA-ONLY-AAAA-AAAA',
    'DEVB-ONLY-BBBB-BBBB',
    'DEVC-ONLY-CCCC-CCCC',
    'DEVD-ONLY-DDDD-DDDD',
    'DEVE-ONLY-EEEE-EEEE',
    'DEVF-ONLY-FFFF-FFFF',
    'DEVG-ONLY-GGGG-GGGG',
    'DEVH-ONLY-HHHH-HHHH',
    'DEVI-ONLY-IIII-IIII',
    'DEVJ-ONLY-JJJJ-JJJJ',
  ],
} as const;

/**
 * DEV ONLY. A child user beside the demo admin (T-0323): some tabs and two of the three launch
 * companies, so localhost and the e2e test show what a child sees. Home is ticked although it is
 * not built, because a ticked tab that is not built must not show. Synthetic, like the admin.
 */
export const DEV_ONLY_DEMO_CHILD = {
  id: '5eed0000-0000-4000-8000-0000000000d2',
  email: 'demo.child@example.test',
  name: 'Demo Child',
  /** DEV ONLY password. */
  password: 'DEV ONLY lantern harbour 2026',
  /** DEV ONLY TOTP secret. */
  totpSecret: Buffer.from('DEV-ONLY-TOTP-CHILD!', 'utf8'),
  /** DEV ONLY recovery codes. */
  recoveryCodes: [
    'DEVA-KIDS-AAAA-AAAA',
    'DEVB-KIDS-BBBB-BBBB',
    'DEVC-KIDS-CCCC-CCCC',
    'DEVD-KIDS-DDDD-DDDD',
    'DEVE-KIDS-EEEE-EEEE',
    'DEVF-KIDS-FFFF-FFFF',
    'DEVG-KIDS-GGGG-GGGG',
    'DEVH-KIDS-HHHH-HHHH',
    'DEVJ-KIDS-JJJJ-JJJJ',
    'DEVK-KIDS-KKKK-KKKK',
  ],
  access: {
    role: 'member',
    tabs: ['home', 'orders', 'stock-catalogue', 'finance'],
    companyIds: ['5eed0000-0000-4000-8000-0000000000c1', '5eed0000-0000-4000-8000-0000000000c2'],
  },
} as const;

/**
 * DEV ONLY. A platform operator with no workspace (T-2203): the console is all their sign-in
 * opens, as for a real one. Synthetic, like the admin.
 */
export const DEV_ONLY_DEMO_OPERATOR = {
  email: 'demo.operator@example.test',
  name: 'Demo Operator',
  /** DEV ONLY password. */
  password: 'DEV ONLY lantern harbour 2026',
  /** DEV ONLY TOTP secret. */
  totpSecret: Buffer.from('DEV-ONLY-TOTP-OPERAT', 'utf8'),
  /** DEV ONLY recovery codes. */
  recoveryCodes: [
    'DEVA-OPER-AAAA-AAAA',
    'DEVB-OPER-BBBB-BBBB',
    'DEVC-OPER-CCCC-CCCC',
    'DEVD-OPER-DDDD-DDDD',
    'DEVE-OPER-EEEE-EEEE',
    'DEVF-OPER-FFFF-FFFF',
    'DEVG-OPER-GGGG-GGGG',
    'DEVH-OPER-HHHH-HHHH',
    'DEVJ-OPER-JJJJ-JJJJ',
    'DEVK-OPER-KKKK-KKKK',
  ],
} as const;

interface DemoUser {
  readonly id: string;
  readonly email: string;
  readonly name: string;
  readonly password: string;
  readonly totpSecret: Buffer;
  readonly recoveryCodes: readonly string[];
  /** A child's ticks; left out for the admin, who sees everything (PERM-2). */
  readonly access?: Access;
}

/** The seed refuses to run unless OB_ENV is dev or test (S1, ADR-050). */
export function refuseOutsideDev(env: Readonly<Record<string, string | undefined>>): void {
  if (env.OB_ENV !== 'dev' && env.OB_ENV !== 'test') {
    throw new Error('The dev seed runs only with OB_ENV=dev or OB_ENV=test');
  }
}

/** The DEV ONLY TOTP secret as typed into an authenticator app. */
export const DEV_ONLY_TOTP_BASE32 = base32(DEV_ONLY_DEMO_USER.totpSecret);

/**
 * Adds a DEV ONLY demo user to a workspace, the admin unless another is named, with a password and
 * confirmed MFA. Running it again changes nothing.
 */
export async function seedDemoUser(deps: {
  db: MainDbHandle['db'];
  workspaceId: string;
  keyring: Keyring;
  hmacKey: Buffer;
  passwords: Passwords;
  now?: Date;
  user?: DemoUser;
}): Promise<{ created: boolean }> {
  const store = new AuthStore(deps.db);
  const demo: DemoUser = deps.user ?? DEV_ONLY_DEMO_USER;
  // Read through auth_user, not the sign-in lookup: ob_ops never sees a password hash (ADR-051).
  if ((await store.user(demo.id))?.passwordSetAt != null) return { created: false };
  const now = deps.now ?? new Date();
  await new Tenancy(deps.db).run(
    { workspaceId: deps.workspaceId, companyIds: [], userId: demo.id },
    async (ctx) => {
      if ((await new UserRepository(deps.db).get(ctx, demo.id)) === undefined) {
        await new UserRepository(deps.db).create(ctx, {
          id: demo.id,
          email: demo.email,
          name: demo.name,
        });
      }
      if ((await new MembershipRepository(deps.db).roleOf(ctx)) === undefined) {
        await new MembershipRepository(deps.db).add(ctx, {
          userId: demo.id,
          role: demo.access?.role ?? 'admin',
        });
      }
    },
  );
  const { access } = demo;
  if (access !== undefined) {
    // In the workspace context: the ticked companies must be visible to the write.
    await new Tenancy(deps.db).runWorkspace({ workspaceId: deps.workspaceId }, (ctx) =>
      new MemberAccessRepository(deps.db).set(ctx, demo.id, access),
    );
  }
  await setSignIn(deps, demo, now);
  return { created: true };
}

/**
 * Adds the DEV ONLY operator, the way the operator command does (T-2203): `operators` is the
 * owner's login, which only the dev stack gives the seed. Then their password and confirmed MFA.
 * Running it again changes nothing.
 */
export async function seedDemoOperator(deps: {
  db: MainDbHandle['db'];
  operators: Pick<OperatorAccounts, 'add'>;
  keyring: Keyring;
  hmacKey: Buffer;
  passwords: Passwords;
  now?: Date;
}): Promise<{ created: boolean }> {
  const { email, name } = DEV_ONLY_DEMO_OPERATOR;
  const now = deps.now ?? new Date();
  try {
    const { userId } = await deps.operators.add({ email, name }, now);
    await setSignIn(deps, { ...DEV_ONLY_DEMO_OPERATOR, id: userId }, now);
    return { created: true };
  } catch (err) {
    if (err instanceof OperatorRefused && err.code === 'already_operator') {
      return { created: false };
    }
    throw err;
  }
}

/** A DEV ONLY password, confirmed two-step sign-in and recovery codes. */
async function setSignIn(
  deps: {
    db: MainDbHandle['db'];
    keyring: Keyring;
    hmacKey: Buffer;
    passwords: Passwords;
  },
  demo: Pick<DemoUser, 'id' | 'password' | 'totpSecret' | 'recoveryCodes'>,
  now: Date,
): Promise<void> {
  const store = new AuthStore(deps.db);
  // Older than a day, so a password change can be tried at once (USR-3 minimum age).
  const setAt = new Date(now.getTime() - 2 * 24 * 3_600_000);
  await store.setPassword(demo.id, await deps.passwords.hash(demo.password), setAt);
  const key = await new PlatformKeys(store, deps.keyring).current();
  await store.setPendingTotp(demo.id, key.encrypt(demo.totpSecret, totpAad(demo.id)), key.version);
  await store.confirmTotp(
    demo.id,
    // An old step: every code from now on is accepted once.
    totpStep(now) - 100,
    demo.recoveryCodes.map((c) => recoveryCodeHmac(deps.hmacKey, demo.id, c)),
    now,
  );
}
