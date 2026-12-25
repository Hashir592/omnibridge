/** Advertising (T-0333; ADS-1 to ADS-5, AD-1 to AD-5): Amazon Ads on the M19 routes. */
import { Link } from '@tanstack/react-router';
import { FileUp, Megaphone, Plus, Settings2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useAppState } from '../../app/session.tsx';
import {
  Card,
  PageHeader,
  sectionLinkActiveClass,
  sectionLinkClass,
  sectionNavClass,
} from '../../components/Card.tsx';
import { TabGate } from '../../components/TabGate.tsx';
import { Button, buttonClass } from '../../kit/Button.tsx';
import { DatePicker } from '../../kit/DatePicker.tsx';
import { Field } from '../../kit/Field.tsx';
import { Select } from '../../kit/Select.tsx';
import { EmptyState } from '../../kit/states.tsx';
import { ViewTabs } from '../../kit/table/Toolbar.tsx';
import { cn } from '../../lib/cn.ts';
import { addDays, formatUkDate, todayLondon } from '../../lib/dates.ts';
import { CampaignView } from './campaign.tsx';
import { ChangesCard } from './changes.tsx';
import { ImportReportDialog } from './csv.tsx';
import { EditsProvider } from './edits.tsx';
import { OpenDrafts, useOpenDrafts } from './drafts.tsx';
import { AdsFigures } from './figures.tsx';
import { AddTermButton } from './keywords.tsx';
import { NegativeFinder } from './negatives.tsx';
import { Failed, useAdsSearch, useProfiles } from './parts.tsx';
import { RulesSection } from './rules-list.tsx';
import {
  PERIOD_DAYS,
  PRODUCT,
  rangeProblem,
  rangeQuery,
  STATE,
  type AdsSearch,
  type Section,
} from './rules.ts';
import { AdsSettingsDialog } from './settings.tsx';
import { CampaignsList, ProductsList, TermsList } from './tables.tsx';
import { CampaignWizard } from './wizard.tsx';

const SECTION: Record<Section, string> = {
  campaigns: 'Campaigns',
  terms: 'Search terms',
  products: 'Products',
  negatives: 'Negative finder',
  rules: 'Rules',
  changes: 'Changes',
};

export function AdvertisingPage() {
  const { session } = useAppState();
  return (
    <TabGate tab="advertising">
      {session?.modules.advertising ? (
        <EditsProvider>
          <Advertising />
        </EditsProvider>
      ) : (
        <div className="px-4 pt-6 lg:px-6">
          <EmptyState
            title="Amazon Ads is not switched on"
            body="Your workspace does not have the Amazon Ads module. Ask OmniBridge support to switch it on."
          />
        </div>
      )}
    </TabGate>
  );
}

type Open = 'wizard' | 'csv' | 'settings' | null;

