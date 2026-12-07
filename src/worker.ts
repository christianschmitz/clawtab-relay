import { transcribe } from "./transcription";
import { DurableObject } from "cloudflare:workers";
import { owner } from "./owner.local";
import { equal, hash, jwt, passwordHash, secret, verifyJwt } from "./crypto";
interface Env {
  RELAY: DurableObjectNamespace<Relay>;
  ASSETS: Fetcher;
  OPENAI_API_KEY?: string;
}
type Json = Record<string, unknown>;
interface Attachment {
  role: "host" | "client";
  id: string;
  machine?: string;
  expires: number;
  viewers: string[];
  browserDevice?: string;
  browserSession?: string;
}
interface Machine {
  id: string;
  owner_id: string;
  name: string;
  platform: string;
  architecture: string;
  version: string;
  capabilities: unknown;
  last_seen: string;
}
interface Pairing {
  id: string;
  code: string;
  poll: string;
  name: string;
  platform: string;
  architecture: string;
  approved: boolean;
  expires: number;
}
interface Pending {
  client: string;
  machine: string;
  request: string;
  expires: number;
}
interface Lease {
  client: string;
  expires: number;
  cols: number;
  rows: number;
}
const json = (data: unknown, status = 200) =>
  Response.json(data, {
    status,
    headers: {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}
function text(value: unknown, max = 128): string {
  if (typeof value !== "string" || !value.trim() || value.length > max)
    throw new HttpError(400, "Invalid field");
  return value;
}
function object(value: unknown): Json {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new HttpError(400, "Expected object");
  return value as Json;
}
const snapshots = new Set([
  "detected_processes",
  "jobs_changed",
  "jobs_list",
  "claude_questions",
  "agent_activity",
  "auto_yes_panes",
  "pinned_items",
  "messages_changed",
]);
const commands = new Set([
  "list_jobs",
  "detect_processes",
  "get_settings",
  "get_usage",
  "get_detected_process_logs",
  "subscribe_pty",
  "unsubscribe_pty",
  "pty_input",
  "pty_resize",
  "tmux_pane_key",
  "send_detected_process_input",
  "set_pane_display_name",
  "set_pinned_item",
  "merge_pinned_items",
  "get_notification_history",
  "subscribe_logs",
  "unsubscribe_logs",
  "list_agent_actions",
]);
const noAck = new Set([
  "pty_input",
  "pty_resize",
  "unsubscribe_pty",
  "unsubscribe_logs",
  "tmux_pane_key",
]);
export class Relay extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS records (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires REAL NOT NULL DEFAULT 0)",
    );
    ctx.storage.sql.exec(
      "CREATE INDEX IF NOT EXISTS records_expiry ON records(expires)",
    );
    if (!this.get<string>("jwt-key")) this.put("jwt-key", secret());
  }
  private get<T>(key: string): T | undefined {
    const row = this.ctx.storage.sql
      .exec<{ value: string }>(
        "SELECT value FROM records WHERE key=? AND (expires=0 OR expires>?)",
        key,
        Date.now(),
      )
      .toArray()[0];
    return row ? (JSON.parse(row.value) as T) : undefined;
  }
  private put(key: string, value: unknown, expires = 0) {
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO records(key,value,expires) VALUES(?,?,?)",
      key,
      JSON.stringify(value),
      expires,
    );
  }
  private del(key: string) {
    this.ctx.storage.sql.exec("DELETE FROM records WHERE key=?", key);
  }
  private all<T>(prefix: string): T[] {
    return this.ctx.storage.sql
      .exec<{ value: string }>(
        "SELECT value FROM records WHERE substr(key,1,?)=? AND (expires=0 OR expires>?) LIMIT 256",
        prefix.length,
        prefix,
        Date.now(),
      )
      .toArray()
      .map((r) => JSON.parse(r.value) as T);
  }
  private rate(key: string, limit: number, ms = 60000) {
    const k = `rate:${key}`;
    const current = this.get<{ n: number; until: number }>(k) ?? {
      n: 0,
      until: Date.now() + ms,
    };
    if (current.n >= limit) throw new HttpError(429, "Too many requests");
    current.n++;
    this.put(k, current, current.until);
  }
  private attachment(ws: WebSocket): Attachment {
    return ws.deserializeAttachment() as Attachment;
  }
  private sockets(role?: Attachment["role"]): WebSocket[] {
    return this.ctx
      .getWebSockets()
      .filter(
        (s) =>
          s.readyState === 1 && (!role || this.attachment(s).role === role),
      );
  }
  private host(machine: string) {
    return this.sockets("host").find(
      (s) => this.attachment(s).machine === machine,
    );
  }
  private clientAllowed(auth: Attachment): boolean {
    return (
      auth.expires > Date.now() &&
      (!auth.browserDevice ||
        (!!this.get(`browser-device:${auth.browserDevice}`) &&
          !!this.get(`browser-session:${auth.browserSession}`)))
    );
  }
  private async browserSession(
    request: Request,
  ): Promise<{ device: string; key: string; expires: number }> {
    const value = /(?:^|;\s*)clawtab_session=([A-Za-z0-9_-]{43})(?:;|$)/.exec(
      request.headers.get("Cookie") ?? "",
    )?.[1];
    if (!value) throw new HttpError(401, "Device not connected");
    const key = await hash(value);
    const session = this.get<{ device: string; expires: number }>(
      `browser-session:${key}`,
    );
    if (!session || !this.get(`browser-device:${session.device}`))
      throw new HttpError(401, "Device authorization expired");
    return { ...session, key };
  }
  private send(ws: WebSocket, value: unknown) {
    const auth = this.attachment(ws);
    if (auth.role === "client" && !this.clientAllowed(auth)) {
      try {
        ws.close(1008, "Token expired");
      } catch {
        /* already closed */
      }
      return;
    }
    try {
      ws.send(JSON.stringify(value));
    } catch {
      try {
        ws.close(1011, "Reconnect");
      } catch {
        /* already closed */
      }
    }
  }
  private machines() {
    return this.all<Machine>("machine:").map((m) => ({
      ...m,
      owned: true,
      online: !!this.host(m.id),
      connection_id: this.host(m.id)
        ? this.attachment(this.host(m.id)!).id
        : null,
      rental: null,
      hosted: null,
    }));
  }
  private roster(ws?: WebSocket) {
    const value = { type: "machines", version: 2, machines: this.machines() };
    for (const s of ws ? [ws] : this.sockets("client"))
      this.send(s, { ...value, connection_id: this.attachment(s).id });
  }
  private event(
    ws: WebSocket,
    machine: string,
    message: Json,
    request?: string,
  ) {
    this.send(ws, {
      type: "machine_event",
      version: 2,
      machine_id: machine,
      ...(request ? { request_id: request } : {}),
      message,
    });
  }
  private async auth(token: string): Promise<number> {
    const claims = await verifyJwt(this.get<string>("jwt-key")!, token);
    if (!claims || claims.sub !== owner.id)
      throw new HttpError(401, "Unauthorized");
    return Number(claims.exp) * 1000;
  }
  private async tokens() {
    const refresh = secret();
    const now = Math.floor(Date.now() / 1000);
    this.put(
      `refresh:${await hash(refresh)}`,
      true,
      Date.now() + 30 * 86400000,
    );
    return {
      user_id: owner.id,
      access_token: await jwt(this.get<string>("jwt-key")!, {
        sub: owner.id,
        email: owner.email,
        iat: now,
        exp: now + 900,
        iss: "clawtab",
      }),
      refresh_token: refresh,
    };
  }
  async fetch(request: Request): Promise<Response> {
    try {
      return await this.route(request);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status);
      return json({ error: "Internal relay error" }, 500);
    }
  }
  private async body(request: Request): Promise<Json> {
    const reader = request.body?.getReader();
    if (!reader) throw new HttpError(400, "Body required");
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 32768) {
        await reader.cancel();
        throw new HttpError(413, "Body too large");
      }
      chunks.push(value);
    }
    try {
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const c of chunks) {
        bytes.set(c, offset);
        offset += c.length;
      }
      return object(JSON.parse(new TextDecoder().decode(bytes)));
    } catch {
      throw new HttpError(400, "Invalid JSON");
    }
  }
  private async route(request: Request): Promise<Response> {
    const url = new URL(request.url),
      p = url.pathname,
      method = request.method;
    this.ctx.storage.sql.exec(
      "DELETE FROM records WHERE expires>0 AND expires<=?",
      Date.now(),
    );
    if (p === "/health" && method === "GET")
      return json({
        ok: true,
        implementation: "clawtab-relay-workers",
        protocol: 2,
      });
    if (
      p.startsWith("/app/") &&
      (method === "POST" || p === "/app/ws") &&
      request.headers.get("Origin") !== url.origin
    )
      throw new HttpError(403, "Same-origin request required");
    if (method === "POST" && p === "/app/enroll") {
      this.rate("enroll:global", 20);
      this.rate(
        `enroll:${request.headers.get("CF-Connecting-IP") ?? "local"}`,
        5,
      );
      const body = await this.body(request);
      let link: { expires: number; used: boolean } | undefined;
      const linkKey =
        typeof body.link_secret === "string"
          ? `browser-link:${await hash(text(body.link_secret, 256))}`
          : undefined;
      if (linkKey) {
        link = this.get(linkKey);
        if (!link || link.used)
          throw new HttpError(
            401,
            "This invitation was used or expired. Generate a new QR code.",
          );
      } else if (
        !equal(
          await passwordHash(text(body.secret, 1024), owner.salt),
          owner.passwordHash,
        )
      )
        throw new HttpError(401, "That secret is not valid. Try again.");
      const credential = secret(),
        digest = await hash(credential),
        id = crypto.randomUUID(),
        expires = Date.now() + 365 * 86400000;
      if (this.all("browser-device:").length >= 20)
        throw new HttpError(409, "Device limit reached");
      if (linkKey) {
        const current = this.get<{ expires: number; used: boolean }>(linkKey);
        if (!current || current.used)
          throw new HttpError(
            401,
            "This invitation was used or expired. Generate a new QR code.",
          );
        this.put(linkKey, { ...current, used: true }, current.expires);
      }
      this.put(
        `browser-device:${digest}`,
        { id, created: new Date().toISOString(), expires },
        expires,
      );
      const response = json({ device_secret: credential });
      response.headers.set(
        "Set-Cookie",
        `clawtab_device=${credential}; HttpOnly; Secure; SameSite=Strict; Path=/app; Max-Age=31536000`,
      );
      return response;
    }
    if (method === "POST" && p === "/app/session") {
      this.rate("browser-session", 120);
      const body = await this.body(request);
      const cookie = /(?:^|;\s*)clawtab_device=([A-Za-z0-9_-]{43})(?:;|$)/.exec(
        request.headers.get("Cookie") ?? "",
      )?.[1];
      const raw = body.device_secret ?? cookie;
      if (typeof raw !== "string")
        throw new HttpError(401, "Connect this device first.");
      const device = await hash(text(raw, 256));
      if (!this.get(`browser-device:${device}`))
        throw new HttpError(
          401,
          "Reconnect this device with your setup secret.",
        );
      const credential = secret(),
        digest = await hash(credential),
        expires = Date.now() + 600000;
      this.put(`browser-session:${digest}`, { device, expires }, expires);
      const response = json({ expires_at: expires });
      response.headers.set(
        "Set-Cookie",
        `clawtab_session=${credential}; HttpOnly; Secure; SameSite=Strict; Path=/app; Max-Age=600`,
      );
      return response;
    }
    if (method === "POST" && p === "/app/transcribe") {
      const session = await this.browserSession(request);
      this.rate(`transcribe:${session.device}`, 10);
      this.rate("transcribe:global", 120, 3600000);
      const response = await transcribe(request, this.env.OPENAI_API_KEY);
      await this.browserSession(request);
      return response;
    }
    if (method === "POST" && p === "/app/forget") {
      const session = await this.browserSession(request);
      this.del(`browser-device:${session.device}`);
      this.del(`browser-session:${session.key}`);
      for (const socket of this.sockets("client"))
        if (this.attachment(socket).browserDevice === session.device)
          socket.close(1008, "Device forgotten");
      const response = json({ ok: true });
      response.headers.set(
        "Set-Cookie",
        "clawtab_session=; HttpOnly; Secure; SameSite=Strict; Path=/app; Max-Age=0",
      );
      response.headers.append(
        "Set-Cookie",
        "clawtab_device=; HttpOnly; Secure; SameSite=Strict; Path=/app; Max-Age=0",
      );
      return response;
    }
    if ((p === "/ws" || p === "/v2/ws" || p === "/app/ws") && method === "GET")
      return this.upgrade(request, url);
    if (method === "POST" && p === "/auth/login") {
      this.rate("login:global", 30);
      this.rate(
        `login:${request.headers.get("CF-Connecting-IP") ?? "local"}`,
        5,
      );
      const b = await this.body(request);
      const email = text(b.email, 254).toLowerCase().trim();
      const pass = text(b.password, 1024);
      const derived = await passwordHash(pass, owner.salt);
      if (!equal(email, owner.email) || !equal(derived, owner.passwordHash))
        throw new HttpError(401, "Invalid credentials");
      return json(await this.tokens());
    }
    if (method === "POST" && p === "/auth/refresh") {
      this.rate("refresh", 60);
      const b = await this.body(request);
      const key = `refresh:${await hash(text(b.refresh_token, 256))}`;
      if (!this.get(key)) throw new HttpError(401, "Unauthorized");
      this.del(key);
      return json(await this.tokens());
    }
    if (method === "POST" && p === "/machines/pairing") {
      this.rate("pairing", 10, 600000);
      if (this.all("machine:").length >= 5)
        throw new HttpError(409, "Machine limit reached");
      const b = await this.body(request);
      const poll = secret(),
        id = crypto.randomUUID(),
        code = crypto.randomUUID().replace(/-/g, "").slice(0, 10).toUpperCase();
      const pairing: Pairing = {
        id,
        code,
        poll: await hash(poll),
        name: text(b.name, 100),
        platform: text(b.platform, 32),
        architecture: text(b.architecture, 32),
        approved: false,
        expires: Date.now() + 600000,
      };
      this.put(`pairing:${id}`, pairing, pairing.expires);
      return json({
        pairing_id: id,
        code,
        poll_token: poll,
        expires_in: 600,
        interval: 10,
      });
    }
    if (method === "POST" && p === "/machines/pairing/poll") {
      this.rate("poll", 120);
      const b = await this.body(request);
      const pollHash = await hash(text(b.poll_token, 256));
      const id = text(b.pairing_id);
      const pair = this.get<Pairing>(`pairing:${id}`);
      if (!pair || !equal(pair.poll, pollHash))
        throw new HttpError(401, "Invalid or expired pairing");
      if (!pair.approved) return json({ status: "pending" });
      const credential = secret(),
        device = crypto.randomUUID();
      const credentialHash = await hash(credential);
      // Recheck after asynchronous hashing: only one concurrent poll may consume a pairing.
      if (!this.get<Pairing>(`pairing:${id}`))
        throw new HttpError(401, "Pairing already consumed");
      if (this.all("machine:").length >= 5)
        throw new HttpError(409, "Machine limit reached");
      this.del(`pairing:${id}`);
      this.put(`machine:${device}`, {
        id: device,
        owner_id: owner.id,
        name: pair.name,
        platform: pair.platform,
        architecture: pair.architecture,
        version: "",
        capabilities: [],
        last_seen: new Date().toISOString(),
      } satisfies Machine);
      this.put(`device:${credentialHash}`, device);
      this.put(`device-hash:${device}`, credentialHash);
      this.roster();
      return json({
        status: "paired",
        device_id: device,
        device_token: credential,
      });
    }
    await this.auth(
      (request.headers.get("Authorization") ?? "").replace(/^Bearer /, ""),
    );
    if (method === "POST" && p === "/app/link") {
      this.rate("create-link", 6);
      const credential = secret(),
        digest = await hash(credential),
        id = crypto.randomUUID(),
        expires = Date.now() + 600000;
      this.put(`browser-link:${digest}`, { expires, used: false }, expires);
      this.put(`browser-link-id:${id}`, { digest, expires }, expires);
      return json({ id, link_secret: credential, expires_at: expires });
    }
    if (method === "GET" && p === "/app/link/status") {
      const record = this.get<{ digest: string; expires: number }>(
        `browser-link-id:${text(url.searchParams.get("id"))}`,
      );
      const link = record
        ? this.get<{ used: boolean }>(`browser-link:${record.digest}`)
        : undefined;
      return json({ status: !link ? "expired" : link.used ? "used" : "ready" });
    }
    if (method === "POST" && p === "/machines/pairing/approve") {
      const b = await this.body(request);
      const code = text(b.code).replace(/[ -]/g, "").toUpperCase();
      const pair = this.all<Pairing>("pairing:").find(
        (x) => x.code === code && !x.approved,
      );
      if (!pair) throw new HttpError(409, "Code expired or already approved");
      pair.approved = true;
      this.put(`pairing:${pair.id}`, pair, pair.expires);
      return json({ ok: true });
    }
    if (method === "GET" && p === "/machines") return json(this.machines());
    if (method === "GET" && p === "/devices")
      return json(
        this.machines().map((m) => ({
          ...m,
          is_online: m.online,
          created_at: m.last_seen,
        })),
      );
    if (method === "DELETE" && /^\/devices\/[^/]+$/.test(p)) {
      const id = p.split("/")[2]!;
      const digest = this.get<string>(`device-hash:${id}`);
      if (!digest) throw new HttpError(404, "Unknown machine");
      this.del(`device:${digest}`);
      this.del(`device-hash:${id}`);
      this.del(`machine:${id}`);
      for (const s of this.sockets("host"))
        if (this.attachment(s).machine === id) s.close(1008, "Revoked");
      this.ctx.storage.sql.exec(
        "DELETE FROM records WHERE substr(key,1,?)=?",
        `snapshot:${id}:`.length,
        `snapshot:${id}:`,
      );
      this.roster();
      return json({ ok: true });
    }
    if (method === "GET" && p === "/subscription/status")
      return json({
        subscribed: true,
        hosted_workspace_eligible: false,
        relay_included: true,
        status: "self_hosted",
        current_period_end: null,
        provider: null,
        providers: [],
      });
    if (p === "/account/preferences") {
      if (method === "GET") return json(this.get("preferences") ?? {});
      if (method === "POST") {
        const b = await this.body(request);
        this.put("preferences", b);
        return json(b);
      }
    }
    if (method === "GET" && ["/shares", "/notifications/history"].includes(p))
      return json([]);
    if (method === "POST" && p === "/machines/push-token")
      return json({ ok: true, push_supported: false });
    if (method === "GET" && /^\/machines\/[^/]+\/grants$/.test(p))
      return json({ shares: [] });
    throw new HttpError(404, "Unsupported endpoint");
  }
  private async upgrade(request: Request, url: URL): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket")
      throw new HttpError(426, "WebSocket required");
    const device = url.searchParams.get("device_token");
    let attachment: Attachment;
    if (device && url.pathname === "/ws") {
      const machine = this.get<string>(`device:${await hash(device)}`);
      if (!machine || !this.get(`machine:${machine}`))
        throw new HttpError(401, "Unauthorized");
      attachment = {
        role: "host",
        machine,
        id: crypto.randomUUID(),
        expires: 0,
        viewers: [],
      };
    } else {
      if (url.pathname !== "/v2/ws" && url.pathname !== "/app/ws")
        throw new HttpError(400, "Use machine protocol v2");
      const browser =
        url.pathname === "/app/ws"
          ? await this.browserSession(request)
          : undefined;
      attachment = {
        role: "client",
        id: crypto.randomUUID(),
        expires:
          browser?.expires ??
          (await this.auth(url.searchParams.get("token") ?? "")),
        ...(browser
          ? { browserDevice: browser.device, browserSession: browser.key }
          : {}),
        viewers: [],
      };
      if (this.sockets("client").length >= 12)
        throw new HttpError(429, "Connection limit reached");
    }
    const pair = new WebSocketPair(),
      server = pair[1];
    if (attachment.role === "host") {
      const previous = this.host(attachment.machine!);
      if (previous) previous.close(1012, "Replaced");
      this.clearMachineSession(attachment.machine!);
    }
    server.serializeAttachment(attachment);
    this.ctx.acceptWebSocket(server, [attachment.role]);
    if (attachment.role === "host") {
      this.send(server, {
        type: "welcome",
        connection_id: attachment.machine,
        server_version: "0.1.0",
      });
      this.send(server, {
        type: "host_request",
        id: "machine_info",
        request: { action: "info" },
      });
      this.roster();
    } else {
      this.roster(server);
      for (const machine of this.machines().filter((m) => m.online))
        for (const snapshot of this.all<Json>(`snapshot:${machine.id}:`))
          this.event(server, machine.id, snapshot);
    }
    return new Response(null, { status: 101, webSocket: pair[0] });
  }
  private clearMachineSession(machine: string) {
    for (const prefix of [`lease:${machine}:`, `snapshot:${machine}:`])
      this.ctx.storage.sql.exec(
        "DELETE FROM records WHERE substr(key,1,?)=?",
        prefix.length,
        prefix,
      );
  }
  async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer) {
    try {
      this.ctx.storage.sql.exec(
        "DELETE FROM records WHERE expires>0 AND expires<=?",
        Date.now(),
      );
      const a = this.attachment(ws);
      if (
        typeof data !== "string" ||
        new TextEncoder().encode(data).length > 2 * 1024 * 1024
      ) {
        ws.close(1009, "Frame too large");
        return;
      }
      if (a.role === "host") {
        if (this.host(a.machine!) !== ws || !this.get(`machine:${a.machine}`)) {
          ws.close(1008, "Stale machine");
          return;
        }
        this.hostMessage(ws, object(JSON.parse(data)));
        return;
      }
      if (!this.clientAllowed(a)) {
        ws.close(1008, "Token expired");
        return;
      }
      this.rate(`ws:${a.id}`, 600);
      const value = object(JSON.parse(data));
      try {
        this.clientMessage(ws, value);
      } catch (e) {
        this.send(ws, {
          type: "machine_error",
          request_id: value.request_id,
          message: e instanceof HttpError ? e.message : "Invalid command",
        });
      }
    } catch {
      ws.close(1008, "Invalid message");
    }
  }
  private hostMessage(ws: WebSocket, message: Json) {
    const a = this.attachment(ws),
      machine = a.machine!,
      kind = String(message.type);
    if (message.id === "machine_info" && kind === "host_response") {
      const info = object(message.result),
        record = this.get<Machine>(`machine:${machine}`)!;
      record.version = String(info.version ?? "");
      record.capabilities = info.capabilities ?? [];
      record.last_seen = new Date().toISOString();
      this.put(`machine:${machine}`, record);
      this.roster();
      return;
    }
    if (typeof message.id === "string" && message.id.startsWith("v2:")) {
      const pending = this.get<Pending>(`pending:${message.id}`);
      if (!pending || pending.machine !== machine) return;
      this.del(`pending:${message.id}`);
      const client = this.sockets("client").find(
        (s) => this.attachment(s).id === pending.client,
      );
      if (client)
        this.event(
          client,
          machine,
          { ...message, id: pending.request },
          pending.request,
        );
      return;
    }
    if (snapshots.has(kind))
      this.put(
        `snapshot:${machine}:${kind === "jobs_list" ? "jobs_changed" : kind}`,
        message,
        Date.now() + 86400000,
      );
    else if (
      ![
        "pty_output",
        "pty_exit",
        "log_line",
        "log_output",
        "message_notification",
      ].includes(kind)
    )
      return;
    for (const client of this.sockets("client")) {
      const c = this.attachment(client);
      if (!this.clientAllowed(c)) continue;
      if (
        ["pty_output", "pty_exit"].includes(kind) &&
        !c.viewers.includes(`${machine}:${message.pane_id}`)
      )
        continue;
      this.event(client, machine, message);
    }
  }
  private control(
    ws: WebSocket,
    machine: string,
    pane: string,
    lease: Lease | undefined,
    request: string,
  ) {
    const id = lease && lease.expires > Date.now() ? lease.client : null;
    for (const client of this.sockets("client"))
      if (
        client === ws ||
        this.attachment(client).viewers.includes(`${machine}:${pane}`)
      )
        this.send(client, {
          type: "terminal_control",
          machine_id: machine,
          pane_id: pane,
          controller: id,
        });
    this.event(ws, machine, { type: "control_ack", controller: id }, request);
  }
  private clientMessage(ws: WebSocket, value: Json) {
    if (value.type === "refresh_machines") {
      this.roster(ws);
      return;
    }
    const a = this.attachment(ws),
      machine = text(value.machine_id),
      request = text(value.request_id),
      message = object(value.message),
      kind = text(message.type);
    if (value.version !== 2) throw new HttpError(400, "Unsupported protocol");
    if (!this.get<Machine>(`machine:${machine}`))
      throw new HttpError(403, "Unknown machine");
    const host = this.host(machine);
    if (!host) throw new HttpError(409, "Machine offline");
    const pane =
      typeof message.pane_id === "string" ? text(message.pane_id) : undefined;
    if (pane) {
      if (!/^%\d+$/.test(pane))
        throw new HttpError(400, "Only tmux terminals are supported");
      const processes = this.get<Json>(
        `snapshot:${machine}:detected_processes`,
      );
      const current = Array.isArray(processes?.processes)
        ? processes.processes.map(object).find((p) => p.pane_id === pane)
        : undefined;
      if (!current && !["unsubscribe_pty", "release_control"].includes(kind))
        throw new HttpError(409, "Refresh terminal list");
      if (
        current?.execution_id &&
        current.execution_id !== message.execution_id &&
        !["unsubscribe_pty", "release_control"].includes(kind)
      )
        throw new HttpError(409, "Execution changed; refresh terminal");
      const key = `lease:${machine}:${pane}`,
        lease = this.get<Lease>(key);
      const controls =
        !!lease && lease.client === a.id && lease.expires > Date.now();
      const cols =
        typeof message.cols === "number"
          ? Math.max(1, Math.min(500, Math.floor(message.cols)))
          : 80;
      const rows =
        typeof message.rows === "number"
          ? Math.max(1, Math.min(300, Math.floor(message.rows)))
          : 24;
      if (["take_control", "renew_control", "release_control"].includes(kind)) {
        if (kind === "take_control" || (kind === "renew_control" && controls))
          this.put(
            key,
            {
              client: a.id,
              expires: Date.now() + 30000,
              cols: lease?.cols ?? cols,
              rows: lease?.rows ?? rows,
            },
            Date.now() + 30000,
          );
        else if (kind === "release_control" && controls) this.del(key);
        else throw new HttpError(409, "Terminal controlled by another client");
        this.control(ws, machine, pane, this.get(key), request);
        return;
      }
      if (kind === "subscribe_pty") {
        const viewer = `${machine}:${pane}`;
        if (!a.viewers.includes(viewer)) a.viewers.push(viewer);
        if (a.viewers.length > 20)
          throw new HttpError(429, "Too many terminal subscriptions");
        ws.serializeAttachment(a);
        if (!lease)
          this.put(
            key,
            { client: a.id, expires: Date.now() + 30000, cols, rows },
            Date.now() + 30000,
          );
        const active = this.get<Lease>(key)!;
        message.cols = active.cols;
        message.rows = active.rows;
        this.control(ws, machine, pane, active, request);
      }
      if (
        [
          "pty_input",
          "pty_resize",
          "tmux_pane_key",
          "send_detected_process_input",
        ].includes(kind) &&
        !controls
      )
        throw new HttpError(409, "Take control before sending input");
      if (kind === "pty_resize") {
        this.put(key, { ...lease!, cols, rows }, lease!.expires);
        message.cols = cols;
        message.rows = rows;
      }
      if (kind === "unsubscribe_pty") {
        a.viewers = a.viewers.filter((v) => v !== `${machine}:${pane}`);
        ws.serializeAttachment(a);
        if (controls) this.del(key);
        if (
          this.sockets("client").some((s) =>
            this.attachment(s).viewers.includes(`${machine}:${pane}`),
          )
        ) {
          this.event(ws, machine, { type: "sent" }, request);
          return;
        }
      }
    } else if (
      [
        "subscribe_pty",
        "unsubscribe_pty",
        "pty_input",
        "pty_resize",
        "tmux_pane_key",
        "send_detected_process_input",
      ].includes(kind)
    )
      throw new HttpError(400, "Pane required");
    if (!commands.has(kind))
      throw new HttpError(400, "Command not supported by personal relay");
    if (typeof message.data === "string" && message.data.length > 65536)
      throw new HttpError(413, "Input too large");
    if (typeof message.text === "string" && message.text.length > 65536)
      throw new HttpError(413, "Input too large");
    const id = `v2:${crypto.randomUUID()}`;
    if (!noAck.has(kind)) {
      if (
        this.all<Pending>("pending:").filter((p) => p.client === a.id).length >=
        128
      )
        throw new HttpError(429, "Too many pending requests");
      this.put(
        `pending:${id}`,
        {
          client: a.id,
          machine,
          request,
          expires: Date.now() + 120000,
        } satisfies Pending,
        Date.now() + 120000,
      );
    }
    this.send(host, { ...message, id });
    if (noAck.has(kind)) this.event(ws, machine, { type: "sent" }, request);
  }
  webSocketClose(ws: WebSocket, code: number) {
    this.cleanup(ws);
    try {
      ws.close(code === 1005 ? 1000 : code);
    } catch {
      /* already closed */
    }
  }
  webSocketError(ws: WebSocket) {
    this.cleanup(ws);
    try {
      ws.close(1011, "Connection error");
    } catch {
      /* already closed */
    }
  }
  private cleanup(ws: WebSocket) {
    const a = this.attachment(ws);
    if (a.role === "host") {
      if (!this.host(a.machine!)) {
        this.clearMachineSession(a.machine!);
        this.roster();
      }
      return;
    }
    for (const key of a.viewers) {
      const split = key.indexOf(":"),
        machine = key.slice(0, split),
        pane = key.slice(split + 1);
      const lease = this.get<Lease>(`lease:${key}`);
      if (lease?.client === a.id) this.del(`lease:${key}`);
      if (
        !this.sockets("client").some(
          (s) => s !== ws && this.attachment(s).viewers.includes(key),
        )
      ) {
        const host = this.host(machine);
        if (host) this.send(host, { type: "unsubscribe_pty", pane_id: pane });
      }
    }
    for (const pending of this.ctx.storage.sql
      .exec<{ key: string; value: string }>(
        "SELECT key,value FROM records WHERE key LIKE 'pending:%'",
      )
      .toArray())
      if ((JSON.parse(pending.value) as Pending).client === a.id)
        this.del(pending.key);
  }
}
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const origin = request.headers.get("Origin");
    const own = new URL(request.url).origin;
    if (origin && origin !== own)
      return json({ error: "Cross-origin requests are disabled" }, 403);
    const path = new URL(request.url).pathname;
    const api =
      /^\/(?:app\/|auth\/|machines(?:\/|$)|devices(?:\/|$)|subscription\/|account(?:\/|$)|shares(?:\/|$)|notifications\/|health$|ws$|v2\/ws$)/.test(
        path,
      );
    if (api)
      return env.RELAY.get(env.RELAY.idFromName("personal")).fetch(request);
    const asset = await env.ASSETS.fetch(request);
    const response = new Response(asset.body, asset);
    response.headers.set("X-Content-Type-Options", "nosniff");
    response.headers.set("Referrer-Policy", "no-referrer");
    response.headers.set(
      "Permissions-Policy",
      "camera=(self), microphone=(self), geolocation=()",
    );
    response.headers.set(
      "Content-Security-Policy",
      `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ${own.replace(/^http/, "ws")}; font-src 'self'; worker-src 'self'; manifest-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`,
    );
    if (path === "/sw.js") response.headers.set("Cache-Control", "no-cache");
    return response;
  },
} satisfies ExportedHandler<Env>;
