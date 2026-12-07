import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";
function tmux(args: string[], required = true) {
  const result = spawnSync("/usr/bin/tmux", args, { encoding: "utf8" });
  if (required && result.status !== 0)
    throw new Error(`tmux ${args[0]} failed: ${result.stderr}`);
  return result;
}
if (tmux(["has-session", "-t", "=clawtab"], false).status !== 0)
  tmux([
    "new-session",
    "-d",
    "-s",
    "clawtab",
    "-n",
    "clawtab-shell-tab1",
    "-c",
    homedir(),
  ]);
for (let i = 1; i <= 5; i++) {
  const label = `tab${i}`,
    name = `clawtab-shell-${label}`;
  const windows = tmux([
    "list-windows",
    "-t",
    "=clawtab",
    "-F",
    "#{window_name}",
  ])
    .stdout.trim()
    .split("\n");
  if (windows.includes(label))
    tmux(["rename-window", "-t", `clawtab:${label}`, name]);
  else if (!windows.includes(name))
    tmux(["new-window", "-d", "-t", "clawtab:", "-n", name, "-c", homedir()]);
  const target = `clawtab:${name}`;
  for (const option of ["automatic-rename", "allow-rename", "remain-on-exit"])
    tmux(["set-option", "-w", "-t", target, option, "off"]);
  for (const option of ["window-status-format", "window-status-current-format"])
    tmux([
      "set-option",
      "-w",
      "-t",
      target,
      option,
      "#I:#{@clawtab-display-name}",
    ]);
  tmux(["set-option", "-w", "-t", target, "@clawtab-display-name", label]);
  tmux(["set-option", "-p", "-t", target, "@clawtab-display-name", label]);
  tmux(["select-pane", "-t", target, "-T", label]);
}
const configDir = join(homedir(), ".config", "clawtab");
mkdirSync(configDir, { recursive: true, mode: 0o700 });
const protectedFile = join(configDir, "protected_panes.json");
let protectedIds: string[] = [];
try {
  const previous = JSON.parse(readFileSync(protectedFile, "utf8")) as {
    protected_pane_ids?: unknown;
  };
  if (Array.isArray(previous.protected_pane_ids))
    protectedIds = previous.protected_pane_ids.filter(
      (id): id is string => typeof id === "string",
    );
} catch (e) {
  if (!(e instanceof Error && "code" in e && e.code === "ENOENT")) throw e;
}
const liveIds = new Set(
  tmux(["list-panes", "-a", "-F", "#{pane_id}"]).stdout.trim().split("\n"),
);
protectedIds = protectedIds.filter((id) => liveIds.has(id));
const ownIds = tmux(["list-panes", "-s", "-t", "=clawtab", "-F", "#{pane_id}"])
  .stdout.trim()
  .split("\n");
writeFileSync(
  protectedFile + ".new",
  JSON.stringify({
    protected_pane_ids: [...new Set([...protectedIds, ...ownIds])],
  }),
  { mode: 0o600 },
);
renameSync(protectedFile + ".new", protectedFile);
console.log("Five generic Clawtab terminals are ready.");