function Advertising() {
  const { session, companyId } = useAppState();
  const { search, set } = useAdsSearch();
  const profiles = useProfiles();
  const [open, setOpen] = useState<Open>(null);
  const drafts = useOpenDrafts();
  const isAdmin = session?.user.isAdmin === true;
  const section = search.section ?? 'campaigns';
  const all = profiles.data;
  const editable = (all ?? []).filter((p) => p.can_edit);
  // Another company has other profiles: a filter on one that is not here would only empty the lists.
  const gone =
    search.profile !== undefined &&
    all !== undefined &&
    !profiles.isPlaceholderData &&
    !all.some((p) => p.id === search.profile);
  useEffect(() => {
    if (gone) set({ profile: undefined });
  }, [gone, set]);
  const range = rangeQuery(search, companyId === 'all' ? undefined : companyId);
  const problem = rangeProblem(search);
  const close = () => {
    setOpen(null);
  };
  const figures = !['negatives', 'rules', 'changes'].includes(section);

  return (
    <div className="relative h-full overflow-y-auto">
      <div className="mx-auto max-w-[1360px] px-4 pt-3 pb-12 lg:px-6">
        <PageHeader
          title="Advertising"
          {...(all?.length ? { nav: <Sections search={search} /> } : {})}
          actions={
            <>
              {isAdmin && !!all?.length && (
                <Button
                  icon={<Settings2 />}
                  onClick={() => {
                    setOpen('settings');
                  }}
                >
                  Settings
                </Button>
              )}
              {isAdmin && !!all?.length && (
                <Button
                  icon={<FileUp />}
                  onClick={() => {
                    setOpen('csv');
                  }}
                >
                  Upload report
                </Button>
              )}
              {editable.length > 0 && figures && (
                <Button
                  variant="primary"
                  icon={<Plus />}
                  onClick={() => {
                    setOpen('wizard');
                  }}
                >
                  New campaign
                </Button>
              )}
            </>
          }
        />
        {profiles.isError ? (
          <Card className="mt-5">
            <Failed what="Advertising" retry={() => void profiles.refetch()} />
          </Card>
        ) : !all ? (
          <div aria-busy className="h-96" />
        ) : all.length === 0 ? (
          <NothingYet
            isAdmin={isAdmin}
            onCsv={() => {
              setOpen('csv');
            }}
          />
        ) : (
          <>
            <OpenDrafts
              shown={search.draft}
              onOpen={(draft) => {
                set({ draft });
              }}
            />
            {(figures || search.campaign) && (
              <PeriodBar
                search={search}
                set={set}
                problem={problem}
                profiles={all.map((p) => ({ value: p.id, label: p.name }))}
              />
            )}
            <div className="mt-4 flex flex-col gap-5">
              {problem !== null && figures ? null : search.campaign ? (
                <CampaignView key={search.campaign} id={search.campaign} range={range} />
              ) : figures ? (
                <>
                  <AdsFigures
                    query={{ ...range, ...(search.type ? { ad_product: search.type } : {}) }}
                    title={
                      search.type
                        ? PRODUCT[search.type]
                        : `${formatUkDate(range.from)} to ${formatUkDate(range.to)}`
                    }
                  />
                  <Card title={SECTION[section]}>
                    {section === 'terms' ? (
                      <TermsList
                        range={range}
                        {...(editable.length > 0
                          ? { action: (t) => <AddTermButton row={t} /> }
                          : {})}
                      />
                    ) : section === 'products' ? (
                      <ProductsList range={range} />
                    ) : (
                      <CampaignsList range={range} toolbar={<CampaignFilters />} />
                    )}
                  </Card>
                </>
              ) : section === 'negatives' ? (
                <NegativeFinder
                  editable={editable.length > 0}
                  onSettings={
                    isAdmin
                      ? () => {
                          setOpen('settings');
                        }
                      : undefined
                  }
                />
              ) : section === 'rules' ? (
                <RulesSection isAdmin={isAdmin} profiles={all} />
              ) : (
                <ChangesCard />
              )}
            </div>
          </>
        )}
      </div>
      {(open === 'wizard' || search.draft) && editable.length > 0 && (
        <CampaignWizard
          profiles={editable}
          draftId={search.draft}
          onDraft={(draft) => {
            drafts.keep(draft);
            set({ draft });
          }}
          onClose={() => {
            close();
            // One found by its address, after a reload, is kept too: done ones drop out by themselves.
            if (search.draft) drafts.keep(search.draft);
            set({ draft: undefined });
          }}
        />
      )}
      {open === 'csv' && <ImportReportDialog onClose={close} />}
      {open === 'settings' && <AdsSettingsDialog onClose={close} />}
    </div>
  );
}

function Sections({ search }: { search: AdsSearch }) {
  const { days, from, to, compare, profile } = search;
  const keep = Object.fromEntries(
    Object.entries({ days, from, to, compare, profile }).filter(([, v]) => v !== undefined),
  ) as AdsSearch;
  const now = search.section ?? 'campaigns';
  return (
    <nav aria-label="Advertising" className={sectionNavClass}>
      {(Object.keys(SECTION) as Section[]).map((s) => (
        <Link
          key={s}
          to="/advertising"
          search={{ ...keep, ...(s === 'campaigns' ? {} : { section: s }) }}
          aria-current={s === now ? 'page' : undefined}
          className={cn(sectionLinkClass, s === now && sectionLinkActiveClass)}
        >
          {SECTION[s]}
        </Link>
      ))}
    </nav>
  );
}

type SetSearch = ReturnType<typeof useAdsSearch>['set'];

