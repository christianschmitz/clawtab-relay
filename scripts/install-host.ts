import { copyFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
const directory = join(homedir(), ".config", "systemd", "user");
mkdirSync(join(directory, "clawtab.service.d"), { recursive: true });
for (const file of ["clawtab-terminals.service", "clawtab-terminals.timer"])
  copyFileSync(join("systemd", file), join(directory, file));
copyFileSync(
  "systemd/clawtab-terminals.conf",
  join(directory, "clawtab.service.d", "terminals.conf"),
);
for (const args of [
  ["--user", "daemon-reload"],
  [
    "--user",
    "enable",
    "--now",
    "clawtab-terminals.service",
    "clawtab-terminals.timer",
  ],
]) {
  const result = spawnSync("systemctl", args, { stdio: "inherit" });
  if (result.status !== 0) process.exit(result.status ?? 1);
}
console.log(
  "Persistent terminal startup installed; daemon restarts preserve these panes.",
);
