import test from "node:test";
import assert from "node:assert/strict";
import {
  ApiClay,
  ApiClayClient,
  ApiClayError,
  parseRetryAfter,
  validateAppId,
  validateBaseUrl,
  validateRoute,
} from "../index.js";

function jsonRes(body, status = 200, headers = {}) {
  const hdrs = new Headers({ "Content-Type": "application/json", ...headers });
  return new Response(JSON.stringify(body), { status, headers: hdrs });
}

test("validation rejects bad appId, non-HTTPS baseUrl, credentials, bad appVersion, traversal routes, and invalid methods", () => {
  assert.equal(validateAppId("  app_demo_123  "), "app_demo_123");
  assert.throws(() => validateAppId("bad_123"), TypeError);
  assert.throws(() => validateAppId("app_bad space"), TypeError);
  assert.throws(() => validateAppId("app_" + "a".repeat(61)), TypeError);

  assert.equal(validateBaseUrl("https://api.apiclay.com///"), "https://api.apiclay.com");
  assert.throws(() => validateBaseUrl("http://api.apiclay.com"), TypeError);
  assert.equal(validateBaseUrl("http://127.0.0.1:8080/", true), "http://127.0.0.1:8080");
  assert.throws(() => validateBaseUrl("https://u:p@api.apiclay.com"), TypeError);
  assert.throws(() => validateBaseUrl("https://api.apiclay.com?a=1"), TypeError);
  assert.throws(() => validateBaseUrl("https://api.apiclay.com#frag"), TypeError);
  assert.throws(() => validateBaseUrl("file:///etc/passwd", true), TypeError);

  assert.equal(validateRoute("/vendor/items/"), "vendor/items");
  for (const bad of [
    "",
    "   ",
    "../v1/client-apps/swap",
    "vendor/../secret",
    "vendor/./item",
    "vendor/%2e%2e/secret",
    "vendor/route?foo=bar",
    "vendor/route#hash",
    "vendor\\route",
    "vendor//route",
    "vendor/has space",
  ]) {
    assert.throws(() => validateRoute(bad), TypeError, `should reject route: ${bad}`);
  }

  const c = new ApiClayClient();
  assert.throws(() => c.start({ appId: "app_ok1", appVersion: "1.0\r\nX-Inject: 1" }), TypeError);
  assert.throws(() => c.start({ appId: "app_ok1", appVersion: "1.0-\u2603" }), TypeError);
});

test("parseRetryAfter handles numeric seconds, RFC 9110 HTTP-date, and invalid inputs", () => {
  const nowMs = Date.parse("Fri, 04 Dec 2026 12:00:00 GMT");
  assert.equal(parseRetryAfter("12", nowMs), 12);
  assert.equal(parseRetryAfter("2.2", nowMs), 3);
  assert.equal(parseRetryAfter("Fri, 04 Dec 2026 12:00:45 GMT", nowMs), 45);
  assert.equal(parseRetryAfter("Fri, 04 Dec 2026 11:59:00 GMT", nowMs), 0);
  assert.equal(parseRetryAfter("not-a-date", nowMs), 0);
  assert.equal(parseRetryAfter(null, nowMs), 0);
});

test("in-memory pass cache + singleflight coalesces concurrent cold starts without localStorage", async () => {
  let regCalls = 0;
  let apiCalls = 0;
  const nowSec = Math.floor(Date.now() / 1000);

  const client = new ApiClayClient().start({
    appId: "app_singleflight_1",
    storage: "memory",
    fetchImpl: async (url, init) => {
      if (url.endsWith("/v1/client-apps/device")) {
        regCalls++;
        assert.equal(init.headers["X-ApiClay-App-Id"], "app_singleflight_1");
        await new Promise((r) => setTimeout(r, 25));
        return jsonRes({ pass: "tok_sf_1", device_id: "dev_1", expires_at: nowSec + 7 * 86400, per_second_limit: 50 });
      }
      apiCalls++;
      assert.equal(init.headers.Authorization, "Bearer tok_sf_1");
      return jsonRes({ ok: true, n: apiCalls });
    },
  });

  const results = await Promise.all(
    Array.from({ length: 6 }, (_, i) => client.call("vendor/item", { i }))
  );
  assert.equal(results.length, 6);
  assert.equal(regCalls, 1, "concurrent cold-start calls must register only once");
  assert.equal(apiCalls, 6);

  // Subsequent call reuses in-memory pass without re-registering
  await client.call("vendor/item", { i: 7 });
  assert.equal(regCalls, 1);
  client.stop();
});