function PeriodBar({
  search,
  set,
  problem,
  profiles,
}: {
  search: AdsSearch;
  set: SetSearch;
  problem: string | null;
  profiles: Array<{ value: string; label: string }>;
}) {
  const custom = search.from !== undefined && search.to !== undefined;
  const yesterday = addDays(todayLondon(), -1);
  return (
    <div className="mt-3 flex flex-wrap items-start gap-x-4 gap-y-2">
      <ViewTabs
        label="Period"
        value={custom ? 'custom' : String(search.days ?? 30)}
        tabs={[
          ...PERIOD_DAYS.map((d) => ({ id: String(d), label: `${String(d)} days` })),
          { id: 'custom', label: 'Custom' },
        ]}
        onChange={(v) => {
          if (v === 'custom')
            set({ days: undefined, from: addDays(yesterday, -29), to: yesterday });
          else {
            const days = PERIOD_DAYS.find((d) => String(d) === v);
            set({ days: days === 30 ? undefined : days, from: undefined, to: undefined });
          }
        }}
      />
      <div className="flex w-full items-center gap-2 sm:w-auto xl:ml-auto">
        {profiles.length > 1 && !search.campaign && (
          <div className="min-w-0 flex-1 sm:w-48 sm:flex-none">
            <Select
              label="Ads profile"
              options={[{ value: 'all', label: 'All Ads profiles' }, ...profiles]}
              value={search.profile ?? 'all'}
              onChange={(v) => {
                set({ profile: v === null || v === 'all' ? undefined : v });
              }}
            />
          </div>
        )}
        <div className="min-w-0 flex-1 sm:w-60 sm:flex-none">
          <Select
            label="Compare with"
            options={[
              { value: 'previous', label: 'Against the period before' },
              { value: 'last_year', label: 'Against last year' },
            ]}
            value={search.compare ?? 'previous'}
            onChange={(v) => {
              set({ compare: v === 'last_year' ? 'last_year' : undefined });
            }}
          />
        </div>
      </div>
      {custom && (
        <div className="flex w-full flex-wrap items-start gap-3">
          <Field label="From">
            <DatePicker
              value={search.from ?? null}
              max={yesterday}
              onChange={(from) => {
                if (from !== null) set({ from });
              }}
            />
          </Field>
          <Field label="To" error={problem ?? undefined}>
            <DatePicker
              value={search.to ?? null}
              max={yesterday}
              onChange={(to) => {
                if (to !== null) set({ to });
              }}
            />
          </Field>
        </div>
      )}
    </div>
  );
}

const ANY = 'any';
function CampaignFilters() {
  const { search, set } = useAdsSearch();
  return (
    <>
      <div className="w-48">
        <Select
          label="Kind of advert"
          options={[
            { value: ANY, label: 'Every kind' },
            ...Object.entries(PRODUCT).map(([value, label]) => ({ value, label })),
          ]}
          value={search.type ?? ANY}
          onChange={(v) => {
            set({ type: v === ANY || v === null ? undefined : (v as keyof typeof PRODUCT) });
          }}
        />
      </div>
      <div className="w-44">
        <Select
          label="State"
          options={[
            { value: ANY, label: 'Any state' },
            ...Object.entries(STATE).map(([value, label]) => ({ value, label })),
          ]}
          value={search.state ?? ANY}
          onChange={(v) => {
            set({ state: v === ANY || v === null ? undefined : (v as keyof typeof STATE) });
          }}
        />
      </div>
    </>
  );
}

/** Nothing connected and nothing uploaded yet: the two ways to start (ADS-2, ADS-5). */
function NothingYet({ isAdmin, onCsv }: { isAdmin: boolean; onCsv: () => void }) {
  return (
    <Card className="mt-5">
      <div className="flex flex-col items-center gap-2 px-6 py-16 text-center">
        <span className="mb-1 grid size-10 place-items-center rounded-full bg-surface text-ink-muted">
          <Megaphone className="size-5" aria-hidden />
        </span>
        <p className="text-sm font-medium">No Amazon Ads figures yet</p>
        <p className="max-w-md text-13 text-ink-muted">
          {isAdmin
            ? 'Connect Amazon Ads to see and change your campaigns here. Without a connection you can upload the reports of the Amazon Ads console.'
            : 'Ask your admin to connect Amazon Ads, or to upload a report of the Amazon Ads console.'}
        </p>
        {isAdmin && (
          <div className="mt-3 flex flex-wrap justify-center gap-2">
            <Link to="/connections" className={buttonClass('primary')}>
              Go to Connections
            </Link>
            <Button icon={<FileUp />} onClick={onCsv}>
              Upload report
            </Button>
          </div>
        )}
      </div>
    </Card>
  );
}
