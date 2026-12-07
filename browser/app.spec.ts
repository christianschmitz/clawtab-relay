import { test, expect, type Page, type WebSocketRoute } from "@playwright/test";
import { readFileSync } from "node:fs";
const secret = readFileSync(".owner-credentials", "utf8")
  .split("Password: ")[1]!
  .trim();
interface Envelope {
  request_id: string;
  message: Record<string, unknown>;
}
async function mockRelay(
  page: Page,
  scrollback = false,
  historyOptions: { delay?: number; total?: number } = {},
) {
  const commands: Envelope[] = [];
  let connections = 0;
  let captures = 0;
  let current: WebSocketRoute | undefined;
  await page.route("**/app/enroll", (route) =>
    route.fulfill({ json: { device_secret: "test-device-credential" } }),
  );
  await page.route("**/app/session", async (route) => {
    const value = route.request().postDataJSON() as { device_secret?: string };
    return route.fulfill({
      status: value.device_secret ? 200 : 401,
      json: value.device_secret
        ? { expires_at: Date.now() + 600000 }
        : { error: "Connect this device first." },
    });
  });
  await page.route("**/app/forget", (route) =>
    route.fulfill({ json: { ok: true } }),
  );
  const processes = Array.from({ length: 5 }, (_, i) => ({
    pane_id: `%${i + 2}`,
    display_name: `tab${i + 1}`,
    window_name: `clawtab-shell-tab${i + 1}`,
    tmux_session: "clawtab",
    execution_id: `exec${i + 1}`,
  }));
  await page.routeWebSocket("**/app/ws", (ws) => {
    current = ws;
    connections++;
    const event = (message: Record<string, unknown>, request?: string) =>
      ws.send(
        JSON.stringify({
          type: "machine_event",
          version: 2,
          machine_id: "machine",
          message,
          ...(request ? { request_id: request } : {}),
        }),
      );
    ws.send(
      JSON.stringify({
        type: "machines",
        connection_id: "phone",
        machines: [{ id: "machine", name: "thinkcentre", online: true }],
      }),
    );
    ws.onMessage((raw) => {
      const envelope = JSON.parse(String(raw)) as Envelope;
      commands.push(envelope);
      const m = envelope.message;
      if (m.type === "detect_processes")
        event({ type: "detected_processes", processes });
      if (m.type === "get_detected_process_logs") {
        const total = (historyOptions.total ?? 900) + captures++ * 3;
        const logs = Array.from(
          { length: total },
          (_, i) => `\x1b[31mhistory line ${i + 1} <text>\x1b[0m`,
        )
          .slice(-Number(m.lines))
          .join("\n");
        setTimeout(
          () =>
            event({ type: "detected_process_logs", logs }, envelope.request_id),
          historyOptions.delay ?? 50,
        );
      }
      if (m.type === "subscribe_pty") {
        ws.send(
          JSON.stringify({
            type: "terminal_control",
            machine_id: "machine",
            pane_id: m.pane_id,
            controller: "phone",
          }),
        );
        event(
          { type: "subscribe_pty_ack", success: true },
          envelope.request_id,
        );
        event({
          type: "pty_output",
          pane_id: m.pane_id,
          data: Buffer.from(
            scrollback
              ? Array.from(
                  { length: 250 },
                  (_, i) => `\x1b[31mhistory line ${i + 1}\x1b[0m\r\n`,
                ).join("")
              : `\r\nchristian@thinkcentre:~$ ${m.pane_id}\r\n`,
          ).toString("base64"),
        });
      }
    });
  });
  return {
    commands,
    output(text: string) {
      current?.send(
        JSON.stringify({
          type: "machine_event",
          machine_id: "machine",
          message: {
            type: "pty_output",
            pane_id: "%2",
            data: Buffer.from(text).toString("base64"),
          },
        }),
      );
    },
    get connections() {
      return connections;
    },
    disconnect() {
      current?.close();
    },
  };
}
async function enroll(page: Page) {
  await page.goto("/");
  await page.locator("#secret").fill("long-test-secret");
  await page.getByRole("button", { name: "Connect device" }).click();
  await expect(page.getByRole("status").first()).toHaveText("Connected");
}
test("mobile enrollment persists and reconnects, with five generic tabs and no customization", async ({
  page,
}) => {
  const relay = await mockRelay(page);
  await enroll(page);
  await expect(page.getByRole("tab")).toHaveCount(5);
  await expect(
    page.getByRole("tab", { name: "tab1", exact: true }),
  ).toHaveAttribute("aria-selected", "true");
  await page.getByRole("tab", { name: "tab3", exact: true }).click();
  await expect
    .poll(() =>
      relay.commands.some(
        (c) => c.message.type === "subscribe_pty" && c.message.pane_id === "%4",
      ),
    )
    .toBe(true);
  await page.reload();
  await expect(page.locator("#workspace")).toBeVisible();
  await expect(
    page.getByRole("tab", { name: "tab3", exact: true }),
  ).toHaveAttribute("aria-selected", "true");
  await expect(
    page.getByRole("button", { name: /custom|settings|model|provider/i }),
  ).toHaveCount(0);
  const area = await page.locator("#terminal").boundingBox();
  expect(area!.height).toBeGreaterThan(page.viewportSize()!.height * 0.8);
  expect(area!.y).toBeLessThan(60);
  await page.screenshot({ path: "/tmp/tabs-mobile.png" });
});
test("terminal control keys send to the selected pane, reconnect does not replay input", async ({
  page,
}) => {
  const relay = await mockRelay(page);
  await enroll(page);
  await expect
    .poll(() => relay.commands.some((c) => c.message.type === "subscribe_pty"))
    .toBe(true);
  await page.getByRole("button", { name: "Esc", exact: true }).click();
  await expect
    .poll(
      () => relay.commands.filter((c) => c.message.type === "pty_input").length,
    )
    .toBe(1);
  expect(
    Buffer.from(
      String(
        relay.commands.find((c) => c.message.type === "pty_input")!.message
          .data,
      ),
      "base64",
    ).toString(),
  ).toBe("\x1b");
  relay.disconnect();
  await expect.poll(() => relay.connections).toBe(2);
  expect(
    relay.commands.filter((c) => c.message.type === "pty_input"),
  ).toHaveLength(1);
});
test("QR invitation is removed from history and exchanged once on confirmation", async ({
  page,
}) => {
  await mockRelay(page);
  let body: unknown;
  await page.route("**/app/enroll", (route) => {
    body = route.request().postDataJSON();
    return route.fulfill({ json: { device_secret: "paired-by-qr" } });
  });
  await page.goto("/#link=single-use-invitation");
  await expect(page).toHaveURL("http://localhost:8788/");
  await expect(
    page.getByText("This invitation links only this device.", { exact: false }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Connect device" }).click();
  await expect(page.locator("#workspace")).toBeVisible();
  expect(body).toEqual({ link_secret: "single-use-invitation" });
});
test("forgetting revokes the device and removes persisted credentials", async ({
  page,
}) => {
  await mockRelay(page);
  await enroll(page);
  await page.getByRole("button", { name: "Open app menu" }).click();
  page.on("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "Forget this device" }).click();
  await expect(page.locator("#setup")).toBeVisible();
  await page.reload();
  await expect(page.locator("#setup")).toBeVisible();
});
test("manifest, service worker and install instructions are available", async ({
  page,
  request,
}) => {
  await mockRelay(page);
  await page.goto("/");
  await page.getByRole("button", { name: "Install on your phone" }).click();
  await expect(page.getByRole("dialog")).toContainText("Add to Home Screen");
  const manifest = await (await request.get("/manifest.webmanifest")).json();
  expect(manifest.display).toBe("standalone");
  expect(manifest.icons).toHaveLength(3);
  const sw = await request.get("/sw.js");
  expect(sw.ok()).toBe(true);
  expect(await sw.text()).not.toContain("__APP_ASSETS__");
});
test("real browser enrollment uses a secure session and can be revoked", async ({
  page,
}) => {
  await page.goto("/");
  await page.locator("#secret").fill(secret);
  await page.getByRole("button", { name: "Connect device" }).click();
  await expect(page.locator("#workspace")).toBeVisible();
  const cookies = await page.context().cookies();
  const session = cookies.find((c) => c.name === "clawtab_session");
  expect(session?.httpOnly).toBe(true);
  expect(session?.secure).toBe(true);
  expect(session?.sameSite).toBe("Strict");
  await page.getByRole("button", { name: "Open app menu" }).click();
  page.on("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "Forget this device" }).click();
  await expect(page.locator("#setup")).toBeVisible();
});

test.describe("installed app shell", () => {
  test.use({ serviceWorkers: "allow" });
  test("opens offline and never caches device credentials or terminal APIs", async ({
    page,
    context,
  }) => {
    await page.goto("/");
    await page.locator("#secret").fill(secret);
    await page.getByRole("button", { name: "Connect device" }).click();
    await expect(page.locator("#workspace")).toBeVisible();
    await page.evaluate(async () => {
      await navigator.serviceWorker.ready;
      if (!navigator.serviceWorker.controller)
        await new Promise<void>((resolve) =>
          navigator.serviceWorker.addEventListener(
            "controllerchange",
            () => resolve(),
            { once: true },
          ),
        );
    });
    const cached = await page.evaluate(async () => {
      const result: string[] = [];
      for (const name of await caches.keys()) {
        for (const request of await (await caches.open(name)).keys())
          result.push(new URL(request.url).pathname);
      }
      return result;
    });
    expect(cached).toContain("/");
    expect(cached.some((path) => path.startsWith("/app/"))).toBe(false);
    await context.setOffline(true);
    await page.reload();
    await expect(page.locator("#workspace")).toBeVisible();
    await expect(page.locator("#status")).toHaveText("Offline");
    await context.setOffline(false);
    await expect(page.locator("#status")).not.toHaveText("Offline");
    await page.getByRole("button", { name: "Open app menu" }).click();
    page.on("dialog", (dialog) => dialog.accept());
    await page.getByRole("button", { name: "Forget this device" }).click();
    await expect(page.locator("#setup")).toBeVisible();
  });
});

test("scanner opens and gives a usable fallback if the camera is unavailable", async ({
  page,
}) => {
  await mockRelay(page);
  await page.goto("/");
  await page.getByRole("button", { name: "Scan QR code", exact: true }).click();
  await expect(page.getByRole("dialog")).toContainText("Scan your invitation");
  await expect(page.locator("#scan-error")).toBeVisible({ timeout: 15000 });
  await page.getByRole("button", { name: "Close scanner" }).click();
  await expect(page.locator("#setup")).toBeVisible();
});

test("camera scanner decodes a QR invitation and enrolls this device", async ({
  page,
}) => {
  const { default: QRCode } = await import("qrcode");
  const token = "a".repeat(43);
  const image = await QRCode.toDataURL(`http://localhost:8788/#link=${token}`, {
    width: 480,
    margin: 4,
  });
  await page.addInitScript(
    ({ image }) => {
      Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
        value: async () => {
          const canvas = document.createElement("canvas");
          canvas.width = 1080;
          canvas.height = 1920;
          const img = new Image();
          img.src = image;
          await img.decode();
          const ctx = canvas.getContext("2d")!;
          ctx.fillStyle = "#888";
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.translate(540, 960);
          ctx.rotate(0.12);
          ctx.drawImage(img, -240, -240, 480, 480);
          return canvas.captureStream(10);
        },
      });
    },
    { image },
  );
  await mockRelay(page);
  let redeemed: unknown;
  await page.route("**/app/enroll", (route) => {
    redeemed = route.request().postDataJSON();
    return route.fulfill({ json: { device_secret: "camera-paired" } });
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Scan QR code", exact: true }).click();
  await expect(page.locator("#workspace")).toBeVisible({ timeout: 15000 });
  expect(redeemed).toEqual({ link_secret: token });
  await expect(page.locator("#scan-dialog")).not.toBeVisible();
});

for (const gesture of ["wheel", "touch"] as const) {
  test(`native history opens with ${gesture}, renders ANSI, and returns to input`, async ({
    page,
  }) => {
    const relay = await mockRelay(page);
    await enroll(page);
    const terminal = page.locator(".terminal-instance:not([hidden])");
    await expect(terminal.locator(".xterm-rows")).toContainText(
      "christian@thinkcentre",
    );
    if (gesture === "wheel") {
      await terminal.hover();
      await page.mouse.wheel(0, -100);
    } else {
      await terminal.dispatchEvent("touchstart", {
        touches: [{ identifier: 1, clientY: 200 }],
      });
      await terminal.dispatchEvent("touchmove", {
        touches: [{ identifier: 1, clientY: 300 }],
      });
    }
    const history = page.getByRole("region", { name: "Terminal history" });
    await expect(history).toContainText("history line 900 <text>");
    await expect(history).not.toContainText("\x1b[");
    await expect(history.locator("span").first()).toHaveCSS(
      "color",
      "rgb(187, 0, 0)",
    );
    await expect(history.locator("text")).toHaveCount(0);
    expect(relay.commands.some((c) => c.message.type === "tmux_pane_key")).toBe(
      false,
    );
    await expect(history).toHaveCSS("overflow-y", "auto");
    await page.getByRole("button", { name: "Return to prompt" }).click();
    await expect(history).toBeHidden();
    await expect(terminal.locator(".xterm-helper-textarea")).toBeFocused();
  });
}

test("history prepends only older rows, preserves position, and ignores live output", async ({
  page,
}) => {
  const relay = await mockRelay(page);
  await enroll(page);
  const terminal = page.locator(".terminal-instance:not([hidden])");
  await expect(terminal.locator(".xterm-rows")).toContainText(
    "christian@thinkcentre",
  );
  await terminal.hover();
  await page.mouse.wheel(0, -100);
  const history = page.getByRole("region", { name: "Terminal history" });
  await expect(history.locator(".history-page")).toHaveCount(1);
  const originalY = await history.evaluate((element) => {
    element.scrollTop = 50;
    return element.querySelector(".history-page")!.getBoundingClientRect().y;
  });
  await expect(history.locator(".history-page")).toHaveCount(2);
  const preservedY = (await history
    .locator(".history-page")
    .last()
    .boundingBox())!.y;
  expect(Math.abs(preservedY - originalY)).toBeLessThan(2);
  const text = await history.innerText();
  expect((text.match(/history line 645 /g) ?? []).length).toBe(1);
  expect(text).toContain("history line 392");
  expect(text).not.toContain("history line 901");
  const top = await history.evaluate((element) => element.scrollTop);
  relay.output("\r\nnew live output\r\n");
  await expect(terminal.locator(".xterm-rows")).toContainText(
    "new live output",
  );
  expect(await history.evaluate((element) => element.scrollTop)).toBe(top);
  expect(await history.innerText()).toBe(text);
  expect(
    relay.commands
      .filter((c) => c.message.type === "get_detected_process_logs")
      .map((c) => c.message.lines),
  ).toEqual([256, 512]);
  for (const count of [3, 4]) {
    await history.evaluate((element) => {
      element.scrollTop = 50;
    });
    await expect(history.locator(".history-page")).toHaveCount(count);
  }
  await history.evaluate((element) => {
    element.scrollTop = 0;
  });
  await expect(history).toContainText("history line 1 <text>");
  await expect(history).not.toHaveAttribute("aria-busy", "true");
  expect(
    relay.commands
      .filter((c) => c.message.type === "get_detected_process_logs")
      .map((c) => c.message.lines),
  ).toEqual([256, 512, 768, 1024]);
  await page.getByRole("tab", { name: "tab2", exact: true }).click();
  await expect(history).toBeHidden();
});

async function mockSpeech(page: Page, denied = false, contexts: string[] = []) {
  const uploads: string[] = [];
  await page.route("**/app/transcribe", async (route) => {
    uploads.push(route.request().headers()["content-type"] ?? "");
    contexts.push(
      decodeURIComponent(
        route.request().headers()["x-dictation-context"] ?? "",
      ),
    );
    await route.fulfill({
      json: { text: "hello from my phone\nsecond line\u001b" },
    });
  });
  await page.addInitScript(
    ({ denied }) => {
      const track = {
        stop() {
          window.dispatchEvent(new Event("recording-stopped"));
        },
      };
      Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
        value: async () => {
          if (denied)
            throw new DOMException("Permission denied", "NotAllowedError");
          return { getTracks: () => [track] };
        },
      });
      class Recorder {
        static isTypeSupported(type: string) {
          return type === "audio/mp4";
        }
        mimeType = "audio/mp4";
        state = "inactive";
        ondataavailable: ((event: { data: Blob }) => void) | null = null;
        onstop: (() => void) | null = null;
        onerror: (() => void) | null = null;
        start() {
          this.state = "recording";
        }
        stop() {
          this.state = "inactive";
          setTimeout(() => {
            this.ondataavailable?.({
              data: new Blob(["audio fixture"], { type: this.mimeType }),
            });
            this.onstop?.();
          }, 10);
        }
      }
      Object.defineProperty(window, "MediaRecorder", {
        value: Recorder,
        configurable: true,
      });
    },
    { denied },
  );
  return uploads;
}

test("hold microphone inserts final speech once on release without Enter", async ({
  page,
}) => {
  const uploads = await mockSpeech(page);
  const relay = await mockRelay(page);
  await enroll(page);
  const mic = page.locator("#dictate");
  await expect(
    page.locator(".terminal-instance:not([hidden]) .xterm-rows"),
  ).toContainText("christian@thinkcentre");
  await mic.hover();
  await page.mouse.down();
  await expect(mic).toHaveAttribute("aria-pressed", "true");
  expect(
    relay.commands.filter((c) => c.message.type === "pty_input"),
  ).toHaveLength(0);
  expect(uploads).toHaveLength(0);
  await page.mouse.up();
  await expect
    .poll(
      () => relay.commands.filter((c) => c.message.type === "pty_input").length,
    )
    .toBe(1);
  const sent = relay.commands.find(
    (c) => c.message.type === "pty_input",
  )!.message;
  expect(uploads).toEqual(["audio/mp4"]);
  expect(sent.pane_id).toBe("%2");
  expect(Buffer.from(String(sent.data), "base64").toString()).toBe(
    "hello from my phone second line",
  );
  await expect(mic).toHaveAttribute("aria-pressed", "false");
  await expect(mic).toHaveAttribute("aria-busy", "false");
});

test("switching tabs cancels dictation without inserting into another terminal", async ({
  page,
}) => {
  const uploads = await mockSpeech(page);
  const relay = await mockRelay(page);
  await enroll(page);
  const mic = page.locator("#dictate");
  await expect(
    page.locator(".terminal-instance:not([hidden]) .xterm-rows"),
  ).toContainText("christian@thinkcentre");
  await mic.focus();
  await page.keyboard.down("Space");
  await expect(mic).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("tab", { name: "tab2", exact: true }).click();
  await page.keyboard.up("Space");
  await expect(mic).toHaveAttribute("aria-pressed", "false");
  await expect(
    page.locator(".terminal-instance:not([hidden]) .xterm-rows"),
  ).toContainText("%3");
  expect(
    relay.commands.filter((c) => c.message.type === "pty_input"),
  ).toHaveLength(0);
});

test("microphone permission denial resets button and explains how to retry", async ({
  page,
}) => {
  await mockSpeech(page, true);
  const relay = await mockRelay(page);
  await enroll(page);
  await expect(
    page.locator(".terminal-instance:not([hidden]) .xterm-rows"),
  ).toContainText("christian@thinkcentre");
  await page.locator("#dictate").focus();
  await page.keyboard.down("Space");
  await expect(page.locator("#notice")).toContainText(
    "Allow microphone access",
  );
  await page.keyboard.up("Space");
  await expect(page.locator("#dictate")).toHaveAttribute(
    "aria-pressed",
    "false",
  );
  expect(
    relay.commands.filter((c) => c.message.type === "pty_input"),
  ).toHaveLength(0);
  const response = await page.request.get("/");
  expect(response.headers()["permissions-policy"]).toContain(
    "microphone=(self)",
  );
});

async function dragHistory(page: Page, startY: number, distance: number) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x: 180, y: startY }],
  });
  for (let step = 1; step <= 20; step++)
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x: 180, y: startY + (distance * step) / 20 }],
    });
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchEnd",
    touchPoints: [],
  });
  await cdp.detach();
}
test("first real touch drag retains its entire distance while history loads", async ({
  page,
}) => {
  await mockRelay(page, false, { delay: 250 });
  await enroll(page);
  await expect(
    page.locator(".terminal-instance:not([hidden]) .xterm-rows"),
  ).toContainText("christian@thinkcentre");
  await dragHistory(page, 180, 320);
  const history = page.locator(".terminal-history");
  await expect(history.locator(".history-page")).toHaveCount(1);
  const distance = await history.evaluate(
    (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
  );
  expect(distance).toBeGreaterThan(280);
  expect(distance).toBeLessThan(360);
  await page.screenshot({ path: "/tmp/clawtab-history-touch.png" });
  const before = await history.evaluate((el) => el.scrollTop);
  await dragHistory(page, 180, 220);
  await expect
    .poll(() => history.evaluate((el) => el.scrollTop))
    .toBeLessThan(before - 180);
});
test("wheel movement during capture loading is not discarded", async ({
  page,
}) => {
  await mockRelay(page, false, { delay: 500 });
  await enroll(page);
  await expect(
    page.locator(".terminal-instance:not([hidden]) .xterm-rows"),
  ).toContainText("christian@thinkcentre");
  await page.mouse.move(180, 300);
  await page.evaluate(() => {
    let distance = 0;
    document.addEventListener(
      "wheel",
      (event) => {
        distance -= event.deltaY;
        document.documentElement.dataset.wheelDistance = String(distance);
      },
      { capture: true },
    );
  });
  for (let i = 0; i < 8; i++) await page.mouse.wheel(0, -40);
  const history = page.locator(".terminal-history");
  await expect(history.locator(".history-page")).toHaveCount(1);
  // Playwright's mobile viewport scales wheel deltas; compare CSS pixels actually delivered.
  const delivered = Number(
    await page.locator("html").getAttribute("data-wheel-distance"),
  );
  expect(delivered).toBeGreaterThan(80);
  await expect
    .poll(async () =>
      Math.abs(
        (await history.evaluate(
          (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
        )) - delivered,
      ),
    )
    .toBeLessThan(2);
});

test("screen-only captures do not trap a swipe in an empty history view", async ({
  page,
}) => {
  const relay = await mockRelay(page, false, { total: 24 });
  await enroll(page);
  await expect(
    page.locator(".terminal-instance:not([hidden]) .xterm-rows"),
  ).toContainText("christian@thinkcentre");
  await dragHistory(page, 180, 320);
  await expect(page.locator(".terminal-history")).toBeHidden();
  await expect(page.locator("#notice")).toHaveText(
    "No older terminal history is available.",
  );
  expect(
    relay.commands.filter(
      (c) => c.message.type === "get_detected_process_logs",
    ),
  ).toHaveLength(1);
});

test("dictation uses wrapped text before the cursor without older output or following text", async ({
  page,
}) => {
  const contexts: string[] = [];
  await mockSpeech(page, false, contexts);
  const relay = await mockRelay(page);
  await enroll(page);
  const rows = page.locator(".terminal-instance:not([hidden]) .xterm-rows");
  await expect(rows).toContainText("christian@thinkcentre");
  const prefix = "Update AssetId and the café endpoint ".repeat(4);
  relay.output(
    "Unrelated previous output\r\n" + prefix + "ZZZ" + "\x1b[3D",
  );
  await expect(rows).toContainText("ZZZ");
  const mic = page.locator("#dictate");
  await mic.hover();
  await page.mouse.down();
  await expect(mic).toHaveAttribute("aria-pressed", "true");
  await page.mouse.up();
  await expect.poll(() => contexts.length).toBe(1);
  expect(contexts[0]).toBe(prefix);
});
