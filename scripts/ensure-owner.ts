import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
if (!existsSync("src/owner.local.ts")) {
  const result = spawnSync(process.execPath, ["scripts/owner.ts"], {
    stdio: "inherit",
  });
  if (result.status !== 0) process.exit(result.status ?? 1);
}
