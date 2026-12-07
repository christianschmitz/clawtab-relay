import { request } from "node:https";
import { randomBytes } from "node:crypto";
const base = process.argv[2];
if (!base?.startsWith("https://"))
  throw new Error("Usage: node scripts/access-check.ts HTTPS_URL");
for (const path of ["/machines", "/devices", "/subscription/status"]) {
  const response = await fetch(base + path);
  if (response.status !== 401)
    throw new Error(`${path}: expected 401, got ${response.status}`);
  console.log(path, ": unauthenticated access denied");
}
for (const path of ["/v2/ws?token=invalid", "/ws?device_token=invalid"]) {
  await new Promise<void>((resolve, reject) => {
    const req = request(
      base + path,
      {
        headers: {
          Connection: "Upgrade",
          Upgrade: "websocket",
          "Sec-WebSocket-Version": "13",
          "Sec-WebSocket-Key": randomBytes(16).toString("base64"),
        },
      },
      (response) => {
        response.resume();
        if (response.statusCode === 401) resolve();
        else
          reject(
            new Error(
              `Invalid credential received HTTP ${response.statusCode}`,
            ),
          );
      },
    );
    req.setTimeout(10000, () =>
      req.destroy(new Error("Access check timed out")),
    );
    req.on("upgrade", (_res, socket) => {
      socket.destroy();
      reject(new Error("SECURITY FAILURE: invalid credential accepted"));
    });
    req.on("error", reject);
    req.end();
  });
  console.log(path.split("?")[0], ": invalid WebSocket credential denied");
}
