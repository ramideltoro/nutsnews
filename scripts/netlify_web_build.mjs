import { spawnSync } from "node:child_process";

// Netlify masks hosted secret values during local CLI builds. CI supplies
// the reviewed backend credential to this build process through its own secret.
const buildToken = process.env.NUTSNEWS_NETLIFY_BUILD_BACKEND_TOKEN;
const result = spawnSync("npm", ["run", "build"], {
  stdio: "inherit",
  env: {
    ...process.env,
    ...(buildToken ? { NUTSNEWS_BACKEND_API_TOKEN: buildToken } : {}),
  },
});
process.exitCode = result.status ?? 1;