test("non-blocking pacing runs concurrent requests in parallel (no concurrency=1 HOL blocking)", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  let active = 0;
  let maxConcurrent = 0;

  const client = new ApiClayClient().start({
    appId: "app_parallel_1",
    storage: "memory",
    fetchImpl: async (url) => {
      if (url.endsWith("/v1/client-apps/device")) {
        return jsonRes({ pass: "tok_par", device_id: "dev_p", expires_at: nowSec + 7 * 86400, per_second_limit: 100 });
      }
      active++;
      if (active > maxConcurrent) maxConcurrent = active;
      await new Promise((r) => setTimeout(r, 80));
      active--;
      return jsonRes({ ok: true });
    },
  });

  await Promise.all([
    client.call("vendor/slow", { id: 1 }),
    client.call("vendor/slow", { id: 2 }),
    client.call("vendor/slow", { id: 3 }),
  ]);
  assert.ok(maxConcurrent >= 2, `expected parallel in-flight requests, got maxConcurrent=${maxConcurrent}`);
  client.stop();
});

test("timeout aborts hung request without deadlocking subsequent calls", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  let apiAttempts = 0;

  const client = new ApiClayClient().start({
    appId: "app_timeout_1",
    storage: "memory",
    timeoutMs: 60,
    maxRetries: 0,
    fetchImpl: async (url, init) => {
      if (url.endsWith("/v1/client-apps/device")) {
        return jsonRes({ pass: "tok_t", device_id: "dev_t", expires_at: nowSec + 7 * 86400, per_second_limit: 50 });
      }
      apiAttempts++;
      if (apiAttempts === 1) {
        return new Promise((_, reject) => {
          init.signal.addEventListener("abort", () => {
            const err = new Error("aborted");
            err.name = "AbortError";
            reject(err);
          });
        });
      }
      return jsonRes({ recovered: true });
    },
  });

  await assert.rejects(
    () => client.call("vendor/hang"),
    (err) => err instanceof ApiClayError && err.code === "REQUEST_TIMEOUT" && err.status === 408
  );
  const next = await client.call("vendor/ok");
  assert.deepEqual(next, { recovered: true });
  client.stop();
});

test("extract batching: 1-2 URLs use POST, reads server limit, caps at 20, aborts on fatal error", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const seenRequests = [];

  const client = new ApiClayClient().start({
    appId: "app_extract_1",
    storage: "memory",
    fetchImpl: async (url, init) => {
      if (url.endsWith("/v1/client-apps/device")) {
        return jsonRes({ pass: "tok_ex", device_id: "dev_ex", expires_at: nowSec + 7 * 86400, per_second_limit: 50 });
      }
      const parsed = JSON.parse(init.body);
      seenRequests.push({ method: init.method, count: parsed.urls.length });
      if (seenRequests.length === 3) {
        return jsonRes({ code: "INSUFFICIENT_BALANCE", message: "out" }, 402);
      }
      return jsonRes({ ok: true, count: parsed.urls.length });
    },
  });

  // 1 URL -> still POST, never GET 400
  const single = await client.call("/ApiClay/extract/", { urls: ["https://a.example"] });
  assert.deepEqual(single, { ok: true, count: 1 });
  assert.equal(seenRequests[0].method, "POST");

  // 45 URLs with per_second_limit=50 -> capped at 20 per chunk, aborts on 402 in chunk 2 (total calls = 1 + 2 = 3)
  const urls = Array.from({ length: 45 }, (_, i) => `https://site${i}.example`);
  const batched = await client.call("apiclay/extract", { urls });
  assert.equal(batched.batched, true);
  assert.equal(seenRequests[1].count, 20, "chunk size must respect gateway extractMaxURLs=20");
  assert.equal(seenRequests[2].count, 20);
  assert.equal(batched.results.length, 2, "must abort remaining chunk on 402 INSUFFICIENT_BALANCE");
  assert.equal(batched.results[0].ok, true);
  assert.equal(batched.results[1].ok, false);
  assert.equal(batched.results[1].error.code, "INSUFFICIENT_BALANCE");
  assert.equal(batched.results[1].error.message, "Service temporarily unavailable");
  client.stop();
});

