/*
 * The part of k6 2.3 that load.ts uses. k6 brings these modules itself; `@types/k6` would be one
 * more dependency for one file (ADR-018 allows k6 as an image only).
 */
declare module 'k6' {
  export function sleep(seconds: number): void;
}

declare module 'k6/http' {
  type Callback = object;
  export interface Response {
    status: number;
    body: string | null;
    json(): unknown;
  }
  export interface Params {
    headers?: Record<string, string>;
    tags?: Record<string, string>;
    redirects?: number;
    responseType?: 'text' | 'none';
    timeout?: string;
    responseCallback?: Callback;
  }
  const http: {
    get(url: string, params?: Params): Response;
    request(method: string, url: string, body: string | null, params?: Params): Response;
    expectedStatuses(...statuses: number[]): Callback;
    setResponseCallback(callback: Callback): void;
  };
  export default http;
}

declare module 'k6/crypto' {
  export function hmac(
    algorithm: 'sha256',
    secret: string,
    data: string,
    outputEncoding: 'hex',
  ): string;
}

declare module 'k6/data' {
  /** One copy in memory for all virtual users. */
  export class SharedArray<T> {
    constructor(name: string, load: () => T[]);
    readonly length: number;
    readonly [index: number]: T;
  }
}

declare module 'k6/execution' {
  const exec: {
    vu: { idInTest: number; iterationInScenario: number };
    scenario: { iterationInTest: number };
  };
  export default exec;
}

declare module 'k6/metrics' {
  export class Trend {
    constructor(name: string, isTime?: boolean);
    add(value: number): void;
  }
  export class Counter {
    constructor(name: string);
    add(value: number): void;
  }
}
