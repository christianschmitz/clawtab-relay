import { writeFile, access } from "node:fs/promises";
import { passwordHash, secret } from "../src/crypto.ts";
try {
  await access("src/owner.local.ts");
  throw new Error(
    "Owner already configured; remove src/owner.local.ts explicitly to rotate credentials.",
  );
} catch (e) {
  if (!(e instanceof Error && "code" in e && e.code === "ENOENT")) throw e;
}
const password = secret();
const salt = secret();
const owner = {
  id: crypto.randomUUID(),
  email: "cschmitz398@gmail.com",
  salt,
  passwordHash: await passwordHash(password, salt),
};
await writeFile(
  "src/owner.local.ts",
  `export const owner = ${JSON.stringify(owner, null, 2)};\n`,
  { mode: 0o600 },
);
await writeFile(
  ".owner-credentials",
  `Email: ${owner.email}\nPassword: ${password}\n`,
  { mode: 0o600 },
);
console.log(
  "Owner configured. Login credentials saved privately in .owner-credentials.",
);