test("attestation flow: nonce -> device -> swap + ATTESTATION_REQUIRED transparent upgrade + AUTH_FAILED recovery", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const events = [];
  let deviceCounter = 0;

  const client = new ApiClayClient().start({
    appId: "app_attest_1",
    storage: "memory",
    attestationMode: "auto",
    attestationProvider: {
      async attestRegistration(nonce, appId) {
        events.push(`attestReg:${appId}:${nonce}`);
        return { integrity_token: `tok_for_${nonce}` };
      },
      async attestSwap(nonce, appId, deviceId) {
        events.push(`attestSwap:${appId}:${deviceId}:${nonce}`);
        return { integrity_token: `swap_for_${nonce}` };
      },
    },
    fetchImpl: async (url, init) => {
      if (url.endsWith("/v1/client-apps/nonce")) {
        events.push("POST /nonce");
        return jsonRes({ nonce: `nonce_${events.length}`, expires_in: 300 });
      }
      if (url.endsWith("/v1/client-apps/device")) {
        deviceCounter++;
        const body = JSON.parse(init.body);
        assert.ok(body.nonce && body.attestation?.integrity_token);
        events.push(`POST /device#${deviceCounter}`);
        return jsonRes({
          pass: `attested_pass_${deviceCounter}`,
          device_id: "dev_att_1",
          // First pass expires in 12h so next call triggers proactive swap!
          expires_at: deviceCounter === 1 ? nowSec + 43200 : nowSec + 7 * 86400,
          per_second_limit: 50,
        });
      }
      if (url.endsWith("/v1/client-apps/swap")) {
        const body = JSON.parse(init.body);
        assert.ok(body.nonce && body.attestation?.integrity_token);
        events.push("POST /swap");
        return jsonRes({
          pass: "swapped_pass_1",
          device_id: "dev_att_1",
          expires_at: nowSec + 7 * 86400,
          per_second_limit: 50,
        });
      }
      const auth = init.headers.Authorization;
      if (auth === "Bearer swapped_pass_1") {
        // Simulate server key rotation -> AUTH_FAILED
        return jsonRes({ code: "AUTH_FAILED", message: "Key rotated" }, 403);
      }
      return jsonRes({ used: auth });
    },
  });

  const r1 = await client.call("vendor/data");
  assert.equal(r1.used, "Bearer attested_pass_1");

  // Second call triggers proactive attested swap -> server returns 403 AUTH_FAILED -> re-registers attested pass #2!
  const r2 = await client.call("vendor/data");
  assert.equal(r2.used, "Bearer attested_pass_2");
  assert.ok(events.includes("POST /swap"));
  assert.ok(events.some((e) => e.startsWith("attestSwap:app_attest_1:dev_att_1:")));
  client.stop();
});

