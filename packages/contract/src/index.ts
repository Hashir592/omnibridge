/**
 * The shared API contract: one Zod route registry drives server validation, the committed
 * openapi.json and the typed client (`@omnibridge/contract/client`). See ADR-004.
 */
export const PACKAGE_NAME = '@omnibridge/contract';

export {
  ADMIN_ONLY_TABS,
  AUTH_KINDS,
  MODULE_TOGGLES,
  TABS,
  TICKABLE_TABS,
  type AuthKind,
  type ModuleToggle,
  type RouteMetadata,
  type Tab,
} from './metadata.ts';
export { listQuery, pageOf, PAGE_LIMIT_DEFAULT, PAGE_LIMIT_MAX } from './pagination.ts';
export {
  cappedCount,
  pagedOf,
  pageOffset,
  pageQuery,
  pageResult,
  PAGE_LIMITS,
  PAGE_MAX,
  TOTAL_COUNT_CAP,
  type PageQuery,
} from './pages.ts';
export { API_PREFIX, isRootPath, mountedPath } from './mount.ts';
export { PROBLEM_CONTENT_TYPE, ProblemSchema, type Problem } from './problem.ts';
export { contractRoutes, OPENAPI_INFO, type ContractRoutes } from './registry.ts';
export { getJob, JobProgressSchema, type JobProgress } from './routes/jobs.ts';
export { getFile } from './routes/files.ts';
export {
  AddressSchema,
  CompanyDetailSchema,
  CompanyEditSchema,
  CompanySchema,
  addCompany,
  createCompany,
  createWorkspace,
  getCompany,
  getWorkspaceSettings,
  getWorkspaceSetup,
  listCompanies,
  NewCompanySchema,
  putWorkspaceSettings,
  putWorkspaceSetupStep,
  SETUP_STEPS,
  updateCompany,
  WorkspaceSettingsSchema,
  WorkspaceSetupSchema,
  type Company,
  type CompanyDetail,
  type CompanyEdit,
  type NewCompanyBody,
} from './routes/tenancy.ts';
export { FileDownloadSchema, type FileDownload } from './download.ts';
export {
  assertRouteMetadata,
  ContractError,
  defineRoute,
  HTTP_METHODS,
  routeMetadataProblems,
  type AnyRoute,
  type HttpMethod,
  type RouteDefinition,
  type RouteInput,
  type RouteResult,
} from './route.ts';
export { getHealth, HealthSchema, type Health } from './routes/health.ts';
export * from './routes/users.ts';
export {
  EBAY_ACCOUNT_DELETION_PATH,
  ebayAccountDeletion,
  ebayAccountDeletionChallenge,
  webhookRoutes,
} from './routes/webhooks.ts';
export { getDeletionCertificate } from './routes/deletion.ts';
export {
  confirmErasureRequest,
  createErasureRequest,
  exportSubjectAccess,
  listErasureRequests,
  privacyRoutes,
  retryErasureRequest,
  withdrawErasureRequest,
} from './routes/privacy.ts';
export {
  countUnreadNotifications,
  EmailPreferenceSchema,
  getEmailPreferences,
  setEmailPreferences,
  countUnreadPlatformNotifications,
  listNotifications,
  listPlatformNotifications,
  markAllNotificationsRead,
  markAllPlatformNotificationsRead,
  markNotificationRead,
  markPlatformNotificationRead,
  notificationRoutes,
  NotificationSchema,
  type Notification,
} from './routes/notifications.ts';
export {
  AuditEventSchema,
  auditFilters,
  exportAuditEvents,
  listAuditEvents,
  type AuditEvent,
  type AuditFilters,
} from './routes/audit.ts';
export {
  authRoutes,
  MfaConfirmResultSchema,
  MfaEnrolmentSchema,
  MfaResultSchema,
  ResetTokenInfoSchema,
  SignInResultSchema,
  IncidentSchema,
  WorkspaceChoiceSchema,
  type SessionInfo,
} from './routes/auth.ts';
export * from './routes/platform.ts';
export * from './routes/connections.ts';
export * from './routes/catalogue.ts';
export * from './routes/stock.ts';
export * from './routes/orders.ts';
export * from './routes/website.ts';
export * from './routes/shipping.ts';
export * from './routes/finance.ts';
export * from './routes/finance-sources.ts';
export * from './routes/finance-figures.ts';
export * from './routes/profit.ts';
export * from './routes/forecast.ts';
export * from './routes/home.ts';
export * from './routes/tools.ts';
export * from './routes/amazon.ts';
export * from './routes/amazon-health.ts';
export * from './routes/ebay-service.ts';
export * from './routes/amazon-messages.ts';
export * from './routes/advertising.ts';
export * from './finance-import.ts';
