import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { ApiProblem, ApiReply } from '../../auth/api.ts';
import { useToast } from '../../kit/Toast.tsx';
import { ruleRefused } from './rules.ts';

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
      description: ruleRefused(code),
      tone: 'error',
    });
    return undefined;
  };
  return { busy, run };
}
