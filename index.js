/**
 * @apiclay/web — ApiClay Customer Backend SDK for Web apps (and shared core for JS SDKs).
 *
 * Security & reliability invariants:
 *   - Public App ID only (`^app_[A-Za-z0-9_-]{1,60}$`), never secret API keys.
 *   - HTTPS enforced by default (`allowInsecureHttp` opt-in for local development only).
 *   - Strict route validation blocking client-side `..` traversal, `?`/`#`, and encoded bypasses.
 *   - In-memory pass cache + pluggable storage (`"session"` | `"local"` | `"memory"` | custom async store).
 *   - Singleflight auth coalescing + `navigator.locks` / `BroadcastChannel` cross-tab coordination.
 *   - Server `Date` clock-skew adjustment for 24h pre-expiry `/v1/client-apps/swap`.
 *   - Full `/v1/client-apps/nonce` + attestation hook + `ATTESTATION_REQUIRED` / `AUTH_FAILED` recovery.
 *   - Non-blocking per-second departure pacing (no concurrency=1 head-of-line blocking) + timeouts.
 *   - Gateway-accurate `/apiclay/extract` POST batching (cap 20 URLs, cost=len(urls), abort on fatal errors).
 */

const DEFAULT_BASE_URL = "https://api.apiclay.com";
const STORAGE_PREFIX = "apiclay_pass_v1:";
const QUEUE_LOCK_PREFIX = "apiclay_q_next_v1:";
const APP_ID_RE = /^app_[A-Za-z0-9_-]{1,60}$/;
const REQUEST_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const FORBIDDEN_ROUTE_PCT_RE = /%(?:2e|2f|5c|25|00|3f|23|3b)/i;
const CTRL_OR_NON_LATIN1_RE = /[\x00-\x1f\x7f]|[^\x00-\xff]/;
const ALLOWED_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);
const FORBIDDEN_CUSTOM_HEADERS = new Set([
  "authorization",
  "x-apiclay-app-id",
  "host",
  "content-length",
  "connection",
  "transfer-encoding",
]);
const FATAL_BATCH_ERROR_CODES = new Set([
  "INSUFFICIENT_BALANCE",
  "APP_PAUSED",
  "BLOCKED",
  "ORIGIN_NOT_ALLOWED",
  "RATE_LIMIT_REACHED",
  "ATTESTATION_REQUIRED",
  "ATTESTATION_FAILED",
  "APP_NOT_FOUND",
]);
const MAX_BODY_BYTES = 256 * 1024;
const EXTRACT_MAX_URLS = 20;
const DEFAULT_TIMEOUT_MS = 30_000;
const SWAP_BEFORE_EXPIRY_SEC = 86_400;
const FALLBACK_PASS_TTL_SEC = 7 * 86_400;
const SWAP_BACKOFF_BASE_SEC = 10;
const SWAP_BACKOFF_MAX_SEC = 1800;
const SWAP_BACKOFF_JITTER_CAP_MS = 30_000;
const DEAD_PASS_ERROR_CODES = new Set([
  "PASS_INVALID",
  "PASS_EXPIRED",
  "DEVICE_UNKNOWN",
  "AUTH_FAILED",
  "ATTESTATION_REQUIRED",
]);
const FATAL_SWAP_ERROR_CODES = new Set([
  "APP_PAUSED",
  "BLOCKED",
  "ORIGIN_NOT_ALLOWED",
  "ACCOUNT_INACTIVE",
]);
const textEncoder = new TextEncoder();

// Adds the likely fix to an error the app developer sees in the console. The
// error code stays the same. Browsers hide why they blocked a call, so a blocked
// website looks like any other network error.
function addHint(err) {
  if (!(err instanceof ApiClayError) || (err.code !== "NETWORK_ERROR" && err.code !== "ORIGIN_NOT_ALLOWED")) return err;
  let hint = "";
  if (typeof globalThis.document !== "undefined") {
    const origin = String(globalThis.location?.origin || "");
    if (origin.startsWith("https://")) {
      hint = `If ${origin} is not in this app's websites, add it at https://apiclay.com/dashboard/client-apps`;
    }
  } else if (err.code === "ORIGIN_NOT_ALLOWED" && globalThis.process?.versions?.node) {
    hint = "@apiclay/web runs only in the browser. Call it from a browser component ('use client' in Next.js), not from server code";
  }
  if (hint && !err.message.includes(hint)) err.message = `${err.message.replace(/[.\s]+$/, "")}. ${hint}.`;
  return err;
}

function isDeadPassResponse(status, code) {
  return (status === 401 || status === 403) && DEAD_PASS_ERROR_CODES.has(String(code || ""));
}

function isFatalSwapError(status, code) {
  return status === 403 && FATAL_SWAP_ERROR_CODES.has(String(code || ""));
}

function parseBodyRetryAfter(data) {
  const n = Number(data?.retry_after);
  return Number.isFinite(n) && n > 0 ? Math.ceil(n) : 0;
}

