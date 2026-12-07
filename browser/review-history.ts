import { chromium, devices, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
const base = process.argv[2] ?? "https://clawtab-relay.cschmitz398.workers.dev";
const browser = await chromium.launch();
const context = await browser.newContext({
  ...devices["iPhone 13"],
  serviceWorkers: "block",
});
const page = await context.newPage();
const requests: number[] = [];
const modes = new Set<number>();
page.on("websocket", (socket) =>
  socket.on("framereceived", (frame) => {
    const value = JSON.parse(String(frame.payload)) as {
      message?: { type: string; data: string };
    };
    if (value.message?.type === "pty_output") {
      const data = Buffer.from(value.message.data, "base64").toString();
      for (const match of data.matchAll(/\x1b\[\?([\d;]+)([hl])/g))
        for (const mode of match[1]!.split(";").map(Number)) {
          if (match[2] === "h") modes.add(mode);
          else modes.delete(mode);
        }
    }
  }),
);
page.on("websocket", (socket) =>
  socket.on("framesent", (frame) => {
    const value = JSON.parse(String(frame.payload)) as {
      message?: { type: string; lines: number };
    };
    if (value.message?.type === "get_detected_process_logs")
      requests.push(value.message.lines);
  }),
);
try {
  await page.goto(base);
  const secret = readFileSync(".owner-credentials", "utf8")
    .split("Password: ")[1]!
    .trim();
  await page.locator("#secret").fill(secret);
  await page.getByRole("button", { name: "Connect device" }).click();
  await expect(page.locator("#status")).toHaveText("Connected", {
    timeout: 20000,
  });
  await page.getByRole("tab", { name: "tab1", exact: true }).click();
  await expect(
    page.locator(".terminal-instance:not([hidden]) .xterm-rows"),
  ).not.toHaveText("");
  const cdp = await context.newCDPSession(page);
  const history = page.locator(".terminal-history");
  const metrics = () =>
    history.evaluate((el) => ({
      top: el.scrollTop,
      height: el.scrollHeight,
      viewport: el.clientHeight,
      bottom: el.scrollHeight - el.clientHeight - el.scrollTop,
      width: el.scrollWidth,
    }));
  async function swipe() {
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: 180, y: 220 }],
    });
    for (let step = 1; step <= 20; step++) {
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [{ x: 180, y: 220 + step * 16 }],
      });
    }
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    });
  }
  console.log("Enabled terminal modes:", [...modes]);
  await swipe();
  await expect
    .poll(
      async () =>
        (await history.locator(".history-page").count()) > 0 ||
        (await page.locator("#notice").isVisible()),
    )
    .toBe(true);
  if (await history.isHidden()) {
    console.log(
      "The pane has no older scrollback; the app kept the live terminal visible.",
    );
  } else {
    console.log("Live first 320px swipe:", await metrics());
    await swipe();
    console.log("Live second 320px swipe:", await metrics());
    await page.mouse.move(180, 300);
    await page.mouse.wheel(0, -20000);
    await page.waitForTimeout(300);
    await expect(history).not.toHaveAttribute("aria-busy", "true");
    console.log(
      "Live prepend:",
      await metrics(),
      "requests:",
      requests,
      "status:",
      await page.locator(".history-status").textContent(),
    );
  }
} finally {
  await context.request.post(base + "/app/forget", {
    headers: { Origin: base },
  });
  await context.close();
  await browser.close();
}
