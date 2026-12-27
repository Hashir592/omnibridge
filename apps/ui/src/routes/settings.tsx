import { useQuery } from '@tanstack/react-query';
import { Link, getRouteApi, useNavigate } from '@tanstack/react-router';
import { KeyRound, LogOut } from 'lucide-react';
import { useState } from 'react';
import { useAppState } from '../app/session.tsx';
import { companiesApi, type CompanyRecord } from '../auth/api.ts';
import { Card, DetailRow, PageHeader, SimpleTable, Stack, Td, Tr } from '../components/Card.tsx';
import { EmailPreferences } from '../components/EmailPreferences.tsx';
import { SignOutEverywhereDialog } from '../components/SignOutEverywhere.tsx';
import { LoadingRows } from '../components/LoadingRows.tsx';
import { TabGate } from '../components/TabGate.tsx';
import { Badge, StatusLabel } from '../kit/Badge.tsx';
import { Button, buttonClass } from '../kit/Button.tsx';
import { ErrorState } from '../kit/states.tsx';
import { Tabs } from '../kit/Tabs.tsx';
import { VAT_PERIOD } from '../lib/companyForm.ts';
import { AddCompany } from './settings/add-company.tsx';
import { EditCompany } from './settings/company.tsx';
import { Grouping } from './settings/grouping.tsx';

export type SettingsSection = 'workspace' | 'companies' | 'notifications' | 'security';

export interface SettingsSearch {
  section?: SettingsSection | undefined;
  /** The company being edited, in the companies section. */
  edit?: string;
}

const route = getRouteApi('/settings');

export function SettingsPage() {
  return (
    <TabGate tab="admin">
      <Settings />
    </TabGate>
  );
}

function Settings() {
  const search = route.useSearch();
  const navigate = useNavigate({ from: '/settings' });
  const section = search.section ?? 'workspace';
  const openCompany = (edit?: string) =>
    void navigate({ search: { section: 'companies', ...(edit === undefined ? {} : { edit }) } });
  const companies =
    search.edit === undefined ? (
      <Companies onEdit={openCompany} />
    ) : (
      <EditCompany
        key={search.edit}
        companyId={search.edit}
        onClose={() => {
          openCompany();
        }}
      />
    );
  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-[1080px] px-4 pt-3 pb-12 lg:px-6">
        <PageHeader title="Settings" />
        <div className="mt-3">
          <Tabs<SettingsSection>
            label="Settings sections"
            value={section}
            onChange={(v) => {
              void navigate({
                search: { section: v === 'workspace' ? undefined : v },
                replace: true,
              });
            }}
            items={[
              { value: 'workspace', label: 'Workspace', content: <WorkspaceSection /> },
              { value: 'companies', label: 'Companies', content: companies },
              { value: 'notifications', label: 'Notifications', content: <EmailPreferences /> },
              { value: 'security', label: 'My account', content: <Security /> },
            ]}
          />
        </div>
      </div>
    </div>
  );
}

function WorkspaceSection() {
  return (
    <div className="flex flex-col gap-5">
      <Workspace />
      <Grouping />
    </div>
  );
}

function Workspace() {
  const { session } = useAppState();
  return (
    <Card
      title="Workspace"
      aside={
        <Link to="/setup" className="font-medium text-brand-600 hover:underline">
          Set-up steps
        </Link>
      }
    >
      <dl className="px-5 py-1.5">
        <DetailRow label="Name">{session?.workspace}</DetailRow>
        <DetailRow label="Time zone">Europe/London</DetailRow>
        <DetailRow label="Currency">
          <span className="flex items-center justify-end gap-2">
            GBP <Badge>Fixed</Badge>
          </span>
        </DetailRow>
        <DetailRow label="Default VAT rate">20%</DetailRow>
        <DetailRow label="Date format">DD/MM/YYYY</DetailRow>
        <DetailRow label="Customer details kept">
          <Stack
            value={
              <span className="flex items-center justify-end gap-2">
                25 days after delivery <Badge>Fixed</Badge>
              </span>
            }
            sub="Every copy, backups included, is gone by day 30"
          />
        </DetailRow>
      </dl>
    </Card>
  );
}

