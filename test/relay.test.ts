import { env, SELF, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { owner } from "../src/owner.local";
import { jwt, secret, verifyJwt } from "../src/crypto";
import type { Relay } from "../src/worker";
declare global {
  namespace Cloudflare {
    interface Env {
      RELAY: DurableObjectNamespace<Relay>;
    }
  }
}
const base = "https://relay.test";
declare const __TEST_PASSWORD__: string;
const password = __TEST_PASSWORD__;
async function call(
  path: string,
  body?: unknown,
  token?: string,
  method = body ? "POST" : "GET",
) {
  return SELF.fetch(`${base}${path}`, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}
async function login() {
  const response = await call("/auth/login", { email: owner.email, password });
  expect(response.status).toBe(200);
  return response.json() as Promise<{
    access_token: string;
    refresh_token: string;
  }>;
}
async function pair(token: string) {
  const response = await call("/machines/pairing", {
    name: "test-host",
    platform: "linux",
    architecture: "x86_64",
  });
  const p = (await response.json()) as {
    pairing_id: string;
    poll_token: string;
    code: string;
  };
  expect(
    (await call("/machines/pairing/approve", { code: p.code }, token)).status,
  ).toBe(200);
  const result = await call("/machines/pairing/poll", p);
  expect(result.status).toBe(200);
  return {
    ...((await result.json()) as { device_id: string; device_token: string }),
    pairing: p,
  };
}
async function connect(path: string) {
  const response = await SELF.fetch(`${base}${path}`, {
    headers: { Upgrade: "websocket" },
  });
  expect(response.status).toBe(101);
  const ws = response.webSocket!;
  ws.accept();
  return ws;
}
type Msg = Record<string, unknown>;
function inbox(ws: WebSocket) {
  const queue: Msg[] = [];
  const history: Msg[] = [];
  const waiters: ((m: Msg) => void)[] = [];
  ws.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data)) as Msg;
    history.push(message);
    const resolve = waiters.shift();
    if (resolve) resolve(message);
    else queue.push(message);
  });
  return Object.assign(
    async function next(type: string): Promise<Msg> {
      for (let n = 0; n < 40; n++) {
        const message =
          queue.shift() ??
          (await new Promise<Msg>((resolve, reject) => {
            const timeout = setTimeout(
              () => reject(new Error(`Timeout waiting for ${type}`)),
              3000,
            );
            waiters.push((m) => {
              clearTimeout(timeout);
              resolve(m);
            });
          }));
        if (message.type === type) return message;
      }
      throw new Error(`Missing ${type}`);
    },
    { history },
  );
}
describe("personal relay", () => {
  beforeEach(async () => {
    await runInDurableObject(
      env.RELAY.get(env.RELAY.idFromName("personal")),
      (_instance, state) => {
        for (const socket of state.getWebSockets()) socket.close(1000);
        state.storage.sql.exec("DELETE FROM records WHERE key!='jwt-key'");
      },
    );
  });
  it("requires valid credentials, rejects registration, and rotates refresh tokens", async () => {
    expect(
      (await call("/auth/login", { email: owner.email, password: "wrong" }))
        .status,
    ).toBe(401);
    expect(
      (await call("/auth/register", { email: owner.email, password })).status,
    ).toBe(401);
    expect((await call("/machines")).status).toBe(401);
    const auth = await login();
    const refreshed = await call("/auth/refresh", {
      refresh_token: auth.refresh_token,
    });
    expect(refreshed.status).toBe(200);
    expect(
      (await call("/auth/refresh", { refresh_token: auth.refresh_token }))
        .status,
    ).toBe(401);
    expect(
      (await call("/subscription/status", undefined, auth.access_token)).status,
    ).toBe(200);
  });
  it("validates JWT signatures and expiry", async () => {
    const key = secret();
    const valid = await jwt(key, {
      iss: "clawtab",
      sub: owner.id,
      exp: Date.now() / 1000 + 60,
    });
    expect(await verifyJwt(key, valid)).not.toBeNull();
    expect(await verifyJwt(secret(), valid)).toBeNull();
    expect(
      await verifyJwt(key, await jwt(key, { iss: "clawtab", exp: 1 })),
    ).toBeNull();
  });
  it("binds polling to its secret, requires approval, and consumes each pairing once", async () => {
    const auth = await login();
    const p = (await (
      await call("/machines/pairing", {
        name: "host",
        platform: "linux",
        architecture: "x86_64",
      })
    ).json()) as Record<string, string>;
    expect(
      (await call("/machines/pairing/poll", { ...p, poll_token: "wrong" }))
        .status,
    ).toBe(401);
    expect(await (await call("/machines/pairing/poll", p)).json()).toEqual({
      status: "pending",
    });
    expect(
      (await call("/machines/pairing/approve", { code: p.code })).status,
    ).toBe(401);
    expect(
      (
        await call(
          "/machines/pairing/approve",
          { code: p.code },
          auth.access_token,
        )
      ).status,
    ).toBe(200);
    const polls = await Promise.all([
      call("/machines/pairing/poll", p),
      call("/machines/pairing/poll", p),
    ]);
    expect(polls.map((r) => r.status).sort()).toEqual([200, 401]);
  });
  it("routes only to the requested machine and caller, isolates streams, enforces control and stale execution", async () => {
    const auth = await login();
    const m = await pair(auth.access_token);
    expect(
      (
        await SELF.fetch(`${base}/ws?device_token=bad`, {
          headers: { Upgrade: "websocket" },
        })
      ).status,
    ).toBe(401);
    const host = await connect(`/ws?device_token=${m.device_token}`),
      hn = inbox(host);
    const client = await connect(`/v2/ws?token=${auth.access_token}`),
      cn = inbox(client);
    const observer = await connect(`/v2/ws?token=${auth.access_token}`),
      on = inbox(observer);
    const roster = await cn("machines");
    expect((roster.machines as Msg[])[0]!.online).toBe(true);
    await on("machines");
    await hn("host_request");
    const command = (
      ws: WebSocket,
      type: string,
      id: string,
      extra: Msg = {},
    ) =>
      ws.send(
        JSON.stringify({
          version: 2,
          machine_id: m.device_id,
          request_id: id,
          message: { type, pane_id: "%2", execution_id: "exec1", ...extra },
        }),
      );
    host.send(
      JSON.stringify({
        type: "detected_processes",
        id: "desktop_process_snapshot",
        processes: [
          { pane_id: "%2", execution_id: "exec1", tmux_session: "clawtab" },
        ],
      }),
    );
    await cn("machine_event");
    await on("machine_event");
    command(client, "subscribe_pty", "subscribe", {
      tmux_session: "clawtab",
      cols: 80,
      rows: 24,
    });
    await cn("terminal_control");
    const forwarded = await hn("subscribe_pty");
    expect(String(forwarded.id)).toMatch(/^v2:/);
    host.send(
      JSON.stringify({
        type: "subscribe_pty_ack",
        id: forwarded.id,
        success: true,
      }),
    );
    // A response is delivered to the requester, with its request ID restored.
    let response: Msg;
    do {
      response = await cn("machine_event");
    } while (
      response.request_id !== "subscribe" ||
      (response.message as Msg).type === "control_ack"
    );
    expect((response.message as Msg).id).toBe("subscribe");
    command(observer, "pty_input", "blocked", { data: "bHMK" });
    expect((await on("machine_error")).message).toMatch(/Take control/);
    command(client, "pty_input", "stale", {
      execution_id: "old",
      data: "bHMK",
    });
    expect((await cn("machine_error")).message).toMatch(/Execution changed/);
    command(client, "pty_input", "input", { data: "bHMK" });
    expect((await hn("pty_input")).data).toBe("bHMK");
    host.send(
      JSON.stringify({ type: "pty_output", pane_id: "%2", data: "b2s=" }),
    );
    do {
      response = await cn("machine_event");
    } while ((response.message as Msg).type !== "pty_output");
    expect((response.message as Msg).data).toBe("b2s=");
    // No PTY event or caller response was sent to the unsubscribed observer.
    observer.send(JSON.stringify({ type: "refresh_machines" }));
    expect((await on("machines")).machines).toBeDefined();
    expect(
      on.history.some(
        (m) =>
          m.type === "machine_event" &&
          ((m.message as Msg).type === "pty_output" ||
            m.request_id === "subscribe"),
      ),
    ).toBe(false);
    client.close();
    observer.close();
    host.close();
  });
  it("keeps machine replies isolated and rejects unknown machines", async () => {
    const auth = await login(),
      a = await pair(auth.access_token),
      b = await pair(auth.access_token);
    const hostA = await connect(`/ws?device_token=${a.device_token}`),
      an = inbox(hostA);
    const hostB = await connect(`/ws?device_token=${b.device_token}`),
      bn = inbox(hostB);
    const client = await connect(`/v2/ws?token=${auth.access_token}`),
      cn = inbox(client);
    await cn("machines");
    await an("host_request");
    await bn("host_request");
    client.send(
      JSON.stringify({
        version: 2,
        machine_id: b.device_id,
        request_id: "private",
        message: { type: "get_usage" },
      }),
    );
    const forwarded = await bn("get_usage");
    hostA.send(
      JSON.stringify({
        type: "usage_response",
        id: forwarded.id,
        usage: "wrong host",
      }),
    );
    hostB.send(
      JSON.stringify({
        type: "usage_response",
        id: forwarded.id,
        usage: "correct host",
      }),
    );
    const response = await cn("machine_event");
    expect(response.machine_id).toBe(b.device_id);
    expect((response.message as Msg).usage).toBe("correct host");
    expect(an.history.some((m) => m.type === "get_usage")).toBe(false);
    client.send(
      JSON.stringify({
        version: 2,
        machine_id: crypto.randomUUID(),
        request_id: "bad",
        message: { type: "get_usage" },
      }),
    );
    expect((await cn("machine_error")).message).toBe("Unknown machine");
    client.close();
    hostA.close();
    hostB.close();
  });
  it("revokes machine credentials", async () => {
    const auth = await login(),
      m = await pair(auth.access_token);
    expect(
      (
        await call(
          `/devices/${m.device_id}`,
          undefined,
          auth.access_token,
          "DELETE",
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await SELF.fetch(`${base}/ws?device_token=${m.device_token}`, {
          headers: { Upgrade: "websocket" },
        })
      ).status,
    ).toBe(401);
  });
  it("bounds HTTP bodies and blocks browser cross-origin requests", async () => {
    expect(
      (
        await SELF.fetch(`${base}/health`, {
          headers: { Origin: "https://evil.test" },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await SELF.fetch(`${base}/machines/pairing`, {
          method: "POST",
          body: "x".repeat(32769),
        })
      ).status,
    ).toBe(413);
  });
});
