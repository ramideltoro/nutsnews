#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import { redact } from "./staging_qualification.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const requireFromWeb = createRequire(path.join(repoRoot, "web", "package.json"));
const ts = requireFromWeb("typescript");

function read(relativePath) {
  return fs.readFileSync(path.join(repoRoot, relativePath), "utf8");
}

function loadTsModule(relativePath, mocks = {}) {
  const filename = path.join(repoRoot, relativePath);
  const source = fs.readFileSync(filename, "utf8");
  const { outputText } = ts.transpileModule(source, {
    fileName: filename,
    compilerOptions: {
      esModuleInterop: true,
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  });
  const module = { exports: {} };
  const localRequire = (specifier) => {
    if (Object.hasOwn(mocks, specifier)) {
      return mocks[specifier];
    }

    if (specifier.startsWith("node:")) {
      return requireFromWeb(specifier);
    }

    throw new Error(`${relativePath} imported unexpected module: ${specifier}`);
  };
  const wrapper = vm.runInThisContext(
    `(function (exports, require, module, __filename, __dirname) { ${outputText}\n})`,
    { filename },
  );

  wrapper(module.exports, localRequire, module, filename, path.dirname(filename));
  return module.exports;
}

function assertIncludes(content, needle, label) {
  assert(content.includes(needle), `${label} missing required text: ${needle}`);
}

function assertNotIncludes(content, needle, label) {
  assert(!content.includes(needle), `${label} must not include: ${needle}`);
}

function assertRedacted(value, forbiddenValues) {
  const serialized = JSON.stringify(value);

  for (const forbiddenValue of forbiddenValues) {
    assertNotIncludes(serialized, forbiddenValue, "redacted output");
  }
}

async function testSecurityHeaders() {
  const { buildContentSecurityPolicy, getSecurityHeaders } = loadTsModule("web/lib/securityHeaders.ts");
  const productionHeaders = getSecurityHeaders({ isDevelopment: false });
  const developmentHeaders = getSecurityHeaders({ isDevelopment: true });
  const productionCsp = buildContentSecurityPolicy({ isDevelopment: false });
  const developmentCsp = buildContentSecurityPolicy({ isDevelopment: true });

  assert.equal(productionHeaders["X-Frame-Options"], "DENY", "public security headers deny framing");
  assert.equal(productionHeaders["X-Content-Type-Options"], "nosniff", "public security headers disable MIME sniffing");
  assert.equal(productionHeaders["Cross-Origin-Resource-Policy"], "same-origin", "public security headers set CORP");
  assert.match(productionHeaders["Strict-Transport-Security"], /includeSubDomains/, "production HSTS includes subdomains");
  assertIncludes(productionCsp, "default-src 'self'", "production CSP");
  assertIncludes(productionCsp, "frame-ancestors 'none'", "production CSP");
  assertIncludes(productionCsp, "object-src 'none'", "production CSP");
  assertIncludes(productionCsp, "base-uri 'self'", "production CSP");
  assertIncludes(productionCsp, "form-action 'self'", "production CSP");
  assertIncludes(productionCsp, "upgrade-insecure-requests", "production CSP");
  assertNotIncludes(productionCsp, "'unsafe-eval'", "production CSP");
  assertNotIncludes(productionCsp, "localhost", "production CSP");
  assertIncludes(developmentCsp, "'unsafe-eval'", "development CSP");
  assertIncludes(developmentCsp, "http://localhost:*", "development CSP");
  assert.equal(developmentHeaders["Strict-Transport-Security"], undefined, "development omits HSTS");
}

async function testMiddlewareAdminBoundary() {
  let portalRequired = false;
  class TestResponse {
    headers = new Headers();

    constructor(_body, options = {}) {
      this.status = options.status ?? 200;
    }

    static next() {
      return new TestResponse();
    }
  }

  const { middleware } = loadTsModule("web/middleware.ts", {
    "@/lib/cacheTags": {
      articleCacheTag(articleId) {
        return `article:${articleId}`;
      },
      SITE_SHELL_CACHE_TAG: "site-shell",
    },
    "next/server": {
      NextResponse: TestResponse,
    },
    "@/lib/adminAuth": {
      isAllowedAdminEmail: (email) => email === "admin@example.test",
    },
    "@/lib/adminPortal": {
      requiresAdminPortal: () => portalRequired,
      async verifyAdminPortalRequest(headers, request) {
        return headers.get("authorization") === "signed-portal-request" &&
          request.method === "GET" && request.pathname === "/admin/feeds"
          ? { email: "admin@example.test" }
          : null;
      },
    },
  });

  const adminResponse = await middleware({ nextUrl: { pathname: "/admin/feeds" } });
  assert.equal(adminResponse.headers.get("cache-control"), "no-store, max-age=0", "admin routes are no-store");
  assert.equal(adminResponse.headers.get("x-robots-tag"), "noindex, nofollow, noarchive", "admin routes are noindex");
  assert.equal(adminResponse.headers.get("x-nutsnews-cache-policy"), "bypass-admin-cache", "admin routes use admin bypass policy");

  const publicResponse = await middleware({ nextUrl: { pathname: "/" } });
  assert.equal(publicResponse.headers.get("x-robots-tag"), null, "public routes do not inherit admin robots header");
  assert.equal(publicResponse.headers.get("cache-control"), null, "public routes do not inherit admin no-store header");

  const articleResponse = await middleware({ nextUrl: { pathname: "/articles/story-123" } });
  assert.equal(
    articleResponse.headers.get("cache-tag"),
    "site-shell,article:story-123",
    "public article routes retain their scoped cache tags",
  );

  portalRequired = true;
  const probe = (pathname, method, headers = new Headers()) =>
    middleware({ nextUrl: { pathname }, method, headers });
  const signed = new Headers({ Authorization: "signed-portal-request" });
  const spoofed = new Headers({ "X-Forwarded-Host": "observability.nutsnews.com" });
  assert.equal((await probe("/admin/feeds", "GET", spoofed)).status, 404);
  assert.equal((await probe("/admin/feeds", "GET", signed)).status, 200);
  assert.equal((await probe("/admin/feeds", "POST", signed)).status, 404);
  assert.equal((await probe("/admin/shards", "GET", signed)).status, 404);
}

async function testExternalUrlSafety() {
  const { assertPublicHttpUrl } = loadTsModule("web/lib/externalUrlSafety.ts");

  assert.equal(
    assertPublicHttpUrl("https://publisher.example/feed.xml", "Feed URL"),
    "https://publisher.example/feed.xml",
    "public HTTPS feed URL is accepted",
  );
  assert.equal(
    assertPublicHttpUrl("http://news.example/rss", "Feed URL"),
    "http://news.example/rss",
    "public HTTP feed URL is accepted",
  );

  const forbiddenUrls = [
    "file:///etc/passwd",
    "https://user:password@publisher.example/feed.xml",
    "http://localhost/feed.xml",
    "http://metadata.local/feed.xml",
    "http://127.0.0.1/feed.xml",
    "http://10.0.0.5/feed.xml",
    "http://172.16.0.5/feed.xml",
    "http://192.168.1.5/feed.xml",
    "http://169.254.169.254/latest/meta-data",
    "http://[::1]/feed.xml",
    "http://[fd00::1]/feed.xml",
  ];

  for (const forbiddenUrl of forbiddenUrls) {
    assert.throws(
      () => assertPublicHttpUrl(forbiddenUrl, "Feed URL"),
      (error) =>
        error instanceof Error &&
        !error.message.includes(forbiddenUrl) &&
        !error.message.includes("password") &&
        !error.message.includes("169.254.169.254"),
      `private or unsafe URL must be rejected without echoing input: ${forbiddenUrl}`,
    );
  }
}

async function testAdminFeedMutationUrlBoundary() {
  class RuntimeSafetyError extends Error {}
  class AdminDatabaseAccessError extends Error {}
  const externalUrlSafety = loadTsModule("web/lib/externalUrlSafety.ts");
  let fetchCalls = 0;
  const originalFetch = globalThis.fetch;

  try {
    globalThis.fetch = async (url) => {
      fetchCalls += 1;
      const requestUrl = String(url);

      if (requestUrl.includes("/rest/v1/rpc/set_rss_feed_active_with_audit")) {
        return Response.json([
          {
            audit_event_id: "audit-feed-active",
            feed_id: 1,
          },
        ]);
      }

      if (requestUrl.includes("/rest/v1/rpc/set_rss_feed_trust_tier_with_audit")) {
        return Response.json([
          {
            audit_event_id: "audit-feed-trust-tier",
            feed_id: 1,
            next_source_trust_tier: "watchlist",
            next_publisher_allowlist_status: "candidate",
          },
        ]);
      }

      return new Response("Unexpected feed management mutation request.", { status: 404 });
    };

    const { setAdminRssFeedActiveStatus, setAdminRssFeedTrustTier } = loadTsModule("web/lib/adminFeedManagement.ts", {
      "@/lib/adminTime": {
        formatAdminDateTime(value, fallback = "Never") {
          return value ?? fallback;
        },
      },
      "@/lib/externalUrlSafety": externalUrlSafety,
      "@/lib/runtimeSafety": {
        RuntimeSafetyError,
        assertDataMutation() {},
      },
      "@/lib/adminDatabase": {
        AdminDatabaseAccessError,
        async readAdminDatabase() {
          throw new Error("Feed management URL boundary regression should not read dashboard data.");
        },
        async mutateAdminDatabase(_operation, _payload, supabaseHandler) {
          return supabaseHandler({
            getConfig() {
              return {
                url: "https://staging-fixture.supabase.co",
                serviceRoleKey: "test-service-role-key",
              };
            },
            getClient() {
              throw new Error("Feed management URL boundary regression should not use Supabase client reads.");
            },
          });
        },
      },
    });

    const denied = await setAdminRssFeedActiveStatus({
      feedUrl: "http://169.254.169.254/latest/meta-data",
      isActive: true,
    });
    assert.deepEqual(denied, { ok: false, message: "Feed URL is not allowed." }, "private feed URL is denied generically");
    assert.equal(fetchCalls, 0, "private feed URL denial does not reach fetch");

    const allowed = await setAdminRssFeedActiveStatus({
      feedUrl: "https://publisher.example/feed.xml",
      isActive: false,
    });
    assert.deepEqual(allowed, { ok: true, message: "Feed disabled." }, "public feed URL can reach the mutation path");
    assert.equal(fetchCalls, 1, "public feed URL reaches exactly one mutation request");

    const deniedTrustUrl = await setAdminRssFeedTrustTier({
      feedUrl: "http://169.254.169.254/latest/meta-data",
      sourceTrustTier: "trusted",
      publisherAllowlistStatus: "allowlisted",
    });
    assert.deepEqual(
      deniedTrustUrl,
      { ok: false, message: "Feed URL is not allowed." },
      "private feed URL is denied generically for trust tier updates",
    );
    assert.equal(fetchCalls, 1, "private trust tier URL denial does not reach fetch");

    const deniedTrustTier = await setAdminRssFeedTrustTier({
      feedUrl: "https://publisher.example/feed.xml",
      sourceTrustTier: "administrator",
      publisherAllowlistStatus: "allowlisted",
    });
    assert.deepEqual(
      deniedTrustTier,
      { ok: false, message: "Source trust tier is not allowed." },
      "unexpected trust tier values are denied before fetch",
    );
    assert.equal(fetchCalls, 1, "invalid trust tier denial does not reach fetch");

    const allowedTrustTier = await setAdminRssFeedTrustTier({
      feedUrl: "https://publisher.example/feed.xml",
      sourceTrustTier: "watchlist",
      publisherAllowlistStatus: "candidate",
    });
    assert.deepEqual(
      allowedTrustTier,
      { ok: true, message: "Source trust tier updated to Watchlist." },
      "public feed URL and valid trust tier can reach the mutation path",
    );
    assert.equal(fetchCalls, 2, "trust tier mutation reaches exactly one additional request");
  } finally {
    globalThis.fetch = originalFetch;
  }
}

async function testAuthBoundaryContracts() {
  const protectedAdminLayout = read("web/app/admin/(protected)/layout.tsx");
  const oauthRoute = read("web/app/api/auth/[...nextauth]/route.ts");
  const authConfig = read("web/auth.ts");
  const nextConfig = read("web/next.config.ts");
  const runtimeSafety = read("web/runtimeSafety.mjs");
  const offlineE2e = read("scripts/web_offline_e2e_regression.mjs");
  const stagingQualification = read("scripts/staging_qualification.mjs");
  const stagingQualificationSpec = read("web/tests/staging-qualification.spec.ts");
  const vercelProductionRelease = read(".github/workflows/vercel-production-release.yml");

  assertIncludes(protectedAdminLayout, "const session = await auth();", "protected admin layout");
  assertIncludes(protectedAdminLayout, 'redirect("/admin/login")', "protected admin layout unauthenticated denial");
  assertIncludes(protectedAdminLayout, 'redirect("/admin/access-denied")', "protected admin layout unauthorized denial");
  assertIncludes(protectedAdminLayout, "isAllowedAdminEmail(email)", "protected admin layout allow-list");
  assertIncludes(protectedAdminLayout, "assertSyntheticTestUser", "protected admin test bypass");
  assertIncludes(runtimeSafety, "synthetic_test_user_production_live_rejected", "admin test bypass production-live guard");
  assertIncludes(offlineE2e, "backend_postgres_primary", "protected admin dashboard smoke backend primary fixture");
  assertIncludes(offlineE2e, "NUTSNEWS_BACKEND_API_URL", "protected admin dashboard smoke backend API config");
  assertIncludes(offlineE2e, "Server-side Supabase access is not configured", "protected admin dashboard smoke forbidden Supabase error copy");
  assertIncludes(offlineE2e, "Dashboard Setup Needed", "offline protected admin dashboard smoke forbidden setup copy");
  assertIncludes(offlineE2e, "Admin database operation", "offline protected admin dashboard smoke forbidden backend operation copy");
  assertIncludes(stagingQualificationSpec, "NUTSNEWS_ADMIN_TEST_AUTH_BYPASS_EXPECTED", "staging protected admin dashboard smoke");
  assertIncludes(stagingQualificationSpec, "Dashboard Setup Needed", "staging protected admin dashboard smoke forbidden setup copy");
  assertIncludes(stagingQualificationSpec, "Admin database operation", "staging protected admin dashboard smoke forbidden backend operation copy");
  assertIncludes(stagingQualification, "admin-backend-operation-smoke", "protected staging qualification admin backend smoke");
  assertIncludes(stagingQualification, "smokeAdminBackendOperations", "protected staging qualification admin backend smoke");
  assertIncludes(stagingQualification, "NUTSNEWS_STAGING_BACKEND_API_TOKEN", "protected staging qualification admin backend smoke token");
  assertIncludes(vercelProductionRelease, "staging_qualification_admin_backend_evidence.mjs", "Vercel production staging evidence gate");
  assertIncludes(vercelProductionRelease, "NUTSNEWS_INFRA_STAGING_TOKEN is required to verify staging qualification admin backend evidence", "Vercel production staging evidence gate token");
  assertIncludes(vercelProductionRelease, "vps_staging_admin_backend_smoke_result", "Vercel production release evidence");
  assertIncludes(vercelProductionRelease, "Run Vercel production admin backend operation smoke", "Vercel production admin backend smoke");
  assertIncludes(vercelProductionRelease, "npm run smoke:admin-backend-operations", "Vercel production admin backend smoke command");
  assertIncludes(vercelProductionRelease, "vercel_admin_backend_smoke_result", "Vercel production admin backend smoke evidence");

  for (const route of [
    "/admin",
    "/admin/readiness",
    "/admin/articles",
    "/admin/engagement",
    "/admin/ai-usage",
    "/admin/translations",
    "/admin/guardrails",
    "/admin/cache",
    "/admin/feature-flags",
    "/admin/edge-snapshot",
    "/admin/local-ai",
    "/admin/home-server",
    "/admin/failover",
    "/admin/shards",
    "/admin/feed-health",
    "/admin/feeds",
    "/admin/audit",
  ]) {
    assertIncludes(offlineE2e, `path: "${route}"`, "offline protected admin dashboard smoke route list");
    assertIncludes(stagingQualificationSpec, `'${route}'`, "staging protected admin dashboard smoke route list");
  }

  for (const method of ["GET", "POST"]) {
    assert.match(
      oauthRoute,
      new RegExp(
        `export async function ${method}\\(request: NextRequest\\) \\{[\\s\\S]*?allowOAuthCallbacks\\(request\\)[\\s\\S]*?handlers\\.${method}\\(request\\)`,
      ),
      `${method} OAuth callback path must guard before Auth.js dispatch`,
    );
  }
  assertIncludes(oauthRoute, "requiresOAuthFlowGuard(request)", "OAuth callback route path classifier");
  assertIncludes(
    oauthRoute,
    'action === "callback" || action === "signin"',
    "OAuth callback route guarded path list",
  );
  assertIncludes(
    oauthRoute,
    "if (!requiresOAuthFlowGuard(request))",
    "Auth session route guard bypass",
  );
  assertIncludes(oauthRoute, "assertOAuthCallback", "OAuth callback route");
  assertIncludes(oauthRoute, "x-forwarded-host", "OAuth callback route proxy host identity");
  assertIncludes(oauthRoute, "requestUrl.protocol.slice(0, -1)", "OAuth callback route proto fallback");
  assertIncludes(oauthRoute, "logWarn", "OAuth denied diagnostic log");
  assertIncludes(oauthRoute, "status: 503", "OAuth denied response");
  assertIncludes(oauthRoute, '"Cache-Control": "no-store"', "OAuth denied response");
  assertIncludes(oauthRoute, '"X-NutsNews-Auth-Error": error.code', "OAuth denied diagnostic header");
  assertIncludes(oauthRoute, "code: error.code", "OAuth denied diagnostic body");
  assertIncludes(authConfig, "trustHost: true", "Auth.js proxy host trust");
  assertIncludes(authConfig, "canonicalizeAdminAuthRedirect", "Auth.js canonical admin redirect");
  assertIncludes(authConfig, "isAllowedAdminEmail(user.email)", "Auth.js sign-in callback");
  assertIncludes(authConfig, 'return "/admin/access-denied"', "Auth.js rejected sign-in redirect");
  assertIncludes(nextConfig, 'source: "/admin/:path*"', "admin route no-store config");
  assertIncludes(nextConfig, 'source: "/api/auth/:path*"', "auth route no-store config");
}

async function testRedactionContracts() {
  const secretValues = [
    "bearer-token-fixture",
    "cookie-fixture=value",
    "csrf-fixture",
    "service-role-fixture",
    "exact-secret-fixture",
    "full-sensitive-body",
  ];
  const redacted = redact(
    {
      Authorization: "Bearer bearer-token-fixture",
      cookie: "cookie-fixture=value",
      message:
        "CF-Access-Client-Secret: service-role-fixture csrfToken=csrf-fixture custom exact-secret-fixture",
      responseBody: "full-sensitive-body",
      nested: {
        client_secret: "service-role-fixture",
      },
    },
    ["exact-secret-fixture"],
  );

  assertRedacted(redacted, secretValues);
  assertIncludes(JSON.stringify(redacted), "[REDACTED]", "redacted output");
}

async function testGitleaksBaselineBoundary() {
  const historicalSecretsStoreId = ["0d4e0e19", "3d414b9f", "8bcbca44", "c6af24f9"].join("");
  const wikiBuild = read(".wiki-build/Home-Server-Local-AI-Provider.md");
  const gitleaksIgnore = read(".gitleaksignore");
  const actualFingerprints = gitleaksIgnore.trim().split(/\r?\n/);
  const fingerprintPattern =
    /^[a-f0-9]{40}:(?:\.wiki-build\/Home-Server-Local-AI-Provider\.md|docs\/HOME_SERVER_LOCAL_AI\.md):generic-api-key:\d+$/;

  assertNotIncludes(wikiBuild, historicalSecretsStoreId, "home-server local AI wiki build");
  assertIncludes(wikiBuild, "your-cloudflare-secrets-store-id", "home-server local AI wiki build");
  assert.equal(actualFingerprints.length, 36, ".gitleaksignore must contain only reviewed historical findings");
  assert.equal(new Set(actualFingerprints).size, 36, ".gitleaksignore must not contain duplicate fingerprints");
  for (const fingerprint of actualFingerprints) {
    assert.match(
      fingerprint,
      fingerprintPattern,
      ".gitleaksignore must use exact finding fingerprints, not broad path/rule allowlists",
    );
  }
}

async function testCommandAndCiWiring() {
  const packageJson = JSON.parse(read("web/package.json"));
  const workflow = read(".github/workflows/web-ci.yml");

  assert.equal(
    packageJson.scripts?.["test:security-regression"],
    "node ../scripts/security_regression.mjs",
    "security regression command is wired into package.json",
  );
  assertIncludes(workflow, "npm run test:security-regression", "Web CI");
  assertIncludes(workflow, "npm run test:security-headers", "Web CI");
}

await testSecurityHeaders();
await testMiddlewareAdminBoundary();
await testExternalUrlSafety();
await testAdminFeedMutationUrlBoundary();
await testAuthBoundaryContracts();
await testRedactionContracts();
await testGitleaksBaselineBoundary();
await testCommandAndCiWiring();

console.log("Focused security regression checks passed.");
