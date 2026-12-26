import { advertisingRoutes } from './routes/advertising.ts';
import { exportAuditEvents, listAuditEvents } from './routes/audit.ts';
import { amazonHealthRoutes } from './routes/amazon-health.ts';
import { amazonRoutes } from './routes/amazon.ts';
import { amazonMessageRoutes } from './routes/amazon-messages.ts';
import { authRoutes } from './routes/auth.ts';
import { catalogueRoutes } from './routes/catalogue.ts';
import { connectionRoutes } from './routes/connections.ts';
import { getDeletionCertificate } from './routes/deletion.ts';
import { ebayServiceRoutes } from './routes/ebay-service.ts';
import { getHealth } from './routes/health.ts';
import { getFile } from './routes/files.ts';
import { financeRoutes } from './routes/finance.ts';
import { financeFigureRoutes } from './routes/finance-figures.ts';
import { financeSourceRoutes } from './routes/finance-sources.ts';
import { forecastRoutes } from './routes/forecast.ts';
import { homeRoutes } from './routes/home.ts';
import { getJob } from './routes/jobs.ts';
import { noteRoutes, reminderRoutes } from './routes/tools.ts';
import { notificationRoutes } from './routes/notifications.ts';
import { ordersRoutes } from './routes/orders.ts';
import { platformRoutes } from './routes/platform.ts';
import { privacyRoutes } from './routes/privacy.ts';
import { profitRoutes } from './routes/profit.ts';
import { shippingRoutes } from './routes/shipping.ts';
import { stockRoutes } from './routes/stock.ts';
import {
  addCompany,
  createCompany,
  createWorkspace,
  getCompany,
  getWorkspaceSettings,
  getWorkspaceSetup,
  listCompanies,
  putWorkspaceSettings,
  putWorkspaceSetupStep,
  updateCompany,
} from './routes/tenancy.ts';
import { userRoutes } from './routes/users.ts';
import { webhookRoutes } from './routes/webhooks.ts';
import { websiteRoutes } from './routes/website.ts';

/**
 * Every route the web app serves. The server registers routes only from this list, and the
 * route walker (packages/testkit) checks every entry. Add new routes here.
 */
export const contractRoutes = [
  getHealth,
  getJob,
  getFile,
  listCompanies,
  getCompany,
  updateCompany,
  addCompany,
  getWorkspaceSettings,
  putWorkspaceSettings,
  getWorkspaceSetup,
  putWorkspaceSetupStep,
  createWorkspace,
  createCompany,
  listAuditEvents,
  exportAuditEvents,
  getDeletionCertificate,
  ...authRoutes,
  ...webhookRoutes,
  ...userRoutes,
  ...privacyRoutes,
  ...notificationRoutes,
  ...platformRoutes,
  ...connectionRoutes,
  ...catalogueRoutes,
  ...stockRoutes,
  ...ordersRoutes,
  ...websiteRoutes,
  ...shippingRoutes,
  ...financeRoutes,
  ...financeSourceRoutes,
  ...financeFigureRoutes,
  ...profitRoutes,
  ...forecastRoutes,
  ...homeRoutes,
  ...advertisingRoutes,
  ...reminderRoutes,
  ...noteRoutes,
  ...amazonRoutes,
  ...amazonHealthRoutes,
  ...ebayServiceRoutes,
  ...amazonMessageRoutes,
] as const;

export type ContractRoutes = typeof contractRoutes;

/** Fixed document info, so openapi.json changes only when the contract does. */
export const OPENAPI_INFO = {
  title: 'OmniBridge API',
  version: '0.1.0',
  description: 'Generated from packages/contract. Do not edit by hand: run `pnpm contract:gen`.',
} as const;
