import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import {
  FileText,
  Globe,
  ListChecks,
  Megaphone,
  PoundSterling,
  Settings2,
  ShoppingCart,
  Truck,
  Unplug,
} from 'lucide-react';
import { useEffect, useRef, useState, type ComponentProps } from 'react';
import { useAppState } from '../../app/session.tsx';
import { useCompanyNames } from '../../app/companies.ts';
import { connectionsApi, type ApiProblem, type Connection } from '../../auth/api.ts';
import { Card, PageHeader } from '../../components/Card.tsx';
import { useCertificateDownload } from '../../components/deletionCertificate.ts';
import { MaintenanceLine } from '../../components/PausedLine.tsx';
import { CompanyRequired } from '../../components/CompanyRequired.tsx';
import { TabGate } from '../../components/TabGate.tsx';
import { Button } from '../../kit/Button.tsx';
import { Sheet } from '../../kit/Dialog.tsx';
import { ErrorState } from '../../kit/states.tsx';
import { useToast } from '../../kit/Toast.tsx';
import { ConnectEvriDialog, LabelCostsDialog, ReauthoriseEvriDialog } from './carriers.tsx';
import { BuyerMessages } from './amazon-messaging.tsx';
import {
  AdsFiguresLink,
  AdsProfilesDialog,
  AmazonAdsDetails,
  ConnectAmazonAdsDialog,
  useAdsConnection,
} from './amazon-ads.tsx';
import { adsAuthoriseLabel } from './amazon-ads-rules.ts';
import { AmazonDetails, ConnectAmazonDialog, useAmazonConnection } from './amazon.tsx';
import { EbaySignInLine } from './ebay.tsx';
import { ConnectionCard, ConnectionDetailBody } from './parts.tsx';
import { ConnectWebsiteDialog, DisconnectDialog, WebsiteSettingsDialog } from './website.tsx';
import {
  amazonAuthoriseLabel,
  amazonChecking,
  authoriseError,
  ebayChecking,
  kindOf,
  oauthReturn,
  summary,
  type Kind,
} from './rules.ts';

export interface ConnectionsSearch {
  accounts?: string;
  connected?: string;
  error?: string;
}

const GROUPS: Array<[Kind, string]> = [
  ['channel', 'Sales channels'],
  ['ads', 'Advertising'],
  ['carrier', 'Carriers'],
];

export function ConnectionsPage() {
  return (
    <TabGate tab="admin">
      <CompanyRequired title="Connections">
        <Connections />
      </CompanyRequired>
    </TabGate>
  );
}

function priority(c: Connection) {
  if (c.status === 'needs_reauth' || c.status === 'error') return 0;
  return c.status === 'paused' ? 1 : 2;
}

