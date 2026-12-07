import { readFile } from "node:fs/promises";
import { owner } from "../src/owner.local.ts";
const url = process.argv[2],
  code = process.argv[3];
if (!url?.startsWith("https://") || !code)
  throw new Error("Usage: node scripts/approve.ts HTTPS_URL PAIRING_CODE");
const password = (await readFile(".owner-credentials", "utf8"))
  .split("Password: ")[1]!
  .trim();
const login = await fetch(`${url}/auth/login`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ email: owner.email, password }),
});
if (!login.ok) throw new Error(`Login failed: ${login.status}`);
const { access_token } = (await login.json()) as { access_token: string };
const response = await fetch(`${url}/machines/pairing/approve`, {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    Authorization: `Bearer ${access_token}`,
  },
  body: JSON.stringify({ code }),
});
if (!response.ok) throw new Error(`Approval failed: ${response.status}`);
console.log("Own host pairing approved on the personal relay.");