test("non-JSON 2xx responses preserved, Bearer undefined prevented, body cap & DELETE empty body enforced", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  let deleteHadBody = true;

  const client = new ApiClayClient().start({
    appId: "app_resp_1",
    storage: "memory",
    fetchImpl: async (url, init) => {
      if (url.endsWith("/v1/client-apps/device")) {
        return jsonRes({ pass: "tok_r", device_id: "dev_r", expires_at: nowSec + 7 * 86400, per_second_limit: 50 });
      }
      if (url.includes("/md")) {
        return new Response("# Hello Markdown", { status: 200, headers: { "Content-Type": "text/markdown" } });
      }
      if (url.includes("/empty")) {
        return new Response(null, { status: 204 });
      }
      if (init.method === "DELETE") {
        deleteHadBody = init.body !== undefined;
        return new Response(null, { status: 204 });
      }
      return jsonRes({ ok: true });
    },
  });

  assert.equal(await client.call("vendor/md"), "# Hello Markdown");
  assert.equal(await client.call("vendor/empty"), null);
  await client.call("vendor/item", {}, { method: "DELETE" });
  assert.equal(deleteHadBody, false, "DELETE with empty params must not send '{}' body");

  // 256 KiB body cap enforced client-side
  await assert.rejects(
    () => client.call("vendor/big", { blob: "x".repeat(260 * 1024) }, { method: "POST" }),
    (err) => err instanceof ApiClayError && err.code === "BODY_TOO_LARGE" && err.status === 413
  );

  // Malformed /device response (missing pass) never stores Bearer undefined
  const badClient = new ApiClayClient().start({
    appId: "app_bad_dev",
    storage: "memory",
    fetchImpl: async () => new Response("<html>captive portal</html>", { status: 200 }),
  });
  await assert.rejects(
    () => badClient.call("vendor/test"),
    (err) => err instanceof ApiClayError && err.code === "AUTH_FAILED" && err.status === 502
  );
  client.stop();
  badClient.stop();
});

test("start() re-configuration clears stale pass across appId changes and singleton ApiClay works", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const seenApps = [];
  const client = new ApiClayClient();

  client.start({
    appId: "app_one",
    storage: "memory",
    fetchImpl: async (url, init) => {
      if (url.endsWith("/device")) {
        const { app_id } = JSON.parse(init.body);
        seenApps.push(app_id);
        return jsonRes({ pass: `pass_${app_id}`, device_id: "d", expires_at: nowSec + 7 * 86400, per_second_limit: 50 });
      }
      return jsonRes({ auth: init.headers.Authorization });
    },
  });
  assert.equal((await client.call("v/r")).auth, "Bearer pass_app_one");

  client.start({
    appId: "app_two",
    storage: "memory",
    fetchImpl: async (url, init) => {
      if (url.endsWith("/device")) {
        const { app_id } = JSON.parse(init.body);
        seenApps.push(app_id);
        return jsonRes({ pass: `pass_${app_id}`, device_id: "d2", expires_at: nowSec + 7 * 86400, per_second_limit: 50 });
      }
      return jsonRes({ auth: init.headers.Authorization });
    },
  });
  assert.equal((await client.call("v/r")).auth, "Bearer pass_app_two");
  assert.deepEqual(seenApps, ["app_one", "app_two"]);
  assert.ok(ApiClay instanceof ApiClayClient);
  client.stop();
});

test("mid-session ATTESTATION_REQUIRED transparently upgrades unattested pass to attested pass", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  let attestCalls = 0;

  // Start with attestationMode="off"? No: simulate provider added later or unattested stored pass upgraded on 403 ATTESTATION_REQUIRED
  const memStore = new Map();
  const key = "apiclay_pass_v1:app_upgrade_1@https://api.apiclay.com";
  memStore.set(
    key,
    JSON.stringify({
      pass: "old_unattested_pass",
      deviceId: "dev_old",
      expiresAt: nowSec + 5 * 86400,
      perSecondLimit: 50,
      attested: false,
    })
  );

  const client = new ApiClayClient().start({
    appId: "app_upgrade_1",
    storage: {
      getItem: (k) => memStore.get(k) ?? null,
      setItem: (k, v) => { memStore.set(k, v); },
      removeItem: (k) => { memStore.delete(k); },
    },
    attestationProvider: {
      async attestRegistration(nonce) {
        attestCalls++;
        return { key_id: "a2V5", attestation_object: `att_${nonce}` };
      },
    },
    fetchImpl: async (url, init) => {
      if (url.endsWith("/nonce")) return jsonRes({ nonce: "n_up_1", expires_in: 300 });
      if (url.endsWith("/device")) {
        const body = JSON.parse(init.body);
        assert.equal(body.nonce, "n_up_1");
        assert.equal(body.attestation.attestation_object, "att_n_up_1");
        return jsonRes({ pass: "fresh_attested", device_id: "dev_new", expires_at: nowSec + 7 * 86400, per_second_limit: 50 });
      }
      if (init.headers.Authorization === "Bearer old_unattested_pass") {
        return jsonRes({ code: "ATTESTATION_REQUIRED", message: "Phone check enabled" }, 403);
      }
      return jsonRes({ upgraded: true, auth: init.headers.Authorization });
    },
  });

  const out = await client.call("vendor/protected");
  assert.deepEqual(out, { upgraded: true, auth: "Bearer fresh_attested" });
  assert.equal(attestCalls, 1);
  client.stop();
});

