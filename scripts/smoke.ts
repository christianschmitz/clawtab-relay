import { readFile } from "node:fs/promises";
import { owner } from "../src/owner.local.ts";
const base = process.argv[2];
if (!base?.startsWith("https://"))
  throw new Error("Usage: node scripts/smoke.ts HTTPS_URL");
const password = (await readFile(".owner-credentials", "utf8"))
  .split("Password: ")[1]!
  .trim();
const response = await fetch(`${base}/auth/login`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ email: owner.email, password }),
});
if (!response.ok) throw new Error(`Login failed: ${response.status}`);
const { access_token } = (await response.json()) as { access_token: string };
const roster = await fetch(`${base}/machines`, {
  headers: { Authorization: `Bearer ${access_token}` },
});
const machines = (await roster.json()) as {
  id: string;
  name: string;
  online: boolean;
}[];
console.log(
  "Machines:",
  machines.map((m) => ({ name: m.name, online: m.online })),
);
const machine = machines.find((m) => m.name === "thinkcentre" && m.online);
if (!machine) throw new Error("thinkcentre is offline");
const ws = new WebSocket(
  `${base.replace(/^http/, "ws")}/v2/ws?token=${encodeURIComponent(access_token)}`,
);
const result = await new Promise<void>((resolve, reject) => {
  const timeout = setTimeout(() => {
    ws.close();
    reject(new Error("Terminal stream verification timed out"));
  }, 15000);
  const send = (request_id: string, message: Record<string, unknown>) =>
    ws.send(
      JSON.stringify({
        version: 2,
        machine_id: machine.id,
        request_id,
        message,
      }),
    );
  let subscribed = false;
  ws.addEventListener("message", (event) => {
    const envelope = JSON.parse(String(event.data)) as Record<string, unknown>;
    if (envelope.type === "machine_error") {
      clearTimeout(timeout);
      reject(new Error(String(envelope.message)));
      ws.close();
      return;
    }
    if (envelope.type !== "machine_event" || envelope.machine_id !== machine.id)
      return;
    const message = envelope.message as Record<string, unknown>;
    if (message.type === "detected_processes" && !subscribed) {
      const processes = message.processes as {
        pane_id: string;
        display_name?: string;
        window_name: string;
        execution_id?: string;
        tmux_session: string;
      }[];
      const tabs = processes.filter((p) => p.tmux_session === "clawtab");
      console.log(
        "Detected terminals:",
        tabs.map((p) => p.display_name ?? p.window_name),
      );
      if (tabs.length !== 5) {
        clearTimeout(timeout);
        reject(new Error("Expected five Clawtab terminals"));
        ws.close();
        return;
      }
      const pane = tabs.find((p) => p.display_name === "tab5") ?? tabs[4]!;
      subscribed = true;
      send("smoke-stream", {
        type: "subscribe_pty",
        pane_id: pane.pane_id,
        execution_id: pane.execution_id,
        tmux_session: pane.tmux_session,
        cols: 80,
        rows: 24,
      });
    }
    if (message.type === "pty_output") {
      console.log(
        "Authenticated terminal stream received:",
        String(message.data).length,
        "base64 characters",
      );
      clearTimeout(timeout);
      ws.close();
      resolve();
    }
  });
  ws.addEventListener("open", () =>
    send("smoke-detect", { type: "detect_processes" }),
  );
  ws.addEventListener("error", () => {
    clearTimeout(timeout);
    reject(new Error("WebSocket error"));
  });
});
void result;
