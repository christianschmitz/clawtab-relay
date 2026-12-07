import { chromium, devices, expect } from "@playwright/test";
const linking = "http://localhost:8790";
const browser = await chromium.launch();
const context = await browser.newContext({
  ...devices["iPhone 13"],
  serviceWorkers: "block",
});
const page = await context.newPage();
let streamed = false;
page.on("websocket", (ws) =>
  ws.on("framereceived", (frame) => {
    try {
      const data = JSON.parse(String(frame.payload)) as {
        type?: string;
        message?: { type?: string; data?: string };
      };
      if (
        data.type === "machine_event" &&
        data.message?.type === "pty_output" &&
        data.message.data
      )
        streamed = true;
    } catch {
      /* Non-JSON frames are not terminal data. */
    }
  }),
);
try {
  await page.goto(linking);
  const href = await page
    .getByRole("link", { name: "Connect on this device" })
    .getAttribute("href");
  if (!href)
    throw new Error("Generate a fresh invitation on the LAN page first.");
  await page.goto(href);
  await page.getByRole("button", { name: "Connect device" }).click();
  await page.locator("#workspace").waitFor({ state: "visible" });
  await expect(page.locator("#status")).toHaveText("Connected",{timeout:20000});
  if ((await page.getByRole("tab").count()) !== 5)
    throw new Error("Expected five terminals.");
  await page.getByRole("tab", { name: "tab5", exact: true }).click();
  await page
    .locator(".terminal-instance:not([hidden]) .xterm-screen")
    .first()
    .waitFor({ state: "visible" });
  for (let attempt = 0; attempt < 50 && !streamed; attempt++)
    await new Promise((resolve) => setTimeout(resolve, 200));
  if (!streamed)
    throw new Error("No terminal output arrived through the PWA socket.");
  if (new URL(page.url()).hash)
    throw new Error("Invitation was not removed from history.");
  await page.reload();
  await expect(page.locator("#status")).toHaveText("Connected",{timeout:20000});
  console.log(
    "Live PWA verified: QR enrollment, five tabs, terminal renderer and remembered-device reconnection.",
  );
  await page.getByRole("button", { name: "Open app menu" }).click();
  page.on("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "Forget this device" }).click();
  await page.locator("#setup").waitFor({ state: "visible" });
  console.log("Temporary smoke-test device revoked.");
} finally {
  await context.close();
  await browser.close();
}
// Leave a fresh invitation for the owner after consuming the test invitation.
for (let attempt = 0; attempt < 12; attempt++) {
  const response = await fetch(linking + "/new", {
    method: "POST",
    headers: { Origin: linking },
    redirect: "manual",
  });
  if (response.status === 303) {
    console.log("Fresh QR invitation is ready on the LAN page.");
    break;
  }
  if (attempt === 11)
    throw new Error("Generate another QR code from the LAN page.");
  await new Promise((resolve) => setTimeout(resolve, 1000));
}