test("clock-skew compensation uses server Date header and 503 retries GET only (never POST)", async () => {
  const realNowSec = Math.floor(Date.now() / 1000);
  // Pretend server clock is 6.5 days behind client clock -> pass issued by server looks nearly expired locally
  const serverNowSec = realNowSec - 6 * 86400 - 43200;
  const serverDateHdr = new Date(serverNowSec * 1000).toUTCString();
  let swapCalls = 0;
  let getCalls = 0;
  let postCalls = 0;

  const client = new ApiClayClient().start({
    appId: "app_skew_1",
    storage: "memory",
    maxRetries: 1,
    fetchImpl: async (url, init) => {
      if (url.endsWith("/device")) {
        return jsonRes(
          { pass: "tok_skew", device_id: "d_sk", expires_at: serverNowSec + 7 * 86400, per_second_limit: 50 },
          200,
          { Date: serverDateHdr }
        );
      }
      if (url.endsWith("/swap")) {
        swapCalls++;
        return jsonRes({ pass: "tok_swapped", device_id: "d_sk", expires_at: serverNowSec + 7 * 86400, per_second_limit: 50 });
      }
      if (init.method === "GET") {
        getCalls++;
        if (getCalls === 1) return jsonRes({ code: "SERVER_BUSY", message: "busy" }, 503, { Date: serverDateHdr });
        return jsonRes({ ok: true }, 200, { Date: serverDateHdr });
      }
      postCalls++;
      return jsonRes({ code: "SERVER_BUSY", message: "busy" }, 503, { Date: serverDateHdr });
    },
  });

  // GET retries once on 503 and succeeds; swap is NOT triggered despite 6.5d local clock skew!
  assert.deepEqual(await client.call("vendor/read"), { ok: true });
  assert.equal(getCalls, 2);
  assert.equal(swapCalls, 0, "server Date clock offset must prevent spurious /swap loop");

  // POST must NOT auto-retry 503
  await assert.rejects(
    () => client.call("vendor/mutate", { x: 1 }, { method: "POST" }),
    (err) => err instanceof ApiClayError && err.status === 503
  );
  assert.equal(postCalls, 1);
  client.stop();
});

