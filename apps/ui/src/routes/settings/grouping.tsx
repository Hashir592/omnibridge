import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useAppState } from '../../app/session.tsx';
import { workspaceApi } from '../../auth/api.ts';
import { Card } from '../../components/Card.tsx';
import { LoadingRows } from '../../components/LoadingRows.tsx';
import { SaveForm, useWrite } from '../../components/SaveForm.tsx';
import { Button } from '../../kit/Button.tsx';
import { Field, Input } from '../../kit/Field.tsx';
import { ErrorState } from '../../kit/states.tsx';
import { useToast } from '../../kit/Toast.tsx';

const TITLE = 'Orders from the same buyer';

/** ORD-9: how near midnight two orders of one buyer still go together. Admins only. */
export function Grouping() {
  const { session, persona } = useAppState();
  const q = useQuery({
    queryKey: ['workspace-settings', persona],
    queryFn: workspaceApi.settings,
    enabled: !!session,
  });
  if (q.data) return <GroupingForm hours={q.data.group_midnight_grace_hours} />;
  return (
    <Card title={TITLE}>
      {q.isError ? (
        <ErrorState
          title="This setting could not load"
          body="The server did not answer. Try again."
          action={{ label: 'Try again', onClick: () => void q.refetch() }}
        />
      ) : (
        <LoadingRows rows={1} />
      )}
    </Card>
  );
}

function GroupingForm({ hours: saved }: { hours: number }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [hours, setHours] = useState(String(saved));
  const [invalid, setInvalid] = useState(0);
  const [busy, setBusy] = useState(false);
  const { error, run } = useWrite<unknown>(setBusy);
  const wrong = /^\d{1,2}$/.test(hours.trim()) && Number(hours) <= 12 ? undefined : 'From 0 to 12';
  const save = () => {
    if (wrong !== undefined) {
      setInvalid((n) => n + 1);
      return;
    }
    void run(
      () => workspaceApi.saveSettings({ group_midnight_grace_hours: Number(hours) }),
      'The server did not answer, so it may not be saved. Try again.',
      (r) => {
        if (!r.ok) return 'The setting could not be saved. Try again.';
        toast({ title: 'Setting saved', tone: 'success' });
        void qc.invalidateQueries({ queryKey: ['workspace-settings'] });
        return undefined;
      },
    );
  };
  return (
    <SaveForm
      title={TITLE}
      error={error}
      invalid={invalid}
      onSubmit={save}
      footer={
        <Button type="submit" variant="primary" busy={busy}>
          Save setting
        </Button>
      }
    >
      <div className="max-w-sm">
        <Field
          label="Hours across midnight"
          hint="Orders of one buyer on the same day go together. So do orders on both sides of midnight that are at most this many hours apart. 0 means the same day only."
          error={invalid > 0 ? wrong : undefined}
        >
          <Input value={hours} inputMode="numeric" onChange={setHours} />
        </Field>
      </div>
    </SaveForm>
  );
}
