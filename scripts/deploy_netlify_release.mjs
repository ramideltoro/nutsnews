import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { LEGACY_COMPATIBLE_SCHEMA_VERSION } from "../web/migrationContract.mjs";

const origin = "https://nutsnews-standby.netlify.app";
const apiBase = "https://api.netlify.com/api/v1";
const deployIdPattern = /^[a-f0-9]{24}$/;
const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const gitShaPattern = /^[a-f0-9]{40}$/;
const buildIdPattern = /^[1-9][0-9]{0,19}-[1-9][0-9]{0,5}$/;
const token = process.env.NETLIFY_AUTH_TOKEN;
const siteId = process.env.NETLIFY_SITE_ID ?? "";
const team = process.env.NETLIFY_TEAM_SLUG;
const sourceCommit = process.env.SOURCE_COMMIT ?? "";
const buildId = process.env.BUILD_ID ?? "";
const promotionId = process.env.PROMOTION_ID ?? "";
const configGeneration = `netlify-${sourceCommit}-${promotionId}`;
const deployTitle = `NutsNews ${sourceCommit} (${promotionId})`;

function requireReleaseInputs() {
  if (!uuidPattern.test(siteId) || !team || !token || !process.env.NUTSNEWS_NETLIFY_BUILD_BACKEND_TOKEN) {
    throw new Error("The dedicated Netlify project and backend build credentials are required.");
  }
  if (!gitShaPattern.test(sourceCommit) || !buildIdPattern.test(buildId) || !buildIdPattern.test(promotionId)) {
    throw new Error("Netlify requires the qualified source, build, and promotion identity.");
  }
  const revision = spawnSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" });
  if (revision.status !== 0 || revision.stdout.trim() !== sourceCommit) {
    throw new Error("Netlify build checkout does not match the qualified commit.");
  }
}