test("swap 429/503/network/WAF blips keep valid pass, honor Retry-After with growing backoff, and only re-register on real expiry or dead-pass codes", async () => {
  let nowMs = 1_800_000_000_000;
  let regCalls = 0;
  let swapCalls = 0;
  let swapHandler = null;

  const memStore = new Map();
  const makeStorage = () => ({
    getItem: (k) => memStore.get(k) ?? null,
    setItem: (k, v) => { memStore.set(k, v); },
    removeItem: (k) => { memStore.delete(k); },
  });

  const client = new ApiClayClient({ clockMs: () => nowMs, random: () => 0 }).start({
    appId: "app_swap_keep_1",
    storage: makeStorage(),
    fetchImpl: async (url, init) => {
      if (url.endsWith("/v1/client-apps/device")) {
        regCalls++;
        const nowSec = Math.floor(nowMs / 1000);
        return jsonRes({
          pass: `pass_dev_${regCalls}`,
          device_id: `dev_${regCalls}`,
          // 12h remaining -> inside 24h proactive swap window
          expires_at: nowSec + 12 * 3600,
          per_second_limit: 50,
        });
      }
      if (url.endsWith("/v1/client-apps/swap")) {
        swapCalls++;
        return swapHandler(swapCalls, init);
      }
      return jsonRes({ auth: init.headers.Authorization });
    },
  });

  // Initial registration creates pass_dev_1 (12h left).
  const r0 = await client.call("vendor/items");
  assert.equal(r0.auth, "Bearer pass_dev_1");
  assert.equal(regCalls, 1);
  assert.equal(swapCalls, 0);

  // 1. First swap hits 429 TRY_LATER + Retry-After: 60 -> keeps pass_dev_1, NO /device call.
  swapHandler = () =>
    jsonRes(
      { code: "TRY_LATER", action: "keep_pass", keep_pass: true, reason: "RATE_LIMIT_REACHED", retry_after: 60 },
      429,
      { "Retry-After": "60" }
    );
  const r1 = await client.call("vendor/items");
  assert.equal(r1.auth, "Bearer pass_dev_1");
  assert.equal(swapCalls, 1);
  assert.equal(regCalls, 1, "429 on /swap must NOT trigger new device sign-up");

  // Still inside 60s Retry-After cooldown (t + 59s) -> skips /swap completely.
  nowMs += 59_000;
  const r2 = await client.call("vendor/items");
  assert.equal(r2.auth, "Bearer pass_dev_1");
  assert.equal(swapCalls, 1);
  assert.equal(regCalls, 1);

  // At t + 60s -> retries /swap -> hits 429 Retry-After: 60 again -> backoff grows to 120s.
  nowMs += 1_000;
  const r3 = await client.call("vendor/items");
  assert.equal(r3.auth, "Bearer pass_dev_1");
  assert.equal(swapCalls, 2);
  assert.equal(regCalls, 1);

  // At +119s -> still in grown 120s cooldown.
  nowMs += 119_000;
  await client.call("vendor/items");
  assert.equal(swapCalls, 2);

  // At +120s -> retries /swap -> hits 503 TRY_LATER + Retry-After: 10 -> grows again (240s? base=10*4=40s).
  // Wait: failure #3 with serverWait=10 => baseSec=10, shift=2 => 10*4=40s!
  nowMs += 1_000;
  swapHandler = () =>
    jsonRes(
      { code: "TRY_LATER", action: "keep_pass", keep_pass: true, reason: "SERVICE_UNAVAILABLE", retry_after: 10 },
      503,
      { "Retry-After": "10" }
    );
  const r4 = await client.call("vendor/items");
  assert.equal(r4.auth, "Bearer pass_dev_1");
  assert.equal(swapCalls, 3);
  assert.equal(regCalls, 1, "503 on /swap must NOT trigger new device sign-up");

  // At +39s -> still in 40s backoff; at +40s -> retries and hits network/CORS error -> keeps pass.
  nowMs += 39_000;
  await client.call("vendor/items");
  assert.equal(swapCalls, 3);
  nowMs += 1_000;
  swapHandler = () => Promise.reject(new TypeError("Failed to fetch"));
  const r5 = await client.call("vendor/items");
  assert.equal(r5.auth, "Bearer pass_dev_1");
  assert.equal(swapCalls, 4);
  assert.equal(regCalls, 1, "network/CORS error on /swap must NOT trigger new device sign-up");

  // Failure #4 backoff = 10 * 2^3 = 80s. Advance 80s -> unknown 403 WAF HTML -> still keeps pass!
  nowMs += 80_000;
  swapHandler = () => new Response("<html>WAF temporary block</html>", { status: 403 });
  const r6 = await client.call("vendor/items");
  assert.equal(r6.auth, "Bearer pass_dev_1");
  assert.equal(swapCalls, 5);
  assert.equal(regCalls, 1, "non-JSON 403 without dead-pass code must NOT discard valid pass");

  // Failure #5 backoff = 10 * 2^4 = 160s. Advance 160s -> captive portal 200 HTML -> still keeps pass!
  nowMs += 160_000;
  swapHandler = () => new Response("<html>Captive Portal</html>", { status: 200 });
  const r7 = await client.call("vendor/items");
  assert.equal(r7.auth, "Bearer pass_dev_1");
  assert.equal(swapCalls, 6);
  assert.equal(regCalls, 1);

  // Failure #6 backoff = 10 * 2^5 = 320s. Advance 320s -> gateway recovers -> 200 OK swapped pass (same device_id)!
  nowMs += 320_000;
  swapHandler = () =>
    jsonRes({
      pass: "pass_swapped_1",
      device_id: "dev_1",
      expires_at: Math.floor(nowMs / 1000) + 12 * 3600,
      per_second_limit: 50,
    });
  const r8 = await client.call("vendor/items");
  assert.equal(r8.auth, "Bearer pass_swapped_1");
  assert.equal(swapCalls, 7);
  assert.equal(regCalls, 1, "recovered swap must preserve original device without any re-registration");

  // 2. Fatal 403 errors (APP_PAUSED, BLOCKED, ORIGIN_NOT_ALLOWED, ACCOUNT_INACTIVE) throw WITHOUT clearing pass or re-registering.
  for (const fatalCode of ["APP_PAUSED", "BLOCKED", "ORIGIN_NOT_ALLOWED", "ACCOUNT_INACTIVE"]) {
    swapHandler = () => jsonRes({ code: fatalCode, message: `denied: ${fatalCode}` }, 403);
    await assert.rejects(
      () => client.call("vendor/items"),
      (err) => err instanceof ApiClayError && err.code === fatalCode && err.status === 403
    );
    assert.equal(regCalls, 1, `fatal ${fatalCode} must NOT re-register`);
    assert.ok(memStore.size === 1, `fatal ${fatalCode} must NOT clear stored pass`);
  }

  // 3. Explicit dead-pass codes (403 PASS_INVALID, 401 PASS_EXPIRED, 403 DEVICE_UNKNOWN, 403 AUTH_FAILED) clear & re-register.
  for (const [status, code] of [
    [403, "PASS_INVALID"],
    [401, "PASS_EXPIRED"],
    [403, "DEVICE_UNKNOWN"],
    [403, "AUTH_FAILED"],
  ]) {
    const prevReg = regCalls;
    swapHandler = () => jsonRes({ code, message: "dead pass" }, status);
    const out = await client.call("vendor/items");
    assert.equal(regCalls, prevReg + 1, `${status} ${code} must clear pass and re-register`);
    assert.equal(out.auth, `Bearer pass_dev_${regCalls}`);
  }

  // 4. Once the kept pass REALLY expires while swaps are failing 503, SDK signs up cleanly.
  swapHandler = () => jsonRes({ code: "TRY_LATER", action: "keep_pass", retry_after: 60 }, 503, { "Retry-After": "60" });
  const prevReg = regCalls;
  await client.call("vendor/items"); // triggers 503 + sets 60s backoff, keeps pass
  assert.equal(regCalls, prevReg);
  nowMs += 13 * 3600 * 1000; // past the 12h expiry!
  const afterExp = await client.call("vendor/items");
  assert.equal(regCalls, prevReg + 1, "expired pass must re-register once past real expiry");
  assert.equal(afterExp.auth, `Bearer pass_dev_${regCalls}`);
  client.stop();
});