export class ApiClayError extends Error {
  constructor(code, message, status, retryAfter = 0) {
    super(message || code);
    this.name = "ApiClayError";
    this.code = String(code || "API_ERROR");
    this.status = Number.isFinite(Number(status)) ? Number(status) : 0;
    this.retryAfter = Number.isFinite(Number(retryAfter)) && Number(retryAfter) > 0 ? Number(retryAfter) : 0;
  }
}

export function validateAppId(raw) {
  if (typeof raw !== "string") {
    throw new TypeError("ApiClay.start requires a valid public appId (app_...)");
  }
  const trimmed = raw.trim();
  if (!APP_ID_RE.test(trimmed)) {
    throw new TypeError("ApiClay.start requires a valid public appId matching ^app_[A-Za-z0-9_-]{1,60}$");
  }
  return trimmed;
}

export function validateBaseUrl(raw, allowInsecureHttp = false) {
  const input = String(raw == null || raw === "" ? DEFAULT_BASE_URL : raw).trim();
  let parsed;
  try {
    parsed = new URL(input);
  } catch (_) {
    throw new TypeError(`Invalid ApiClay baseUrl: "${input}"`);
  }
  if (parsed.protocol !== "https:" && !(allowInsecureHttp && parsed.protocol === "http:")) {
    throw new TypeError(
      `ApiClay baseUrl must use https:// (got "${parsed.protocol}"). Pass allowInsecureHttp: true only for local development.`
    );
  }
  if (parsed.username || parsed.password) {
    throw new TypeError("ApiClay baseUrl must not include embedded credentials");
  }
  if (parsed.search || parsed.hash) {
    throw new TypeError("ApiClay baseUrl must not include query parameters or fragments");
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${cleanPath}`;
}

export function validateAppVersion(raw) {
  if (raw == null || raw === "") return "";
  const str = String(raw).trim();
  if (!str) return "";
  if (CTRL_OR_NON_LATIN1_RE.test(str)) {
    throw new TypeError("ApiClay appVersion contains invalid header characters");
  }
  return str.slice(0, 64);
}

export function validateRoute(raw) {
  if (typeof raw !== "string") {
    throw new TypeError("ApiClay.call requires a non-empty route string");
  }
  const trimmed = raw.trim().replace(/^\/+/, "").replace(/\/+$/, "");
  if (!trimmed) {
    throw new TypeError("ApiClay.call requires a non-empty route string");
  }
  if (/[\x00-\x20\x7f]/.test(trimmed)) {
    throw new TypeError("ApiClay route must not contain whitespace or control characters");
  }
  if (trimmed.includes("?") || trimmed.includes("#") || trimmed.includes("\\")) {
    throw new TypeError("ApiClay route must not contain '?', '#', or '\\'; pass query parameters via params");
  }
  if (trimmed.includes("//") || FORBIDDEN_ROUTE_PCT_RE.test(trimmed)) {
    throw new TypeError("ApiClay route contains disallowed path or percent-encoded traversal sequences");
  }
  const segments = trimmed.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") {
      throw new TypeError("ApiClay route must not contain '.' or '..' path traversal segments");
    }
  }
  return trimmed;
}

export function validateMethod(raw) {
  const method = String(raw || "GET").trim().toUpperCase();
  if (!ALLOWED_METHODS.has(method)) {
    throw new TypeError(`Unsupported HTTP method "${method}". Allowed: ${Array.from(ALLOWED_METHODS).join(", ")}`);
  }
  return method;
}

export function parseRetryAfter(value, nowMs = Date.now()) {
  if (value == null) return 0;
  const s = String(value).trim();
  if (!s) return 0;
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const n = Number(s);
    return Number.isFinite(n) && n > 0 ? Math.ceil(n) : 0;
  }
  const targetMs = Date.parse(s);
  if (!Number.isFinite(targetMs)) return 0;
  const deltaSec = Math.ceil((targetMs - nowMs) / 1000);
  return deltaSec > 0 ? deltaSec : 0;
}

function parseDateHeaderOffsetSec(headers, nowMs = Date.now()) {
  try {
    const raw = headers?.get?.("Date") ?? headers?.get?.("date");
    if (!raw) return null;
    const serverMs = Date.parse(raw);
    if (!Number.isFinite(serverMs)) return null;
    return Math.floor(serverMs / 1000) - Math.floor(nowMs / 1000);
  } catch (_) {
    return null;
  }
}

function validateCustomHeaders(rawHeaders) {
  const out = {};
  if (!rawHeaders || typeof rawHeaders !== "object") return out;
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (v === undefined || v === null) continue;
    const name = String(k).trim();
    if (!HEADER_NAME_RE.test(name)) {
      throw new TypeError(`Invalid HTTP header name: "${name}"`);
    }
    if (FORBIDDEN_CUSTOM_HEADERS.has(name.toLowerCase())) {
      throw new TypeError(`Header "${name}" cannot be overridden via options.headers`);
    }
    const val = String(v);
    if (CTRL_OR_NON_LATIN1_RE.test(val)) {
      throw new TypeError(`Invalid characters in HTTP header "${name}"`);
    }
    out[name] = val;
  }
  return out;
}

function sleepAbortable(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) {
    return Promise.reject(new ApiClayError("REQUEST_ABORTED", "Request was aborted", 0));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new ApiClayError("REQUEST_ABORTED", "Request was aborted", 0));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

function resolveBrowserStorage(mode) {
  if (mode === "memory") return null;
  if (mode && typeof mode === "object") {
    if (
      typeof mode.getItem === "function" &&
      typeof mode.setItem === "function" &&
      typeof mode.removeItem === "function"
    ) {
      return mode;
    }
    throw new TypeError("ApiClay storage adapter must implement getItem, setItem, and removeItem");
  }
  if (mode === "local") {
    try {
      return typeof globalThis.localStorage !== "undefined" ? globalThis.localStorage : null;
    } catch (_) {
      return null;
    }
  }
  // Default "session": avoids indefinite cross-session plaintext localStorage XSS exposure.
  try {
    return typeof globalThis.sessionStorage !== "undefined" ? globalThis.sessionStorage : null;
  } catch (_) {
    return null;
  }
}

function isValidPassRecord(rec) {
  return Boolean(
    rec &&
      typeof rec.pass === "string" &&
      rec.pass.length > 0 &&
      Number.isFinite(Number(rec.expiresAt)) &&
      Number(rec.expiresAt) > 0
  );
}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

export class ApiClayClient {
  constructor({ clockMs = null, random = null } = {}) {
    this._appId = "";
    this._baseUrl = DEFAULT_BASE_URL;
    this._appVersion = "";
    this._allowInsecureHttp = false;
    this._timeoutMs = DEFAULT_TIMEOUT_MS;
    this._maxRetries = 1;
    this._fetch = (...args) => {
      if (typeof globalThis.fetch !== "function") {
        return Promise.reject(new ApiClayError("FETCH_UNAVAILABLE", "No fetch implementation available", 0));
      }
      return globalThis.fetch(...args);
    };
    this._clockMs = typeof clockMs === "function" ? clockMs : () => Date.now();
    this._random = typeof random === "function" ? random : () => Math.random();
    this._storageMode = "session";
    this._storage = null;
    this._attestationProvider = null;
    this._attestationMode = "auto";
    this._perSecondLimit = 2;
    this._memPass = null;
    this._inFlightAuth = null;
    this._serverClockOffsetSec = 0;
    this._swapFailureCount = 0;
    this._swapNextRetryAtMs = 0;
    this._paceChain = Promise.resolve();
    this._nextSlotAt = 0;
    this._channel = null;
  }

  start({
    appId,
    baseUrl = DEFAULT_BASE_URL,
    appVersion = "",
    fetchImpl = null,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxRetries = 1,
    allowInsecureHttp = false,
    storage = "session",
    attestationProvider = null,
    attestationMode = "auto",
  } = {}) {
    const cleanAppId = validateAppId(appId);
    const cleanBaseUrl = validateBaseUrl(baseUrl, Boolean(allowInsecureHttp));
    const cleanVersion = validateAppVersion(appVersion);
    const parsedTimeout = Number(timeoutMs);
    if (!Number.isFinite(parsedTimeout) || parsedTimeout <= 0) {
      throw new TypeError("ApiClay timeoutMs must be a positive number");
    }
    const parsedRetries = Number(maxRetries);
    if (!Number.isInteger(parsedRetries) || parsedRetries < 0 || parsedRetries > 5) {
      throw new TypeError("ApiClay maxRetries must be an integer between 0 and 5");
    }
    if (attestationProvider !== null && attestationProvider !== undefined) {
      if (typeof attestationProvider !== "object" || typeof attestationProvider.attestRegistration !== "function") {
        throw new TypeError("ApiClay attestationProvider must implement attestRegistration(nonce, appId)");
      }
    }
    const cleanAttMode = String(attestationMode || "auto").toLowerCase();
    if (!["auto", "required", "off"].includes(cleanAttMode)) {
      throw new TypeError('ApiClay attestationMode must be "auto", "required", or "off"');
    }

    const identityChanged = this._appId !== cleanAppId || this._baseUrl !== cleanBaseUrl;
    this.stop();

    this._appId = cleanAppId;
    this._baseUrl = cleanBaseUrl;
    this._appVersion = cleanVersion;
    this._allowInsecureHttp = Boolean(allowInsecureHttp);
    this._timeoutMs = Math.floor(parsedTimeout);
    this._maxRetries = parsedRetries;
    this._storageMode = storage;
    this._storage = resolveBrowserStorage(storage);
    this._attestationProvider = attestationProvider || null;
    this._attestationMode = cleanAttMode;
    // Native apps pass their own fetch; the website hints do not apply to them.
    this._hints = typeof fetchImpl !== "function";
    this._fetch =
      typeof fetchImpl === "function"
        ? fetchImpl
        : (...args) => {
            if (typeof globalThis.fetch !== "function") {
              return Promise.reject(new ApiClayError("FETCH_UNAVAILABLE", "No fetch implementation available", 0));
            }
            return globalThis.fetch(...args);
          };

    if (identityChanged) {
      this._memPass = null;
      this._inFlightAuth = null;
      this._perSecondLimit = 2;
      this._nextSlotAt = 0;
      this._serverClockOffsetSec = 0;
      this._swapFailureCount = 0;
      this._swapNextRetryAtMs = 0;
    }

    if (typeof globalThis.BroadcastChannel !== "undefined") {
      try {
        this._channel = new globalThis.BroadcastChannel(`apiclay-rate:${this._appId}`);
        this._channel.unref?.();
        this._channel.onmessage = (ev) => {
          const msg = ev?.data;
          if (!msg || typeof msg !== "object") return;
          if (Number.isFinite(msg.nextSlotAt) && msg.nextSlotAt > this._nextSlotAt) {
            this._nextSlotAt = msg.nextSlotAt;
          }
          if (msg.type === "passUpdated" && isValidPassRecord(msg.record)) {
            this._memPass = msg.record;
            this._swapFailureCount = 0;
            this._swapNextRetryAtMs = 0;
            if (msg.record.perSecondLimit > 0) this._perSecondLimit = msg.record.perSecondLimit;
          } else if (msg.type === "passCleared") {
            this._memPass = null;
            this._swapFailureCount = 0;
            this._swapNextRetryAtMs = 0;
          } else if (msg.type === "swapBackoff") {
            if (Number.isFinite(msg.nextRetryAtMs) && msg.nextRetryAtMs > this._swapNextRetryAtMs) {
              this._swapNextRetryAtMs = msg.nextRetryAtMs;
            }
            if (Number.isInteger(msg.failures) && msg.failures > this._swapFailureCount) {
              this._swapFailureCount = msg.failures;
            }
          }
        };
      } catch (_) {
        this._channel = null;
      }
    }
    return this;
  }

  stop() {
    if (this._channel) {
      try {
        this._channel.close();
      } catch (_) {}
      this._channel = null;
    }
  }

  _storageKey() {
    return `${STORAGE_PREFIX}${this._appId}@${this._baseUrl}`;
  }

  _queueKey() {
    return `${QUEUE_LOCK_PREFIX}${this._appId}`;
  }

  async _readStoredPass() {
    if (isValidPassRecord(this._memPass)) {
      return this._memPass;
    }
    if (!this._storage) return null;
    try {
      const raw = await this._storage.getItem(this._storageKey());
      if (!raw) return null;
      const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
      if (isValidPassRecord(parsed)) {
        this._memPass = parsed;
        if (parsed.perSecondLimit > 0) this._perSecondLimit = parsed.perSecondLimit;
        return parsed;
      }
      return null;
    } catch (_) {
      return null;
    }
  }

  async _writeStoredPass(record) {
    if (!isValidPassRecord(record)) {
      throw new ApiClayError("AUTH_FAILED", "Invalid pass response from server", 502);
    }
    this._memPass = record;
    this._swapFailureCount = 0;
    this._swapNextRetryAtMs = 0;
    if (record.perSecondLimit > 0) this._perSecondLimit = record.perSecondLimit;
    if (this._storage) {
      try {
        await this._storage.setItem(this._storageKey(), JSON.stringify(record));
      } catch (_) {}
    }
    if (this._channel) {
      try {
        this._channel.postMessage({ type: "passUpdated", record });
      } catch (_) {}
    }
  }

  async _clearStoredPass() {
    this._memPass = null;
    this._swapFailureCount = 0;
    this._swapNextRetryAtMs = 0;
    if (this._storage) {
      try {
        await this._storage.removeItem(this._storageKey());
      } catch (_) {}
    }
    if (this._channel) {
      try {
        this._channel.postMessage({ type: "passCleared" });
      } catch (_) {}
    }
  }

  _recordSwapBackoff(retryAfterSec = 0) {
    this._swapFailureCount += 1;
    const serverWait =
      Number.isFinite(Number(retryAfterSec)) && Number(retryAfterSec) > 0
        ? Math.ceil(Number(retryAfterSec))
        : 0;
    const baseSec = Math.max(SWAP_BACKOFF_BASE_SEC, serverWait);
    const shift = Math.min(this._swapFailureCount - 1, 10);
    const backoffSec = Math.max(
      serverWait,
      Math.min(SWAP_BACKOFF_MAX_SEC, baseSec * 2 ** shift)
    );
    const jitterCapMs = Math.min(SWAP_BACKOFF_JITTER_CAP_MS, Math.floor(backoffSec * 250));
    const jitterMs = jitterCapMs > 0 ? Math.floor(this._random() * jitterCapMs) : 0;
    const nextRetryAtMs = this._clockMs() + backoffSec * 1000 + jitterMs;
    if (nextRetryAtMs > this._swapNextRetryAtMs) {
      this._swapNextRetryAtMs = nextRetryAtMs;
    }
    if (this._channel) {
      try {
        this._channel.postMessage({
          type: "swapBackoff",
          nextRetryAtMs: this._swapNextRetryAtMs,
          failures: this._swapFailureCount,
        });
      } catch (_) {}
    }
  }

  _nowServerSec() {
    return Math.floor(this._clockMs() / 1000) + this._serverClockOffsetSec;
  }

  _updateClockOffset(res) {
    const offset = parseDateHeaderOffsetSec(res?.headers, this._clockMs());
    if (offset !== null) {
      this._serverClockOffsetSec = offset;
    }
  }

  async _withCrossTabLock(name, fn) {
    const locks = globalThis.navigator?.locks;
    if (locks && typeof locks.request === "function") {
      try {
        return await locks.request(name, fn);
      } catch (_) {
        // Fall through if Web Locks is disallowed in this context (e.g., opaque origin)
      }
    }
    return fn();
  }

  async _fetchWithTimeout(url, init, timeoutMs, callerSignal) {
    const effectiveTimeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
      ? Number(timeoutMs)
      : this._timeoutMs;
    if (callerSignal?.aborted) {
      throw new ApiClayError("REQUEST_ABORTED", "Request was aborted", 0);
    }
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    let timedOut = false;
    let timer = null;
    const onCallerAbort = () => {
      controller?.abort();
    };
    if (controller) {
      callerSignal?.addEventListener?.("abort", onCallerAbort, { once: true });
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, effectiveTimeout);
      timer.unref?.();
    }
    try {
      const res = await this._fetch(url, controller ? { ...init, signal: controller.signal } : init);
      this._updateClockOffset(res);
      return res;
    } catch (err) {
      if (err instanceof ApiClayError) throw err;
      if (timedOut) {
        throw new ApiClayError("REQUEST_TIMEOUT", `Request timed out after ${effectiveTimeout}ms`, 408);
      }
      if (callerSignal?.aborted || err?.name === "AbortError") {
        throw new ApiClayError("REQUEST_ABORTED", "Request was aborted", 0);
      }
      throw new ApiClayError("NETWORK_ERROR", err?.message || "Network request failed", 0);
    } finally {
      if (timer) clearTimeout(timer);
      callerSignal?.removeEventListener?.("abort", onCallerAbort);
    }
  }

  async _fetchNonce(timeoutMs, signal) {
    const res = await this._fetchWithTimeout(
      `${this._baseUrl}/v1/client-apps/nonce`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-ApiClay-App-Id": this._appId,
        },
        body: JSON.stringify({ app_id: this._appId }),
      },
      timeoutMs,
      signal
    );
    const data = await this._readJsonSafe(res);
    if (!res.ok) {
      const retryAfter = parseRetryAfter(res.headers?.get?.("Retry-After"), this._clockMs());
      throw new ApiClayError(
        data?.code || "AUTH_FAILED",
        data?.message || "Failed to issue attestation nonce",
        res.status,
        retryAfter
      );
    }
    if (!data || typeof data.nonce !== "string" || !data.nonce) {
      throw new ApiClayError("AUTH_FAILED", "Invalid nonce response from server", 502);
    }
    return data.nonce;
  }

  async _readJsonSafe(res) {
    try {
      if (typeof res?.json === "function") {
        return await res.json();
      }
    } catch (_) {}
    return null;
  }

  async _ensurePass({ forceRegister = false, requireAttestation = false, timeoutMs, signal } = {}) {
    if (!this._appId) {
      throw new ApiClayError("NOT_CONFIGURED", "Call ApiClay.start({ appId }) before ApiClay.call(...)", 0);
    }
    if (!forceRegister && !requireAttestation) {
      const existing = await this._readStoredPass();
      if (existing) {
        const nowSec = this._nowServerSec();
        if (
          existing.expiresAt - nowSec > SWAP_BEFORE_EXPIRY_SEC ||
          (existing.expiresAt > nowSec && this._clockMs() < this._swapNextRetryAtMs)
        ) {
          return existing;
        }
      }
    }
    if (this._inFlightAuth) {
      const pending = await this._inFlightAuth;
      if (!forceRegister && (!requireAttestation || pending?.attested)) {
        return pending;
      }
    }
    const authTask = this._withCrossTabLock(`apiclay-auth:${this._appId}`, async () => {
      let needAttestation = requireAttestation;
      if (!forceRegister) {
        const stored = await this._readStoredPass();
        if (stored) {
          const nowSec = this._nowServerSec();
          const attOk = !needAttestation || Boolean(stored.attested);
          if (attOk && stored.expiresAt - nowSec > SWAP_BEFORE_EXPIRY_SEC) {
            return stored;
          }
          if (attOk && stored.expiresAt > nowSec) {
            if (this._clockMs() < this._swapNextRetryAtMs) {
              return stored;
            }
            const swapped = await this._swapPass(stored, { timeoutMs, signal });
            if (swapped.record) return swapped.record;
            if (swapped.requireAttestation) {
              needAttestation = true;
            }
          }
        }
      }
      return this._registerDevice({ requireAttestation: needAttestation, timeoutMs, signal });
    });

    this._inFlightAuth = authTask;
    try {
      return await authTask;
    } finally {
      if (this._inFlightAuth === authTask) {
        this._inFlightAuth = null;
      }
    }
  }

  async _registerDevice({ requireAttestation = false, timeoutMs, signal } = {}) {
    const wantAttestation =
      this._attestationMode === "required" ||
      requireAttestation ||
      (this._attestationMode === "auto" && this._attestationProvider !== null);

    if (wantAttestation && !this._attestationProvider) {
      throw new ApiClayError(
        "ATTESTATION_REQUIRED",
        "Phone check is enabled; configure attestationProvider in ApiClay.start(...)",
        403
      );
    }

    const attemptRegister = async (useAttestation) => {
      const payload = { app_id: this._appId };
      if (useAttestation) {
        const nonce = await this._fetchNonce(timeoutMs, signal);
        const attestation = await this._attestationProvider.attestRegistration(nonce, this._appId);
        if (!isPlainObject(attestation)) {
          throw new ApiClayError("ATTESTATION_FAILED", "attestationProvider.attestRegistration must return an object", 403);
        }
        payload.nonce = nonce;
        payload.attestation = attestation;
      }
      const res = await this._fetchWithTimeout(
        `${this._baseUrl}/v1/client-apps/device`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-ApiClay-App-Id": this._appId,
          },
          body: JSON.stringify(payload),
        },
        timeoutMs,
        signal
      );
      const data = await this._readJsonSafe(res);
      if (!res.ok) {
        const retryAfter = parseRetryAfter(res.headers?.get?.("Retry-After"), this._clockMs());
        throw new ApiClayError(
          data?.code || "AUTH_FAILED",
          data?.message || "Failed to register device",
          res.status,
          retryAfter
        );
      }
      if (!data || typeof data.pass !== "string" || !data.pass) {
        throw new ApiClayError("AUTH_FAILED", "Server returned an invalid device pass", 502);
      }
      const expiresAt = Number(data.expires_at);
      const limit = Number(data.per_second_limit);
      const record = {
        pass: data.pass,
        deviceId: typeof data.device_id === "string" ? data.device_id : "",
        expiresAt: Number.isFinite(expiresAt) && expiresAt > 0 ? expiresAt : this._nowServerSec() + FALLBACK_PASS_TTL_SEC,
        perSecondLimit: Number.isFinite(limit) && limit > 0 ? limit : 2,
        attested: Boolean(useAttestation),
      };
      await this._writeStoredPass(record);
      return record;
    };

    try {
      return await attemptRegister(wantAttestation);
    } catch (err) {
      if (
        err instanceof ApiClayError &&
        err.status === 403 &&
        (err.code === "ATTESTATION_FAILED" || err.code === "ATTESTATION_REQUIRED") &&
        this._attestationProvider
      ) {
        if (!wantAttestation && this._attestationMode !== "off") {
          return attemptRegister(true);
        }
        if (wantAttestation && typeof this._attestationProvider.resetKey === "function") {
          await this._attestationProvider.resetKey();
          return attemptRegister(true);
        }
      }
      throw err;
    }
  }

  async _swapPass(currentRecord, { timeoutMs, signal } = {}) {
    const payload = {};
    const useAttestation =
      Boolean(currentRecord.attested) &&
      this._attestationProvider !== null &&
      typeof this._attestationProvider.attestSwap === "function";

    let res;
    try {
      if (useAttestation) {
        const nonce = await this._fetchNonce(timeoutMs, signal);
        const attestation = await this._attestationProvider.attestSwap(nonce, this._appId, currentRecord.deviceId);
        if (!isPlainObject(attestation)) {
          this._recordSwapBackoff(0);
          return { record: currentRecord };
        }
        payload.nonce = nonce;
        payload.attestation = attestation;
      }

      res = await this._fetchWithTimeout(
        `${this._baseUrl}/v1/client-apps/swap`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${currentRecord.pass}`,
            "X-ApiClay-App-Id": this._appId,
          },
          body: JSON.stringify(payload),
        },
        timeoutMs,
        signal
      );
    } catch (err) {
      if (err instanceof ApiClayError) {
        if (err.code === "REQUEST_ABORTED" || isFatalSwapError(err.status, err.code)) {
          throw err;
        }
        this._recordSwapBackoff(err.retryAfter);
        return { record: currentRecord };
      }
      this._recordSwapBackoff(0);
      return { record: currentRecord };
    }

    const data = await this._readJsonSafe(res);
    if (!res.ok) {
      const code = typeof data?.code === "string" ? data.code : "";
      if (isFatalSwapError(res.status, code)) {
        throw new ApiClayError(code, data?.message || "Client App access denied", res.status);
      }
      if (isDeadPassResponse(res.status, code)) {
        await this._clearStoredPass();
        return { record: null, requireAttestation: code === "ATTESTATION_REQUIRED" };
      }
      const retryAfter = Math.max(
        parseRetryAfter(res.headers?.get?.("Retry-After"), this._clockMs()),
        parseBodyRetryAfter(data)
      );
      this._recordSwapBackoff(retryAfter);
      return { record: currentRecord };
    }
    if (!data || typeof data.pass !== "string" || !data.pass) {
      this._recordSwapBackoff(parseBodyRetryAfter(data));
      return { record: currentRecord };
    }
    const expiresAt = Number(data.expires_at);
    const limit = Number(data.per_second_limit);
    const record = {
      pass: data.pass,
      deviceId: typeof data.device_id === "string" ? data.device_id : currentRecord.deviceId,
      expiresAt: Number.isFinite(expiresAt) && expiresAt > 0 ? expiresAt : this._nowServerSec() + FALLBACK_PASS_TTL_SEC,
      perSecondLimit: Number.isFinite(limit) && limit > 0 ? limit : this._perSecondLimit,
      attested: Boolean(useAttestation || currentRecord.attested),
    };
    await this._writeStoredPass(record);
    return { record };
  }

  // Non-blocking departure slot pacer: reserves a departure timestamp without holding
  // the queue across network round-trips (eliminates concurrency=1 HOL blocking).
  async _acquireSlot(cost = 1, signal = null) {
    const units = Math.max(1, Math.floor(Number(cost) || 1));
    const reserve = this._paceChain.then(() =>
      this._withCrossTabLock(`apiclay-pace:${this._appId}`, async () => {
        const intervalMs = Math.ceil((1000 * units) / Math.max(1, this._perSecondLimit));
        let sharedNext = this._nextSlotAt;
        if (this._storageMode === "local" && this._storage) {
          try {
            const raw = await this._storage.getItem(this._queueKey());
            const v = Number(raw || "0");
            if (Number.isFinite(v) && v > sharedNext) sharedNext = v;
          } catch (_) {}
        }
        const now = Date.now();
        const waitMs = Math.max(0, sharedNext - now);
        const nextSlot = Math.max(now, sharedNext) + intervalMs;
        this._nextSlotAt = nextSlot;
        if (this._storageMode === "local" && this._storage) {
          try {
            await this._storage.setItem(this._queueKey(), String(nextSlot));
          } catch (_) {}
        }
        if (this._channel) {
          try {
            this._channel.postMessage({ nextSlotAt: nextSlot });
          } catch (_) {}
        }
        return waitMs;
      })
    );
    this._paceChain = reserve.catch(() => {});
    const waitMs = await reserve;
    if (waitMs > 0) {
      await sleepAbortable(waitMs, signal);
    }
  }

  async call(route, params = {}, options = {}) {
    try {
      return await this._call(route, params, options);
    } catch (err) {
      throw this._hints ? addHint(err) : err;
    }
  }

  async _call(route, params, options) {
    const cleanRoute = validateRoute(route);
    const isExtract = cleanRoute.toLowerCase() === "apiclay/extract";
    const hasExtractUrls = isExtract && Array.isArray(params?.urls);

    if (hasExtractUrls) {
      if (params.urls.length === 0) {
        throw new TypeError("apiclay/extract urls array must contain at least 1 URL");
      }
      // Ensure pass is loaded first so _perSecondLimit reflects server policy, not default 2.
      await this._ensurePass({ timeoutMs: options.timeoutMs, signal: options.signal });
      const chunkSize = Math.min(EXTRACT_MAX_URLS, Math.max(1, this._perSecondLimit));
      if (params.urls.length <= chunkSize) {
        return this._callOnce(
          cleanRoute,
          params,
          { ...options, method: "POST" },
          params.urls.length
        );
      }
      const results = [];
      for (let i = 0; i < params.urls.length; i += chunkSize) {
        const slice = params.urls.slice(i, i + chunkSize);
        try {
          const part = await this._callOnce(
            cleanRoute,
            { ...params, urls: slice },
            { ...options, method: "POST" },
            slice.length
          );
          results.push({ ok: true, urls: slice, data: part });
        } catch (err) {
          results.push({ ok: false, urls: slice, error: this._hints ? addHint(err) : err });
          if (err instanceof ApiClayError && (FATAL_BATCH_ERROR_CODES.has(err.code) || err.code === "REQUEST_ABORTED")) {
            break;
          }
        }
      }
      return { batched: true, results };
    }

    const method = validateMethod(options.method || "GET");
    return this._callOnce(cleanRoute, params, { ...options, method }, 1);
  }

  async _parseSuccessBody(res, method) {
    if (method === "HEAD" || res.status === 204 || res.status === 205) {
      return null;
    }
    const ct = String(res.headers?.get?.("Content-Type") || res.headers?.get?.("content-type") || "").toLowerCase();
    if (ct.includes("json")) {
      if (typeof res.text === "function") {
        const text = await res.text();
        if (!text) return null;
        try {
          return JSON.parse(text);
        } catch (_) {
          throw new ApiClayError("INVALID_RESPONSE", "Server returned malformed JSON", res.status);
        }
      }
      return res.json();
    }
    if (ct.startsWith("text/") || ct.includes("xml") || ct.includes("csv") || ct.includes("markdown")) {
      return typeof res.text === "function" ? res.text() : res.json();
    }
    if (!ct) {
      if (typeof res.text === "function") {
        const text = await res.text();
        if (!text) return null;
        try {
          return JSON.parse(text);
        } catch (_) {
          return text;
        }
      }
      return typeof res.json === "function" ? res.json() : null;
    }
    if (typeof res.arrayBuffer === "function") {
      return res.arrayBuffer();
    }
    return typeof res.text === "function" ? res.text() : null;
  }

  async _parseErrorBody(res) {
    if (typeof res?.text === "function") {
      try {
        const raw = await res.text();
        if (!raw) return {};
        try {
          const parsed = JSON.parse(raw);
          return isPlainObject(parsed) ? parsed : {};
        } catch (_) {
          return {};
        }
      } catch (_) {
        return {};
      }
    }
    const parsed = await this._readJsonSafe(res);
    return isPlainObject(parsed) ? parsed : {};
  }

  _buildRequestSpec(cleanRoute, params, options) {
    const method = validateMethod(options.method || "GET");
    const customHeaders = validateCustomHeaders(options.headers);
    if (options.requestId !== undefined && options.requestId !== null && options.requestId !== "") {
      const reqId = String(options.requestId).trim();
      if (!REQUEST_ID_RE.test(reqId)) {
        throw new TypeError("ApiClay requestId must match ^[A-Za-z0-9._-]{1,128}$");
      }
      customHeaders["X-Request-ID"] = reqId;
    }

    let url = `${this._baseUrl}/v1/api/${cleanRoute}`;
    let body;
    if (method === "GET" || method === "HEAD") {
      const qs = new URLSearchParams();
      if (params && typeof params === "object") {
        for (const [k, v] of Object.entries(params)) {
          if (v === undefined || v === null) continue;
          if (Array.isArray(v)) {
            for (const item of v) {
              if (item !== undefined && item !== null) {
                qs.append(k, typeof item === "object" ? JSON.stringify(item) : String(item));
              }
            }
          } else if (typeof v === "object") {
            qs.set(k, JSON.stringify(v));
          } else {
            qs.set(k, String(v));
          }
        }
      }
      const qstr = qs.toString();
      if (qstr) url += `?${qstr}`;
    } else {
      const hasExplicitBody = options.body !== undefined;
      const hasParams = params && typeof params === "object" && Object.keys(params).length > 0;
      if (method !== "DELETE" || hasExplicitBody || hasParams) {
        const payload = hasExplicitBody ? options.body : params || {};
        body = typeof payload === "string" ? payload : JSON.stringify(payload);
        if (textEncoder.encode(body).byteLength > MAX_BODY_BYTES) {
          throw new ApiClayError("BODY_TOO_LARGE", `Request body exceeds ${MAX_BODY_BYTES} byte limit`, 413);
        }
        if (!Object.keys(customHeaders).some((h) => h.toLowerCase() === "content-type")) {
          customHeaders["Content-Type"] = "application/json";
        }
      }
    }
    return { method, url, body, customHeaders };
  }

  async _callOnce(cleanRoute, params, options, cost = 1) {
    const spec = this._buildRequestSpec(cleanRoute, params, options);
    const signal = options.signal || null;
    const timeoutMs = options.timeoutMs;
    const isIdempotent = spec.method === "GET" || spec.method === "HEAD";
    const maxRetries =
      typeof options.maxRetries === "number"
        ? Math.max(0, Math.min(5, Math.floor(options.maxRetries)))
        : isIdempotent || options.retryUnsafe
          ? this._maxRetries
          : 0;

    let attempt = 0;
    while (true) {
      let passRecord = await this._ensurePass({ timeoutMs, signal });
      await this._acquireSlot(cost, signal);

      const exec = async (tok) => {
        const headers = {
          ...spec.customHeaders,
          Authorization: `Bearer ${tok}`,
        };
        if (this._appVersion) headers["X-ApiClay-App-Version"] = this._appVersion;
        return this._fetchWithTimeout(
          spec.url,
          { method: spec.method, headers, body: spec.body },
          timeoutMs,
          signal
        );
      };

      let res;
      try {
        res = await exec(passRecord.pass);
      } catch (err) {
        if (
          attempt < maxRetries &&
          err instanceof ApiClayError &&
          (err.code === "NETWORK_ERROR" || err.code === "REQUEST_TIMEOUT")
        ) {
          attempt++;
          const jitterMs = 100 + Math.floor(Math.random() * 200) * attempt;
          await sleepAbortable(jitterMs, signal);
          continue;
        }
        throw err;
      }

      if (res.ok) {
        return this._parseSuccessBody(res, spec.method);
      }

      let data = await this._parseErrorBody(res);
      if (isDeadPassResponse(res.status, data.code)) {
        const needsAttest = data.code === "ATTESTATION_REQUIRED";
        await this._clearStoredPass();
        passRecord = await this._ensurePass({
          forceRegister: true,
          requireAttestation: needsAttest,
          timeoutMs,
          signal,
        });
        res = await exec(passRecord.pass);
        if (res.ok) {
          return this._parseSuccessBody(res, spec.method);
        }
        data = await this._parseErrorBody(res);
      }

      const retryAfter = parseRetryAfter(res.headers?.get?.("Retry-After"), this._clockMs());
      if (attempt < maxRetries && res.status === 503) {
        attempt++;
        const waitMs = retryAfter > 0 && retryAfter <= 5 ? retryAfter * 1000 : 150 * attempt + Math.floor(Math.random() * 150);
        await sleepAbortable(waitMs, signal);
        continue;
      }
      if (res.status === 402 || data.code === "INSUFFICIENT_BALANCE") {
        throw new ApiClayError("INSUFFICIENT_BALANCE", "Service temporarily unavailable", 402);
      }
      if (res.status === 429) {
        throw new ApiClayError("RATE_LIMIT_REACHED", data.message || "RATE LIMIT reached", 429, retryAfter);
      }
      throw new ApiClayError(data.code || "API_ERROR", data.message || `HTTP ${res.status}`, res.status, retryAfter);
    }
  }
}

export const ApiClay = new ApiClayClient();
export default ApiClay;