function roles(c: CompanyRecord): string {
  if (c.is_purchasing_company && c.is_fulfilment_provider) return 'Purchasing and fulfilment';
  if (c.is_purchasing_company) return 'Purchasing';
  return c.is_fulfilment_provider ? 'Fulfilment' : 'Sells only';
}

/** TEN-2: the workspace's companies as GET /companies gives them, each with its edit form. */
function Companies({ onEdit }: { onEdit: (companyId: string) => void }) {
  const { session, persona } = useAppState();
  const [adding, setAdding] = useState(false);
  const list = useQuery({
    queryKey: ['companies', persona],
    queryFn: companiesApi.list,
    enabled: !!session,
    staleTime: 5 * 60_000,
  });
  return (
    <Card
      title="Companies"
      aside={
        <Button
          variant="primary"
          size="sm"
          onClick={() => {
            setAdding(true);
          }}
        >
          Add company
        </Button>
      }
    >
      {adding && (
        <AddCompany
          onClose={() => {
            setAdding(false);
          }}
        />
      )}
      {list.isError ? (
        <ErrorState
          title="Companies could not load"
          body="The server did not answer. Try again."
          action={{ label: 'Try again', onClick: () => void list.refetch() }}
        />
      ) : !list.data ? (
        <LoadingRows rows={3} />
      ) : list.data.length === 0 ? (
        <p className="px-5 py-6 text-13 text-ink-muted">
          Add your first company to connect a sales channel or carrier.
        </p>
      ) : (
        <SimpleTable
          label="Companies"
          head={[
            { label: 'Company' },
            { label: 'VAT period' },
            { label: 'Roles' },
            { label: 'Channel accounts', align: 'right' },
            { label: 'Actions', align: 'right' },
          ]}
        >
          {list.data.map((c) => (
            <Tr key={c.id}>
              <Td>
                <span className="flex items-center gap-2.5">
                  <span
                    aria-hidden
                    className="size-2 shrink-0 rounded-full"
                    style={{ backgroundColor: c.badge_colour }}
                  />
                  <Stack
                    value={<span className="font-medium">{c.trading_name}</span>}
                    sub={c.legal_name}
                  />
                </span>
              </Td>
              <Td>{VAT_PERIOD[c.vat_period]}</Td>
              <Td className="text-ink-muted">{roles(c)}</Td>
              <Td align="right">
                {(session?.channelAccounts ?? []).filter((a) => a.companyId === c.id).length}
              </Td>
              <Td align="right">
                <Button
                  size="sm"
                  aria-label={`Edit ${c.trading_name}`}
                  onClick={() => {
                    onEdit(c.id);
                  }}
                >
                  Edit
                </Button>
              </Td>
            </Tr>
          ))}
        </SimpleTable>
      )}
      {!!list.data?.length && (
        <p className="border-t border-divider px-5 py-3 text-xs text-ink-muted">
          A channel account cannot move to another company once it has orders. Archive it instead.
        </p>
      )}
    </Card>
  );
}

function Security() {
  const { session } = useAppState();
  const [asking, setAsking] = useState(false);
  return (
    <div className="flex flex-col gap-5">
      <Card title="Sign-in">
        <dl className="px-5 py-1.5">
          <DetailRow label="Email">{session?.user.email}</DetailRow>
          <DetailRow label="Password">
            <span className="flex items-center justify-end gap-3">
              <span className="text-ink-muted">Expires 365 days after each change</span>
              <Link to="/sign-in/password-change" className={buttonClass('secondary', 'sm')}>
                <KeyRound className="size-4" aria-hidden /> Change password
              </Link>
            </span>
          </DetailRow>
          <DetailRow label="Two-step sign-in">
            <StatusLabel tone="success">Authenticator app, always on</StatusLabel>
          </DetailRow>
        </dl>
      </Card>
      <Card
        title="Signed-in devices"
        aside={
          <Button
            size="sm"
            variant="danger"
            icon={<LogOut />}
            onClick={() => {
              setAsking(true);
            }}
          >
            Sign out everywhere
          </Button>
        }
      >
        <p className="px-5 py-3 text-13 text-ink-muted">
          Sessions end after 30 minutes without use, and after 12 hours at most.
        </p>
      </Card>
      <SignOutEverywhereDialog open={asking} onOpenChange={setAsking} />
    </div>
  );
}
