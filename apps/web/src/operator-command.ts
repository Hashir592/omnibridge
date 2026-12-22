import type { OperatorAccounts } from '@omnibridge/db';

export interface OperatorCommandDeps {
  accounts: OperatorAccounts;
  appOrigin: string;
  now: () => Date;
  print: (line: string) => void;
}

/** T-2203: a stub, so the tests fail on what it does. */
export function operatorCommand(
  argv: readonly string[],
  deps: OperatorCommandDeps,
): Promise<number> {
  deps.print(argv.join(' '));
  return Promise.resolve(0);
}
