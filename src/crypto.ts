export const encode = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
export const decode = (s: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) =>
    c.charCodeAt(0),
  );
export const secret = (): string =>
  encode(crypto.getRandomValues(new Uint8Array(32)));
export const hash = async (s: string): Promise<string> =>
  encode(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)),
    ),
  );
export async function passwordHash(
  password: string,
  salt: string,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  return encode(
    new Uint8Array(
      await crypto.subtle.deriveBits(
        {
          name: "PBKDF2",
          hash: "SHA-256",
          salt: decode(salt),
          iterations: 100000,
        },
        key,
        256,
      ),
    ),
  );
}
export function equal(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++)
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}
export async function jwt(
  key: string,
  claims: Record<string, unknown>,
): Promise<string> {
  const data = `${encode(new TextEncoder().encode('{"alg":"HS256","typ":"JWT"}'))}.${encode(new TextEncoder().encode(JSON.stringify(claims)))}`;
  const k = await crypto.subtle.importKey(
    "raw",
    decode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return `${data}.${encode(new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(data))))}`;
}
export async function verifyJwt(
  key: string,
  token: string,
): Promise<Record<string, unknown> | null> {
  try {
    const [header, body, signature, extra] = token.split(".");
    if (
      !header ||
      !body ||
      !signature ||
      extra ||
      JSON.parse(new TextDecoder().decode(decode(header))).alg !== "HS256"
    )
      return null;
    const k = await crypto.subtle.importKey(
      "raw",
      decode(key),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"],
    );
    if (
      !(await crypto.subtle.verify(
        "HMAC",
        k,
        decode(signature),
        new TextEncoder().encode(`${header}.${body}`),
      ))
    )
      return null;
    const claims = JSON.parse(new TextDecoder().decode(decode(body))) as Record<
      string,
      unknown
    >;
    return claims.iss === "clawtab" &&
      typeof claims.exp === "number" &&
      claims.exp > Date.now() / 1000
      ? claims
      : null;
  } catch {
    return null;
  }
}
