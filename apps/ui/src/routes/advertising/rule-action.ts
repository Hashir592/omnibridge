import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { ApiProblem, ApiReply } from '../../auth/api.ts';
import { useToast } from '../../kit/Toast.tsx';

/** Changes a rule on the server, and says so when it did not work. */
export function useRuleAction() {
  const qc = useQueryClient();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const run = async <T>(call: Promise<ApiReply<T>>, failed: string): Promise<T | undefined> => {
    setBusy(true);
    const r = await call.catch(() => undefined);
    setBusy(false);
    void qc.invalidateQueries({ queryKey: ['ads', 'rules'] });
    if (r?.ok) return r.body as T;
    const code = (r?.body as ApiProblem | undefined)?.code;
    toast({
      title: failed,
      description:
        code === 'version_conflict' || code === 'conflict'
          ? 'Somebody else changed the rules. Look at them again and repeat it.'
          : code === 'dry_run_needed'
            ? 'This version of the rule needs a dry run first.'
            : 'Try again in a few minutes.',
      tone: 'error',
    });
    return undefined;
  };
  return { busy, run };
}