function Connections() {
  const { session, persona, companyId } = useAppState();
  const { accounts } = useSearch({ from: '/connections' });
  const qc = useQueryClient();
  const toast = useToast();
  const companyName = useCompanyNames();
  const certificate = useCertificateDownload();
  const key = ['connections', persona];
  const list = useQuery({
    queryKey: key,
    queryFn: connectionsApi.list,
    enabled: !!session,
    // ADR-123: eBay's answer comes within about a minute of signing in; look again until then.
    refetchInterval: (q) => (q.state.data?.items.some(ebayChecking) ? 5_000 : false),
  });
  const [open, setOpen] = useState<string | null>(null);
  // T-0320 carrier setup: connect Evri, re-authorise it with a code, label costs.
  const [evri, setEvri] = useState<'connect' | Connection | null>(null);
  const [costsFor, setCostsFor] = useState<Connection | null>(null);
  // T-0319: website setup and Disconnect.
  const [dialog, setDialog] = useState<
    | { kind: 'connect-website' }
    | { kind: 'connect-amazon' }
    | { kind: 'connect-ads' }
    | { kind: 'ads-profiles'; c: Connection }
    | { kind: 'website'; c: Connection }
    | { kind: 'disconnect'; c: Connection }
    | null
  >(null);
  const closeDialog = () => {
    setDialog(null);
  };

  useOAuthReturn(list.data?.items, list.isError);

  const kill = useMutation({
    mutationFn: ({ id, paused }: { id: string; paused: boolean }) =>
      connectionsApi.setKillSwitch(id, paused),
    onSuccess: (r, { paused }) => {
      if (!r.ok) {
        toast({
          title: 'The kill switch could not be changed',
          description: 'Try again.',
          tone: 'error',
        });
        return;
      }
      const c = r.body as Connection;
      qc.setQueryData<typeof list.data>(key, (old) =>
        old ? { ...old, items: old.items.map((x) => (x.id === c.id ? c : x)) } : old,
      );
      void qc.invalidateQueries({ queryKey: ['connection', c.id] });
      toast({
        title: paused ? 'Writes paused' : 'Writes resumed',
        description: paused ? c.display_name : `${c.display_name}: waiting writes are being sent.`,
        tone: paused ? 'info' : 'success',
      });
    },
    onError: () => {
      toast({
        title: 'The kill switch could not be changed',
        description: 'Try again.',
        tone: 'error',
      });
    },
  });

  const authorise = useMutation({
    mutationFn: (id: string) => connectionsApi.authorise(id),
    onSuccess: (r) => {
      if (r.ok) {
        window.location.assign((r.body as { redirect_url: string }).redirect_url);
      } else {
        toast({
          title: 'Re-authorisation could not start',
          description: authoriseError(r.status, (r.body as ApiProblem | undefined)?.code),
          tone: 'error',
        });
      }
    },
    onError: () => {
      toast({
        title: 'Re-authorisation could not start',
        description: 'Try again.',
        tone: 'error',
      });
    },
  });

  const adsOn = session?.modules.advertising === true;
  const selected = accounts ? new Set(accounts.split(',')) : null;
  const items = (list.data?.items ?? []).filter(
    (c) =>
      (adsOn || c.provider !== 'amazon_ads') &&
      (companyId === 'all' || c.company_id === companyId) &&
      (!selected || (selected.has(c.id) && c.status === 'needs_reauth')),
  );

  return (
    // `relative` keeps the hidden labels inside: without it they stretch the window past its edge.
    <div className="relative h-full overflow-y-auto">
      <div className="mx-auto max-w-[1280px] px-4 pt-3 pb-12 lg:px-6">
        <PageHeader
          actions={
            <>
              <Button
                icon={<ShoppingCart />}
                onClick={() => {
                  setDialog({ kind: 'connect-amazon' });
                }}
              >
                Connect Amazon
              </Button>
              {/* ADS-1: nothing of Amazon Ads while the module is off. */}
              {session?.modules.advertising && (
                <Button
                  icon={<Megaphone />}
                  onClick={() => {
                    setDialog({ kind: 'connect-ads' });
                  }}
                >
                  Connect Amazon Ads
                </Button>
              )}
              {/* WEB-1: no website entry at all while the website connector is off. */}
              {session?.modules.website_connector && (
                <Button
                  icon={<Globe />}
                  onClick={() => {
                    setDialog({ kind: 'connect-website' });
                  }}
                >
                  Connect website
                </Button>
              )}
              <Button
                icon={<Truck />}
                onClick={() => {
                  setEvri('connect');
                }}
              >
                Connect Evri
              </Button>
            </>
          }
          title="Connections"
          sub={list.data && summary(items.map((c) => c.status))}
        />
        {companyId !== 'all' && (
          <p className="mt-2 text-13 text-ink-muted">
            Other companies’ accounts are hidden. Choose Combined to see them all.
          </p>
        )}
        {selected && (
          <div className="mt-2 flex items-center gap-3 text-13">
            <span>Needs signing in again</span>
            <Link
              to="/connections"
              search={{}}
              className="inline-flex min-h-10 items-center text-brand-600 hover:underline"
            >
              Clear filter
            </Link>
          </div>
        )}
        {list.data && (
          <div className="mt-3">
            <MaintenanceLine state={list.data.maintenance} />
          </div>
        )}
        {list.isError ? (
          <Card className="mt-5">
            <ErrorState
              title="Connections could not load"
              body="The server did not answer. Try again in a few minutes."
              action={{ label: 'Try again', onClick: () => void list.refetch() }}
            />
          </Card>
        ) : !list.data ? (
          <div aria-busy className="mt-5 h-96" />
        ) : items.length === 0 ? (
          <Card className="mt-5">
            <p className="px-5 py-8 text-13 text-ink-muted">
              {selected
                ? 'No accounts match this filter.'
                : companyId === 'all'
                  ? 'No accounts are connected for your companies yet.'
                  : 'No accounts connected for this company yet.'}
            </p>
          </Card>
        ) : (
          GROUPS.map(([kind, title]) => {
            const group = items
              .filter((c) => kindOf(c.provider) === kind)
              .sort(
                (a, b) => priority(a) - priority(b) || a.display_name.localeCompare(b.display_name),
              );
            return group.length === 0 ? null : (
              <section key={kind} className="mt-6" aria-label={title}>
                <h2 className="mb-3 text-sm font-semibold">{title}</h2>
                <div className="grid gap-5 lg:grid-cols-2 2xl:grid-cols-3 [&_header]:flex-wrap [&_header>h2]:min-w-0">
                  {group.map((c) => {
                    return (
                      <AccountCard
                        key={c.id}
                        onProfiles={() => {
                          setDialog({ kind: 'ads-profiles', c });
                        }}
                        onCertificate={() => void certificate({ id: c.id, name: c.display_name })}
                        c={c}
                        nameOf={(id) => list.data.items.find((x) => x.id === id)?.display_name}
                        company={companyName(c.company_id)}
                        busy={
                          (kill.isPending && kill.variables.id === c.id) ||
                          (authorise.isPending && authorise.variables === c.id)
                        }
                        onKill={(paused) => {
                          kill.mutate({ id: c.id, paused });
                        }}
                        onAuthorise={() => {
                          if (c.provider === 'evri')
                            setEvri(c.status === 'disconnected' ? 'connect' : c);
                          else if (c.provider === 'website') setDialog({ kind: 'connect-website' });
                          else authorise.mutate(c.id);
                        }}
                        onDetails={() => {
                          setOpen(c.id);
                        }}
                        actions={
                          <>
                            {kind === 'carrier' && (
                              <Button
                                size="sm"
                                icon={<PoundSterling />}
                                onClick={() => {
                                  setCostsFor(c);
                                }}
                              >
                                Label costs
                              </Button>
                            )}
                            {c.provider === 'website' && c.status !== 'disconnected' && (
                              <Button
                                size="sm"
                                icon={<Settings2 />}
                                onClick={() => {
                                  setDialog({ kind: 'website', c });
                                }}
                              >
                                Website settings
                              </Button>
                            )}
                            {(kind === 'channel' || kind === 'ads') && (
                              <Button
                                size="sm"
                                icon={<FileText />}
                                onClick={() => void certificate({ id: c.id, name: c.display_name })}
                              >
                                Deletion certificate
                              </Button>
                            )}
                            {c.status !== 'disconnected' && (
                              <Button
                                size="sm"
                                variant="ghost"
                                icon={<Unplug />}
                                onClick={() => {
                                  setDialog({ kind: 'disconnect', c });
                                }}
                              >
                                Disconnect
                              </Button>
                            )}
                          </>
                        }
                      />
                    );
                  })}
                </div>
              </section>
            );
          })
        )}
      </div>
      {evri === 'connect' && (
        <ConnectEvriDialog
          onClose={() => {
            setEvri(null);
          }}
        />
      )}
      {evri && evri !== 'connect' && (
        <ReauthoriseEvriDialog
          c={evri}
          onClose={() => {
            setEvri(null);
          }}
        />
      )}
      {dialog?.kind === 'connect-website' && <ConnectWebsiteDialog onClose={closeDialog} />}
      {dialog?.kind === 'connect-amazon' && <ConnectAmazonDialog onClose={closeDialog} />}
      {dialog?.kind === 'connect-ads' && <ConnectAmazonAdsDialog onClose={closeDialog} />}
      {dialog?.kind === 'ads-profiles' && (
        <ProfilesOf
          c={dialog.c}
          sellers={items.filter(
            (x) => x.provider === 'amazon' && x.company_id === dialog.c.company_id,
          )}
          onClose={closeDialog}
        />
      )}
      {dialog?.kind === 'website' && <WebsiteSettingsDialog c={dialog.c} onClose={closeDialog} />}
      {dialog?.kind === 'disconnect' && <DisconnectDialog c={dialog.c} onClose={closeDialog} />}
      {costsFor && (
        <LabelCostsDialog
          c={costsFor}
          onClose={() => {
            setCostsFor(null);
          }}
        />
      )}
      <DetailSheet
        id={open}
        name={items.find((c) => c.id === open)?.display_name ?? ''}
        onClose={() => {
          setOpen(null);
        }}
      />
    </div>
  );
}

