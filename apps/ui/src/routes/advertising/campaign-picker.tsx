import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { SearchBox } from '../../kit/table/Toolbar.tsx';
import { useSettled } from '../finance/parts.tsx';
import { counted } from '../sales-profit-rules.ts';
import { adsApi } from './api.ts';
import { rangeQuery } from './rules.ts';

/** The campaigns of one profile by name, for picking and for naming them. */
export function useCampaignNames(profile: string | undefined, search = '') {
  const q = useSettled(search.trim());
  return useQuery({
    queryKey: ['ads', 'campaigns', 'names', profile, q],
    queryFn: () =>
      adsApi.campaigns({
        ...rangeQuery({ ...(profile ? { profile } : {}) }, undefined),
        ...(q ? { q } : {}),
        sort: 'name',
        order: 'asc',
        page: 1,
        limit: 100,
      }),
    enabled: profile !== undefined,
    staleTime: 60_000,
  });
}

export function CampaignPicker({
  profile,
  picked,
  onChange,
}: {
  profile: string;
  picked: string[];
  onChange: (ids: string[]) => void;
}) {
  const [search, setSearch] = useState('');
  const list = useCampaignNames(profile, search).data;
  return (
    <div className="rounded-ctl border border-border">
      <div className="flex flex-wrap items-center gap-3 border-b border-divider p-2">
        <SearchBox
          label="Search campaigns"
          placeholder="Search campaigns"
          value={search}
          onChange={setSearch}
        />
        <span className="num text-xs text-ink-muted">
          {counted(picked.length, 'campaign', 'campaigns')} chosen
        </span>
      </div>
      <ul className="max-h-44 overflow-y-auto p-1">
        {list?.items.map((c) => (
          <li key={c.id}>
            <label className="flex min-h-9 items-center gap-2.5 rounded-[6px] px-2 text-13 hover:bg-hover">
              <input
                type="checkbox"
                className="size-4"
                checked={picked.includes(c.id)}
                onChange={(e) => {
                  onChange(
                    e.target.checked ? [...picked, c.id] : picked.filter((id) => id !== c.id),
                  );
                }}
              />
              {c.name}
            </label>
          </li>
        ))}
        {list?.items.length === 0 && (
          <li className="px-2 py-3 text-13 text-ink-muted">No campaign matches.</li>
        )}
      </ul>
    </div>
  );
}