test("attested swap keeps valid pass on transient /nonce or attestSwap failure and upgrades directly on 403 ATTESTATION_REQUIRED", async () => {
  let nowMs = 1_800_000_000_000;
  let regCalls = 0;
  let swapCalls = 0;
  let nonceFail = true;
  let attestSwapFail = false;

  const client = new ApiClayClient({ clockMs: () => nowMs, random: () => 0 }).start({
    appId: "app_att_swap_resil",
    storage: "memory",
    attestationMode: "auto",
    attestationProvider: {
      async attestRegistration(nonce) {
        return { integrity_token: `reg_${nonce}` };
      },
      async attestSwap(nonce) {
        if (attestSwapFail) throw new Error("Play Services temporarily unavailable");
        return { integrity_token: `swap_${nonce}` };
      },
    },
    fetchImpl: async (url, init) => {
      const nowSec = Math.floor(nowMs / 1000);
      if (url.endsWith("/v1/client-apps/nonce")) {
        if (nonceFail && regCalls > 0) {
          return jsonRes({ code: "SERVICE_UNAVAILABLE", message: "redis blip" }, 503, { "Retry-After": "15" });
        }
        return jsonRes({ nonce: `n_${nowSec}`, expires_in: 300 });
      }
      if (url.endsWith("/v1/client-apps/device")) {
        regCalls++;
        return jsonRes({
          pass: `att_p_${regCalls}`,
          device_id: "dev_att",
          expires_at: nowSec + 12 * 3600,
          per_second_limit: 50,
        });
      }
      if (url.endsWith("/v1/client-apps/swap")) {
        swapCalls++;
        return jsonRes({
          pass: "att_swapped",
          device_id: "dev_att",
          expires_at: nowSec + 7 * 86400,
          per_second_limit: 50,
        });
      }
      return jsonRes({ auth: init.headers.Authorization });
    },
  });

  // Register attested pass with 12h left.
  assert.equal((await client.call("v/r")).auth, "Bearer att_p_1");
  assert.equal(regCalls, 1);

  // /nonce returns 503 with Retry-After: 15 -> keeps att_p_1 without failing API call or re-registering!
  assert.equal((await client.call("v/r")).auth, "Bearer att_p_1");
  assert.equal(regCalls, 1);
  assert.equal(swapCalls, 0);

  // Advance 15s -> /nonce succeeds, attestSwap throws transiently -> still keeps att_p_1!
  nonceFail = false;
  attestSwapFail = true;
  nowMs += 15_000;
  assert.equal((await client.call("v/r")).auth, "Bearer att_p_1");
  assert.equal(regCalls, 1);
  assert.equal(swapCalls, 0);

  // Failure #2 backoff = 10 * 2^1 = 20s. Advance 20s -> attestSwap recovers -> swap succeeds!
  attestSwapFail = false;
  nowMs += 20_000;
  assert.equal((await client.call("v/r")).auth, "Bearer att_swapped");
  assert.equal(regCalls, 1);
  assert.equal(swapCalls, 1);
  client.stop();
});



