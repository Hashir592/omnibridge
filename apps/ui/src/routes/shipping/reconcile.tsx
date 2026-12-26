import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useAppState } from '../../app/session.tsx';
import { shippingApi, type ReconcileItem } from '../../auth/api.ts';
import { TabGate } from '../../components/TabGate.tsx';
import { Button } from '../../kit/Button.tsx';
import { EmptyState, ErrorState } from '../../kit/states.tsx';
import { useToast } from '../../kit/Toast.tsx';
import { Sub } from '../../kit/table/cells.tsx';
import { DataTable, type DataColumn } from '../../kit/table/DataTable.tsx';
import { formatDateTime } from '../../lib/format.ts';
import { ShippingNav, useShippingBasics } from './parts.tsx';

/**
 * Labels to check with the carrier by hand: voided here (Evri has no void), or bought but never
 * confirmed (`unknown`: Evri may hold the parcel; find it by its client UID in Evri's My
 * Shipments). Marking one done takes it off the list.
 */
export function ReconcilePage() {
  return (
    <TabGate tab="shipping">
      <Reconcile />
    </TabGate>
  );
}

function Reconcile() {
  const { session, persona } = useAppState();
  const toast = useToast();
  const qc = useQueryClient();
  const { carriers } = useShippingBasics();
  const [page, setPage] = useState(1);
  const [busy, setBusy] = useState<string | null>(null);
  const query = useQuery({
    queryKey: ['shipping', 'reconcile', persona, page],
    queryFn: () => shippingApi.reconcile({ page, limit: 50 }),
    placeholderData: keepPreviousData,
    enabled: !!session,
  });
  const rows = query.data?.items ?? [];
  const total = query.data?.total ?? 0;
  const carrierName = (id: string) =>
    carriers.data?.find((c) => c.id === id)?.display_name ?? 'Carrier account';

  const done = async (r: ReconcileItem) => {
    setBusy(r.parcel_id);
    const res = await shippingApi.markReconciled(r.parcel_id);
    setBusy(null);
    if (!res.ok) {
      toast({ title: 'It could not be marked done. Try again.', tone: 'error' });
      return;
    }
    void qc.invalidateQueries({ queryKey: ['shipping', 'reconcile'] });
    toast({ title: 'Marked as checked', tone: 'success' });
  };

  const columns: Array<DataColumn<ReconcileItem>> = [
    {
      id: 'parcel',
      header: 'Parcel',
      width: 184,
      cell: (r) => (
        <>
          <span className="ref truncate text-13 leading-[18px] font-medium">
            {r.barcode ?? 'No barcode yet'}
          </span>
          <Sub className="ref">Client UID {r.client_uid}</Sub>
        </>
      ),
    },
    {
      id: 'why',
      header: 'Why it is here',
      width: 'minmax(214px,1fr)',
      cell: (r) => (
        <span className="text-13 leading-4 whitespace-normal">
          {r.reason === 'voided'
            ? 'Voided here. Evri has no void, so check it with Evri.'
            : 'Evri may hold this parcel. Find it by its client UID in Evri’s My Shipments.'}
        </span>
      ),
    },
    {
      id: 'orders',
      header: 'Orders / carrier',
      width: 142,
      cell: (r) => (
        <>
          <span className="ref truncate text-13" title={r.order_refs.join(', ')}>
            {r.order_refs.join(', ') || '-'}
          </span>
          <Sub>{carrierName(r.carrier_account_id)}</Sub>
        </>
      ),
    },
    {
      id: 'since',
      header: 'Since',
      width: 104,
      cell: (r) => <span className="num text-13 leading-[18px]">{formatDateTime(r.since)}</span>,
    },
    {
      id: 'action',
      header: '',
      width: 138,
      align: 'right',
      cell: (r) => (
        <Button
          size="sm"
          className="min-h-10"
          disabled={busy === r.parcel_id}
          onClick={() => void done(r)}
        >
          Mark checked
        </Button>
      ),
    },
  ];

  return (
    <div className="flex h-full flex-col px-4 py-2 lg:px-6">
      <h1 className="text-[22px] leading-7 font-semibold tracking-[-0.015em]">Reconcile labels</h1>
      <p className="mt-0.5 text-13 text-ink-muted">
        Labels to check with the carrier by hand. Mark each one checked once it is settled.
      </p>
      <div className="mt-2 mb-4">
        <ShippingNav />
      </div>
      <DataTable
        label="Labels to reconcile"
        rows={rows}
        rowId={(r) => r.parcel_id}
        columns={columns}
        rowOffset={(page - 1) * 50}
        totalRows={total}
        scrollKey={String(page)}
        status={query.isError ? 'error' : query.isPending ? 'loading' : 'ready'}
        empty={
          <EmptyState
            title="Nothing to reconcile"
            body="Voided labels and labels the carrier never confirmed appear here."
          />
        }
        error={
          <ErrorState
            title="The list could not load"
            body="The server did not answer. Try again."
            action={{ label: 'Try again', onClick: () => void query.refetch() }}
          />
        }
      />
      {total > 50 && (
        <div className="mt-2 flex justify-end gap-2">
          <Button
            size="sm"
            disabled={page === 1}
            onClick={() => {
              setPage(page - 1);
            }}
          >
            Previous
          </Button>
          <Button
            size="sm"
            disabled={page * 50 >= total}
            onClick={() => {
              setPage(page + 1);
            }}
          >
            Next
          </Button>
        </div>
      )}
    </div>
  );
}
