/**
 * MSW mock of the M11 website setup routes and Disconnect (T-1101) for the T-0319 screen. It
 * follows packages/contract/src/routes/website.ts: admins only, and every website route answers
 * 404 while the workspace's website_connector module is off (WEB-1, ADR-059); Disconnect has no
 * module. The key and secret are in the create and reissue answers only; settings show the last
 * 4 characters of the key. Synthetic values only (S3's handoff of 26 Nov 2026).
 */
import { HttpResponse, http } from 'msw/http';
import type { WebsiteKeys, WebsiteSettings } from '../auth/api.ts';
import { addCarrierConnection, connectionSeed, disconnectConnection } from './connections.ts';
import { uid } from './ids.ts';
import { currentSession, websiteConnector } from './session.ts';

const ORIGIN = 'https://app.omnibridge.example';

let settings = new Map<string, WebsiteSettings>();
let issued = 0;

function keys(): WebsiteKeys {
  issued += 1;
  const n = String(issued).padStart(4, '0');
  return {
    inbound_api_key: `obw_live_EXAMPLEKEY00000000000000${n}`,
    signing_secret: `obs_EXAMPLESECRET000000000000000${n}`,
  };
}

function settingsFor(accountId: string, base: string, key: WebsiteKeys): WebsiteSettings {
  return {
    connection_id: accountId,
    inbound_url: `${ORIGIN}/api/v1/website/${accountId}`,
    base_url: base,
    inbound_key_hint: key.inbound_api_key.slice(-4),
    keys_issued_at: new Date().toISOString(),
    outbound_key_set: true,
  };
}

export function resetWebsiteMock(): void {
  issued = 0;
  // The seeded website (harbourgoods.co.uk, ca_4) was connected a month ago.
  const s = settingsFor('ca_4', 'https://shop.example.test', keys());
  settings = new Map([
    ['ca_4', { ...s, keys_issued_at: new Date(Date.now() - 30 * 86_400_000).toISOString() }],
  ]);
}
resetWebsiteMock();

const notFound = () => HttpResponse.json({ code: 'not_found' }, { status: 404 });
const forbidden = () => HttpResponse.json({ code: 'forbidden' }, { status: 403 });
const invalid = (path: string) =>
  HttpResponse.json(
    { code: 'validation_failed', errors: [{ path, message: 'invalid' }] },
    { status: 400 },
  );
const admin = () => currentSession().user.isAdmin;
const httpsUrl = (v: unknown) => {
  if (typeof v !== 'string' || v.length > 500) return false;
  try {
    return new URL(v).protocol === 'https:';
  } catch {
    return false;
  }
};
const keyOk = (v: unknown) => typeof v === 'string' && v.length >= 16 && v.length <= 512;

/** A website account the admin can see; null otherwise (and always while the module is off). */
function website(id: string) {
  if (!websiteConnector()) return null;
  const s = connectionSeed(id);
  return s?.provider === 'website' ? s : null;
}

export const websiteHandlers = [
  http.post('*/api/connections/website', async ({ request }) => {
    if (!websiteConnector()) return notFound();
    if (!admin()) return forbidden();
    const b = (await request.json()) as {
      company_id?: string;
      display_name?: string;
      base_url?: string;
      outbound_api_key?: string;
    };
    if (!b.display_name?.trim()) return invalid('display_name');
    if (!httpsUrl(b.base_url)) return invalid('base_url');
    if (!keyOk(b.outbound_api_key)) return invalid('outbound_api_key');
    if (!currentSession().companies.some((c) => c.id === b.company_id)) return forbidden();
    const id = uid(`website:${String(Date.now())}`);
    const connection = addCarrierConnection({
      id,
      provider: 'website',
      display_name: b.display_name.trim(),
      company_id: b.company_id ?? '',
    });
    const k = keys();
    const s = settingsFor(id, b.base_url as string, k);
    settings.set(id, s);
    return HttpResponse.json({ connection, settings: s, keys: k }, { status: 201 });
  }),

  http.get('*/api/connections/:accountId/website', ({ params }) => {
    const id = String(params.accountId);
    if (!website(id)) return notFound();
    if (!admin()) return forbidden();
    const s = settings.get(id);
    return s ? HttpResponse.json(s) : notFound();
  }),

  http.put('*/api/connections/:accountId/website', async ({ params, request }) => {
    const id = String(params.accountId);
    if (!website(id)) return notFound();
    if (!admin()) return forbidden();
    const b = (await request.json()) as { base_url?: string; outbound_api_key?: string };
    if (b.base_url === undefined && b.outbound_api_key === undefined) return invalid('');
    if (b.base_url !== undefined && !httpsUrl(b.base_url)) return invalid('base_url');
    if (b.outbound_api_key !== undefined && !keyOk(b.outbound_api_key))
      return invalid('outbound_api_key');
    const s = settings.get(id);
    if (!s) return notFound();
    const next = { ...s, ...(b.base_url ? { base_url: b.base_url } : {}), outbound_key_set: true };
    settings.set(id, next);
    return HttpResponse.json(next);
  }),

  http.post('*/api/connections/:accountId/website/keys', ({ params }) => {
    const id = String(params.accountId);
    if (!website(id)) return notFound();
    if (!admin()) return forbidden();
    const s = settings.get(id);
    if (!s) return notFound();
    const k = keys();
    settings.set(id, {
      ...s,
      inbound_key_hint: k.inbound_api_key.slice(-4),
      keys_issued_at: new Date().toISOString(),
    });
    return HttpResponse.json(k);
  }),

  // Any channel account (no module).
  http.post('*/api/connections/:accountId/disconnect', ({ params }) => {
    if (!admin()) return forbidden();
    const id = String(params.accountId);
    if (!connectionSeed(id)) return notFound();
    const r = disconnectConnection(id);
    if (!r) return notFound();
    const listed = id.startsWith('ca_') ? 12 + id.length : 0;
    return HttpResponse.json({ connection: r.connection, listings_ended: r.first ? listed : 0 });
  }),
];