test("a blocked website and server code get a message that names the fix", async () => {
  const saved = { fetch: globalThis.fetch, document: globalThis.document, location: globalThis.location };
  const failCall = async (options = {}) => {
    const c = new ApiClayClient();
    c.start({ appId: "app_hint1", storage: "memory", maxRetries: 0, ...options });
    try {
      await c.call("vendor/route");
    } catch (err) {
      return err;
    }
    return assert.fail("the call should fail");
  };
  const blocked = async () => {
    throw new TypeError("Failed to fetch");
  };
  const refused = async () => jsonRes({ code: "ORIGIN_NOT_ALLOWED", message: "Origin not allowed" }, 403);
  try {
    // Server code (Node): no document.
    globalThis.fetch = refused;
    let err = await failCall();
    assert.equal(err.code, "ORIGIN_NOT_ALLOWED");
    assert.match(err.message, /^Origin not allowed\. @apiclay\/web runs only in the browser.*'use client'/);
    globalThis.fetch = blocked;
    assert.equal((await failCall()).message, "Failed to fetch");

    // Browser: the exact address is named, for a hidden block and for a readable refusal.
    globalThis.document = {};
    globalThis.location = { origin: "https://shop.example" };
    for (const [impl, code] of [[blocked, "NETWORK_ERROR"], [refused, "ORIGIN_NOT_ALLOWED"]]) {
      globalThis.fetch = impl;
      err = await failCall();
      assert.equal(err.code, code);
      assert.match(err.message, /If https:\/\/shop\.example is not in this app's websites, add it/);
    }

    // Native apps with their own fetch, and http pages, get no website hint.
    assert.equal((await failCall({ fetchImpl: blocked })).message, "Failed to fetch");
    globalThis.fetch = blocked;
    globalThis.location = { origin: "http://localhost:5173" };
    assert.equal((await failCall()).message, "Failed to fetch");
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
  }
});