/**
 * A card, with Amazon's own part for an Amazon account (T-0324): its dates, the first check and
 * the deletion clock (AMZ-13), which also decide whether Re-authorise shows.
 */
export function AccountCard({
  onCertificate,
  onProfiles,
  nameOf,
  ...props
}: ComponentProps<typeof ConnectionCard> & {
  onCertificate: () => void;
  /** ADR-123: the name of another account in the list. */
  nameOf?: (id: string) => string | undefined;
  onProfiles?: () => void;
}) {
  const { c } = props;
  const ads = useAdsConnection(c).data;
  const amazon = useAmazonConnection(c);
  const a = amazon.data;
  // A failed check shows in the account's status, which is the list's: read it with each look.
  const qc = useQueryClient();
  const checking = c.provider === 'amazon' && amazonChecking(c.status, a);
  const lookedAt = amazon.dataUpdatedAt;
  useEffect(() => {
    if (checking) void qc.invalidateQueries({ queryKey: ['connections'] });
  }, [checking, lookedAt, qc]);
  // The first check's codes are on the connection's last error, which only the details carry.
  const detail = useQuery({
    queryKey: ['connection', c.id],
    queryFn: () => connectionsApi.get(c.id),
    enabled: c.provider === 'amazon' && c.status !== 'active',
    staleTime: 0,
  });
  const lastErrorCode = c.status === 'active' ? undefined : detail.data?.last_error?.code;
  if (c.provider === 'amazon_ads') {
    const inUse = ads?.deletion === null && ads.profiles.some((p) => p.picked);
    return (
      <ConnectionCard
        {...props}
        authoriseLabel={adsAuthoriseLabel(c, ads)}
        actions={
          <>
            {inUse && (
              <>
                <Button size="sm" icon={<ListChecks />} onClick={() => onProfiles?.()}>
                  Ads profiles
                </Button>
                <AdsFiguresLink />
              </>
            )}
            {props.actions}
          </>
        }
      >
        {ads && <AmazonAdsDetails c={c} a={ads} onPick={() => onProfiles?.()} />}
      </ConnectionCard>
    );
  }
  if (c.provider === 'ebay') {
    return (
      <ConnectionCard {...props}>
        <EbaySignInLine c={c} nameOf={nameOf ?? (() => undefined)} />
      </ConnectionCard>
    );
  }
  if (c.provider !== 'amazon') return <ConnectionCard {...props} />;
  return (
    <ConnectionCard {...props} authoriseLabel={amazonAuthoriseLabel(c, a?.deletion, lastErrorCode)}>
      {a && (
        <AmazonDetails
          a={a}
          status={c.status}
          lastErrorCode={lastErrorCode}
          onCertificate={onCertificate}
        />
      )}
      {/* CS-6. Not once the account's data is gone: there is nothing left to answer. */}
      {!a?.deletion?.deleted_at && <BuyerMessages c={c} />}
    </ConnectionCard>
  );
}

