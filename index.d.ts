export type HttpMethod = "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE";

export type StorageMode = "session" | "local" | "memory";

export interface ApiClayStorageAdapter {
  getItem(key: string): string | null | Promise<string | null>;
  setItem(key: string, value: string): void | Promise<void>;
  removeItem(key: string): void | Promise<void>;
}

export interface ApiClayAttestationProvider {
  attestRegistration(nonce: string, appId: string): Promise<Record<string, unknown>>;
  attestSwap?(nonce: string, appId: string, deviceId: string): Promise<Record<string, unknown>>;
  resetKey?(): Promise<void>;
}

export interface ApiClayStartOptions {
  appId: string;
  baseUrl?: string;
  appVersion?: string;
  fetchImpl?: typeof fetch | null;
  timeoutMs?: number;
  maxRetries?: number;
  allowInsecureHttp?: boolean;
  storage?: StorageMode | ApiClayStorageAdapter;
  attestationProvider?: ApiClayAttestationProvider | null;
  attestationMode?: "auto" | "required" | "off";
}

export interface ApiClayCallOptions {
  method?: HttpMethod;
  headers?: Record<string, string>;
  body?: unknown;
  requestId?: string;
  timeoutMs?: number;
  maxRetries?: number;
  retryUnsafe?: boolean;
  signal?: AbortSignal;
}

export interface ApiClayExtractBatchItem<T = unknown> {
  ok: boolean;
  urls: string[];
  data?: T;
  error?: unknown;
}

export interface ApiClayExtractBatchResult<T = unknown> {
  batched: true;
  results: Array<ApiClayExtractBatchItem<T>>;
}

export class ApiClayError extends Error {
  readonly code: string;
  readonly status: number;
  readonly retryAfter: number;
  constructor(code: string, message?: string, status?: number, retryAfter?: number);
}

export function validateAppId(raw: string): string;
export function validateBaseUrl(raw?: string, allowInsecureHttp?: boolean): string;
export function validateAppVersion(raw?: string): string;
export function validateRoute(raw: string): string;
export function validateMethod(raw?: string): HttpMethod;
export function parseRetryAfter(value: string | null | undefined, nowMs?: number): number;

export interface ApiClayClientOptions {
  clockMs?: () => number;
  random?: () => number;
}

export class ApiClayClient {
  constructor(options?: ApiClayClientOptions);
  start(options: ApiClayStartOptions): this;
  stop(): void;
  call<T = unknown>(
    route: string,
    params?: Record<string, unknown>,
    options?: ApiClayCallOptions
  ): Promise<T>;
}

export const ApiClay: ApiClayClient;
export default ApiClay;
