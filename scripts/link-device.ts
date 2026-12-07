import { createServer, type IncomingMessage } from "node:http";
import { readFile } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import QRCode from "qrcode";
import { owner } from "../src/owner.local.ts";
const relay = "https://clawtab-relay.cschmitz398.workers.dev";
const port = Number(process.argv[2] ?? 8790);
if (!Number.isInteger(port) || port < 1024 || port > 65535)
  throw new Error("Use a port between 1024 and 65535.");
const password = (await readFile(".owner-credentials", "utf8"))
  .split("Password: ")[1]!
  .trim();
let accessToken = "",
  accessExpires = 0;
async function ownerToken() {
  if (Date.now() < accessExpires) return accessToken;
  const response = await fetch(`${relay}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: owner.email, password }),
  });
  if (!response.ok)
    throw new Error(`Relay sign-in failed (${response.status}).`);
  const auth = (await response.json()) as { access_token: string };
  accessToken = auth.access_token;
  accessExpires = Date.now() + 13 * 60000;
  return accessToken;
}
interface Invitation {
  id: string;
  link_secret: string;
  expires_at: number;
  url: string;
  png: Buffer;
}
let current: Invitation;
let lastGenerated = 0;
async function generate() {
  if (Date.now() - lastGenerated < 10000)
    throw new Error("Wait a few seconds before generating another link.");
  const response = await fetch(`${relay}/app/link`, {
    method: "POST",
    headers: { Origin: relay, Authorization: `Bearer ${await ownerToken()}` },
  });
  if (!response.ok)
    throw new Error(
      `Could not create invitation (${response.status}). Deploy the latest relay first.`,
    );
  const invite = (await response.json()) as Omit<Invitation, "url" | "png">;
  const url = `${relay}/#link=${invite.link_secret}`;
  current = {
    ...invite,
    url,
    png: await QRCode.toBuffer(url, {
      width: 600,
      margin: 3,
      errorCorrectionLevel: "M",
      color: { dark: "#102017", light: "#ffffff" },
    }),
  };
  lastGenerated = Date.now();
}
async function state() {
  if (Date.now() >= current.expires_at) return "expired";
  try {
    const response = await fetch(
      `${relay}/app/link/status?id=${encodeURIComponent(current.id)}`,
      { headers: { Authorization: `Bearer ${await ownerToken()}` } },
    );
    if (response.ok)
      return ((await response.json()) as { status: string }).status;
  } catch {
    /* Display local expiry when the network is unavailable. */
  }
  return "ready";
}
function sameOrigin(request: IncomingMessage) {
  try {
    return (
      new URL(String(request.headers.origin)).host === request.headers.host
    );
  } catch {
    return false;
  }
}
await generate();
const server = createServer(async (request, response) => {
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader(
    "Content-Security-Policy",
    "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  );
  const path = (request.url ?? "/").split("?")[0];
  if (request.method === "POST" && path === "/new") {
    request.resume();
    if (!sameOrigin(request)) {
      response.writeHead(403).end("Open this page from its LAN address first.");
      return;
    }
    try {
      await generate();
      response.writeHead(303, { Location: "/" }).end();
    } catch {
      response
        .writeHead(429)
        .end("Could not create a new QR code. Wait ten seconds and try again.");
    }
    return;
  }
  if (request.method === "GET" && path === "/qr.png") {
    response.setHeader("Content-Type", "image/png");
    response.end(current.png);
    return;
  }
  if (request.method !== "GET" || path !== "/") {
    request.resume();
    response.writeHead(404).end("Not found");
    return;
  }
  const status = await state(),
    ready = status === "ready",
    remaining = Math.max(
      0,
      Math.ceil((current.expires_at - Date.now()) / 60000),
    );
  response.setHeader("Content-Type", "text/html; charset=utf-8");
  response.end(
    `<!doctype html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="refresh" content="10"><title>Link a device · Tabs</title><style>*{box-sizing:border-box}body{margin:0;min-height:100svh;background:#0c1014;color:#e5eee7;font:16px -apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;display:grid;place-items:center;padding:28px}main{width:100%;max-width:440px;text-align:center}small{font-size:12px;letter-spacing:2px;color:#96c6a3}h1{font-weight:500;font-size:36px;letter-spacing:-1px;margin:18px 0 12px}p{color:#9db3a4;line-height:1.6}img{display:block;width:100%;max-width:320px;height:auto;margin:28px auto;border-radius:16px}a,button{display:block;background:#a4efbd;border:0;border-radius:9px;color:#102017;padding:15px 20px;width:100%;font:600 16px inherit;text-decoration:none}form{margin-top:20px}button{font-family:inherit;cursor:pointer}.minor{font-size:13px;color:#7e9786}.success{font-size:60px;color:#a4efbd;margin:32px}</style></head><body><main><small>TABS / DEVICE LINKING</small><h1>${ready ? "Your desk. On your phone." : status === "used" ? "Device connected." : "This invitation expired."}</h1><p>${ready ? "Scan this QR code with your phone’s camera." : "Generate a fresh invitation to link another device."}</p>${ready ? '<img src="/qr.png" alt="One-time QR invitation to connect this device"/>' : '<div class="success">' + (status === "used" ? "✓" : "◷") + "</div>"}${ready ? `<p>One use · expires in ${remaining} minute${remaining === 1 ? "" : "s"}</p><a href="${current.url}" rel="noreferrer">Connect on this device</a>` : ""}<form method="POST" action="/new"><button type="submit">Generate another QR code</button></form><p class="minor">This invitation authorizes terminal access.<br/>Share it only with the device you want to connect.</p><p class="minor">On iPhone: open Tabs in Safari, then Share → Add to Home Screen. Your permanent setup secret is never in the QR.</p></main></body></html>`,
  );
});
server.requestTimeout = 10000;
server.headersTimeout = 10000;
server.listen(port, "0.0.0.0", () => {
  console.log(`\nTabs device linking is available on your LAN (port ${port}).`);
  const urls = new Set([`http://localhost:${port}`]);
  for (const addresses of Object.values(networkInterfaces()))
    for (const address of addresses ?? [])
      if (address.family === "IPv4" && !address.internal)
        urls.add(`http://${address.address}:${port}`);
  for (const url of urls) console.log(`  ${url}`);
  console.log(
    "\nScan the QR code on that page. Invitations are single-use and expire in 10 minutes.\nPress Ctrl+C to stop the LAN server.",
  );
});
server.on("error", (error) => {
  console.error(error.message);
  process.exitCode = 1;
});
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.on(signal, () => server.close(() => process.exit(0)));
