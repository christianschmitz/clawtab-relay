import { readFile } from "node:fs/promises";
import { parseEnv } from "node:util";
import { spawnSync } from "node:child_process";
const local = parseEnv(await readFile(".env.local", "utf8"));
if (!local.CLOUDFLARE_API_TOKEN)
  throw new Error("Configure the personal Cloudflare token in .env.local.");
const response = await fetch("https://api.cloudflare.com/client/v4/accounts", {
  headers: { Authorization: `Bearer ${local.CLOUDFLARE_API_TOKEN}` },
});
const accounts = (await response.json()) as {
  success: boolean;
  result?: { id: string; name: string }[];
};
if (!response.ok || !accounts.success)
  throw new Error("Could not discover Cloudflare accounts.");
const account = local.CLOUDFLARE_ACCOUNT_ID
  ? accounts.result?.find((a) => a.id === local.CLOUDFLARE_ACCOUNT_ID)
  : accounts.result?.length === 1
    ? accounts.result[0]
    : undefined;
if (!account)
  throw new Error(
    "Token must access one account, or specify CLOUDFLARE_ACCOUNT_ID.",
  );
if (account.id === "17f2f9e9362386bce9ef8a1f80fbb219")
  throw new Error("Refusing deployment to the DEX account.");
const secretPath = `https://api.cloudflare.com/client/v4/accounts/${account.id}/workers/scripts/clawtab-relay/secrets`;
const apiKey = local.OPENAI_API_KEY || process.env.OPENAI_API_KEY;
if (apiKey) {
  const configured = await fetch(secretPath, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${local.CLOUDFLARE_API_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      name: "OPENAI_API_KEY",
      text: apiKey,
      type: "secret_text",
    }),
  });
  if (!configured.ok)
    throw new Error(
      "Could not configure the OpenAI secret in the personal Cloudflare account.",
    );
  console.log("Configured the OpenAI API key as a Cloudflare secret.");
} else {
  const secrets = await fetch(secretPath, {
    headers: { Authorization: `Bearer ${local.CLOUDFLARE_API_TOKEN}` },
  });
  const listing = (await secrets.json()) as {
    success: boolean;
    result?: { name: string }[];
  };
  if (
    !secrets.ok ||
    !listing.success ||
    !listing.result?.some((secret) => secret.name === "OPENAI_API_KEY")
  )
    throw new Error(
      "Add OPENAI_API_KEY to the untracked .env.local file, then rerun pnpm run deploy. Production has not been changed.",
    );
}
console.log(`Deploying to personal account: ${account.name}`);
const result = spawnSync(
  "pnpm",
  [
    "exec",
    "wrangler",
    "deploy",
    "--durable-objects-code-update-mode",
    "immediate",
  ],
  {
    stdio: "inherit",
    env: { ...process.env, ...local, CLOUDFLARE_ACCOUNT_ID: account.id },
  },
);
process.exit(result.status ?? 1);
