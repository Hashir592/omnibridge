/**
 * The platform console's mock state that the app's own session code reads (T-0313). Kept apart
 * from platform.ts, which defines MSW handlers, so nothing reached from the app at runtime pulls
 * msw into the production build (T-0304, ADR-046). No msw import here.
 */
import type { Incident } from '../auth/shapes.ts';

/** True once POST /auth/platform succeeded: GET /auth/session then says platform: true. */
let consoleMode = false;
let incident: Incident | null = null;

export const inConsoleMock = () => consoleMode;
export const enterConsoleMock = () => {
  consoleMode = true;
};
/** The incident GET /auth/session carries (PS-032). */
export const mockIncident = () => incident;
export const setMockIncident = (next: Incident | null) => {
  incident = next;
};
export function resetConsoleState(): void {
  consoleMode = false;
  incident = null;
}