/** The picker, with what Amazon listed last. */
function ProfilesOf(props: { c: Connection; sellers: Connection[]; onClose: () => void }) {
  const a = useAdsConnection(props.c).data;
  return a ? <AdsProfilesDialog {...props} a={a} /> : null;
}

function DetailSheet({
  id,
  name,
  onClose,
}: {
  id: string | null;
  name: string;
  onClose: () => void;
}) {
  const detail = useQuery({
    queryKey: ['connection', id],
    queryFn: () => connectionsApi.get(id ?? ''),
    enabled: id !== null,
  });
  return (
    <Sheet
      open={id !== null}
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      title={name || 'Connection'}
      description="Sync streams, stored tokens and the last error. Token values are never shown."
    >
      {detail.isError ? (
        <ErrorState
          title="The details could not load"
          body="Try again in a moment."
          action={{ label: 'Try again', onClick: () => void detail.refetch() }}
        />
      ) : detail.data ? (
        <ConnectionDetailBody d={detail.data} />
      ) : (
        <p className="py-8 text-ink-muted" aria-busy>
          Loading…
        </p>
      )}
    </Sheet>
  );
}

/**
 * The provider sends the browser back to /connections?connected=<id> or ?error=<code>. Say what
 * happened once, then drop the query so a reload does not say it again.
 */
function useOAuthReturn(items: Connection[] | undefined, failed: boolean) {
  const search: ConnectionsSearch = useSearch({ strict: false });
  const navigate = useNavigate();
  const toast = useToast();
  const told = useRef(false);
  const { connected, error } = search;
  useEffect(() => {
    const result = oauthReturn({ connected, error });
    if (!result || told.current || (result.ok && !items && !failed)) return;
    told.current = true;
    if (result.ok) {
      const c = items?.find((x) => x.id === result.accountId);
      toast({
        // An eBay account is connected once eBay has said which shop it is (ADR-123).
        title: c?.provider === 'ebay' ? 'Signed in to eBay' : 'Account connected',
        description: c?.display_name ?? '',
        tone: 'success',
      });
    } else {
      toast({ title: 'The account was not connected', description: result.text, tone: 'error' });
    }
    void navigate({ to: '/connections', search: {}, replace: true });
  }, [connected, error, items, failed, toast, navigate]);
}