async function api(path, method = "GET", body) {
  const response = await fetch(apiBase + path, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error(`Netlify API ${method} returned HTTP ${response.status}.`);
  return response.status === 204 ? null : response.json();
}

async function readOrigin(path) {
  const response = await fetch(origin + path, {
    headers: { "Cache-Control": "no-cache" },
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error(`Netlify ${path} returned HTTP ${response.status}.`);
  return response;
}

async function verifyPublishedRelease(expectedConfigGeneration) {
  const ready = await (await readOrigin("/readyz")).json();
  if (ready.ready !== true || ready.code !== "ready" || ready.sourceCommit !== sourceCommit ||
    ready.buildId !== buildId || ready.deploymentTarget !== "netlify-production" ||
    ready.runtimeEnv !== "production" || ready.databaseProviderMode !== "backend_postgres_primary" ||
    ready.productionWritesPaused !== true ||
    (expectedConfigGeneration && ready.configGeneration !== expectedConfigGeneration)) {
    throw new Error("Netlify readiness does not match the qualified release and standby configuration.");
  }
  const homepage = await (await readOrigin("/")).text();
  const feed = await (await readOrigin("/api/articles?page=0")).json();
  const articleId = Array.isArray(feed.articles) ? feed.articles[0]?.id : null;
  if (!homepage.includes("NutsNews") || !uuidPattern.test(articleId ?? "")) {
    throw new Error("Netlify reader smoke failed for the homepage or article feed.");
  }
  const article = await readOrigin(`/articles/${articleId}`);
  if (!article.headers.get("Content-Type")?.includes("text/html") ||
    !(await article.text()).includes("NutsNews")) {
    throw new Error("Netlify reader smoke failed for the newest article.");
  }
}

async function configureRelease(accountId) {
  const values = {
    NUTSNEWS_DEPLOYMENT_TARGET: "netlify-production",
    NUTSNEWS_NETLIFY_SITE_ID: siteId,
    NUTSNEWS_RUNTIME_ENV: "production",
    NUTSNEWS_DATA_ENVIRONMENT: "production",
    NUTSNEWS_SIDE_EFFECTS_MODE: "live",
    NUTSNEWS_PRODUCTION_WRITES_PAUSED: "true",
    NUTSNEWS_DATABASE_PROVIDER_MODE: "backend_postgres_primary",
    NUTSNEWS_BACKEND_POSTGRES_PRIMARY_CONFIRMATION: "enable-backend-postgres-primary",
    NUTSNEWS_BACKEND_API_URL: "https://backend.nutsnews.com/api/app/db",
    NUTSNEWS_EXPECTED_SCHEMA_VERSION: LEGACY_COMPATIBLE_SCHEMA_VERSION,
    NUTSNEWS_SOURCE_COMMIT: sourceCommit,
    NUTSNEWS_EXPECTED_SOURCE_COMMIT: sourceCommit,
    NUTSNEWS_BUILD_ID: buildId,
    NUTSNEWS_EXPECTED_BUILD_ID: buildId,
    NUTSNEWS_CONFIG_GENERATION: configGeneration,
    NEXT_PUBLIC_NUTSNEWS_SOURCE_COMMIT: sourceCommit,
    NEXT_PUBLIC_NUTSNEWS_BUILD_ID: buildId,
  };
  const path = `/accounts/${encodeURIComponent(accountId)}/env`;
  const query = `?site_id=${encodeURIComponent(siteId)}`;
  const current = new Map((await api(path + query)).map((entry) => [entry.key, entry]));
  if (!current.has("NUTSNEWS_BACKEND_API_TOKEN")) {
    throw new Error("The Netlify project is missing the protected runtime backend credential.");
  }

  const additions = [];
  for (const [key, value] of Object.entries(values)) {
    const entry = current.get(key);
    const production = { context: "production", value };
    if (!entry) {
      additions.push({ key, values: [production] });
      continue;
    }
    if (entry.values?.some((setting) => setting.context === "production" && setting.value === value)) continue;
    await api(`${path}/${key}${query}`, "PUT", {
      key,
      values: [...(entry.values ?? []).filter((setting) => setting.context !== "production"), production],
    });
  }
  if (additions.length > 0) await api(path + query, "POST", additions);
  return values;
}

async function verifiedDeploy() {
  requireReleaseInputs();
  const path = `/sites/${siteId}`;
  const site = await api(path);
  const previous = site.published_deploy;
  if (site.name !== "nutsnews-standby" || site.account_slug !== team || site.ssl_url !== origin || !site.account_id ||
    !deployIdPattern.test(previous?.id ?? "") || previous.context !== "production" || previous.state !== "ready") {
    throw new Error("The Netlify project or its previous production deployment could not be verified.");
  }
  try {
    await verifyPublishedRelease();
    return previous.id;
  } catch {
    // This release is not already verified on the live Netlify origin.
  }
  const values = await configureRelease(site.account_id);
  try {
    const deployed = spawnSync("netlify", ["deploy", "--prod", "--site", siteId, "--message", deployTitle], {
      cwd: new URL("../web/", import.meta.url),
      env: { ...process.env, ...values, NETLIFY: "true", NETLIFY_TELEMETRY_DISABLED: "1" },
      stdio: "inherit",
      timeout: 15 * 60 * 1000,
    });
    if (deployed.status !== 0) throw new Error("Netlify CLI did not finish publishing this release.");

    for (let attempt = 1; ; attempt += 1) {
      try {
        const current = (await api(path)).published_deploy;
        if (current?.title !== deployTitle || !deployIdPattern.test(current.id ?? "") ||
          current.state !== "ready" || current.context !== "production") {
          throw new Error("Netlify did not publish the deployment for this promotion.");
        }
        await verifyPublishedRelease(configGeneration);
        return current.id;
      } catch (error) {
        if (attempt === 6) throw error;
        await sleep(5000);
      }
    }
  } catch (error) {
    const current = (await api(path)).published_deploy;
    if (current?.id !== previous.id && current?.title === deployTitle) {
      await api(`${path}/deploys/${previous.id}/restore`, "POST");
      if ((await api(path)).published_deploy?.id !== previous.id) {
        throw new Error("Netlify did not confirm the previous production deployment was restored.");
      }
      console.error("Restored the previous Netlify deployment after a failed verification.");
    }
    throw error;
  }
}

try {
  const id = await verifiedDeploy();
  appendFileSync(process.env.GITHUB_OUTPUT, `deploy_id=${id}\n`, "utf8");
  console.log(`Verified Netlify production for ${sourceCommit}.`);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
