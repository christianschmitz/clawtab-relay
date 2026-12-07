import { TerminalHistory } from "./history";
import { setupDictation } from "./dictation";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import "./style.css";
import { readDevice, saveDevice } from "./storage";
interface Machine {
  id: string;
  name: string;
  online: boolean;
}
interface Pane {
  pane_id: string;
  tmux_session: string;
  window_name: string;
  display_name?: string;
  execution_id?: string;
  cwd?: string;
}
type Message = Record<string, unknown>;
interface View {
  terminal: Terminal;
  fit: FitAddon;
  element: HTMLDivElement;
  execution?: string;
}
const get = <T extends HTMLElement = HTMLElement>(id: string) =>
  document.getElementById(id) as T;
const setup = get("setup"),
  workspace = get("workspace"),
  secretInput = get<HTMLInputElement>("secret");
const views = new Map<string, View>();
let dictation: ReturnType<typeof setupDictation> | undefined;
let credential: string | undefined,
  machine: Machine | undefined,
  panes: Pane[] = [],
  socket: WebSocket | undefined,
  connectionId = "",
  subscribed = "",
  controls = false,
  ctrl = false,
  epoch = 0,
  retry = 0,
  reconnectTimer: ReturnType<typeof setTimeout> | undefined;
let selected = localStorage.getItem("tabs-selected") ?? "tab1";
let authorized = false,
  blocked = false;
function label(pane: Pane) {
  const value =
    pane.display_name ??
    pane.window_name.replace(/^(?:ct-)?clawtab-shell-/, "");
  return /^tab[1-5]$/.test(value)
    ? value
    : pane.window_name.replace(/^(?:ct-)?clawtab-shell-/, "");
}
function current() {
  return panes.find((p) => label(p) === selected);
}
function activeView() {
  const pane = current();
  return pane ? views.get(pane.pane_id) : undefined;
}
function setStatus(
  status: string,
  state: "live" | "idle" | "offline" = "idle",
) {
  get("status").textContent = status;
  get("status-dot").className = `status-dot ${state}`;
  get("status-dot").title = status;
}
function empty(title: string, description: string, retryButton = false) {
  get("empty-title").textContent = title;
  get("empty-description").textContent = description;
  get("empty-retry").hidden = !retryButton;
  get("empty-state").hidden = false;
}
function notice(message: string) {
  get("notice").textContent = message;
  get("notice").hidden = false;
  setTimeout(() => {
    get("notice").hidden = true;
  }, 4500);
}
function setControl(value: boolean) {
  if (!value) dictation?.cancel();
  controls = value;
  get("control-banner").hidden = value || !subscribed;
  for (const view of views.values())
    view.terminal.options.disableStdin = !value;
}
function send(
  message: Message,
  request: string = crypto.randomUUID(),
): boolean {
  if (socket?.readyState !== WebSocket.OPEN || !machine?.online) return false;
  socket.send(
    JSON.stringify({
      version: 2,
      machine_id: machine.id,
      request_id: request,
      message,
    }),
  );
  return true;
}
function paneCommand(type: string, extra: Message = {}) {
  const pane = current();
  return pane
    ? send({
        type,
        pane_id: pane.pane_id,
        execution_id: pane.execution_id,
        ...extra,
      })
    : false;
}
function encode(data: Uint8Array) {
  let binary = "";
  for (const byte of data) binary += String.fromCharCode(byte);
  return btoa(binary);
}
function input(data: string) {
  if (!controls || !subscribed) {
    notice("Take control of this terminal before typing.");
    return;
  }
  leaveHistory();
  if (ctrl && data.length === 1) {
    const code = data.toUpperCase().charCodeAt(0);
    if (code >= 64 && code <= 95) data = String.fromCharCode(code & 31);
    ctrl = false;
    get("ctrl").setAttribute("aria-pressed", "false");
  }
  if (
    !paneCommand("pty_input", { data: encode(new TextEncoder().encode(data)) })
  )
    notice("Disconnected. Input was not sent.");
}
function dimensions() {
  const view = activeView();
  if (!view) return;
  try {
    view.fit.fit();
  } catch {
    return;
  }
  if (controls && subscribed)
    paneCommand("pty_resize", {
      cols: view.terminal.cols,
      rows: view.terminal.rows,
    });
}
const terminalHistory = new TerminalHistory({
  parent: get("terminal"),
  request: (id, lines) => {
    const pane = current();
    return (
      !!pane &&
      send(
        {
          type: "get_detected_process_logs",
          pane_id: pane.pane_id,
          execution_id: pane.execution_id,
          tmux_session: pane.tmux_session,
          lines,
        },
        id,
      )
    );
  },
  change: () => updateScrollButton(),
  empty: () => notice("No older terminal history is available."),
});
function leaveHistory() {
  terminalHistory.close();
  activeView()?.terminal.scrollToBottom();
}
function updateScrollButton() {
  get("back-to-prompt").hidden = !terminalHistory.active;
}
get("back-to-prompt").addEventListener("click", () => {
  leaveHistory();
  activeView()?.terminal.focus();
});
function makeView(pane: Pane) {
  let view = views.get(pane.pane_id);
  if (view && view.execution !== pane.execution_id) {
    view.terminal.dispose();
    view.element.remove();
    views.delete(pane.pane_id);
    view = undefined;
  }
  if (view) return view;
  const element = document.createElement("div");
  element.className = "terminal-instance";
  element.hidden = true;
  get("terminal").append(element);
  const terminal = new Terminal({
    fontFamily: '"SFMono-Regular", Consolas, "Liberation Mono", monospace',
    fontSize: 12,
    lineHeight: 1.1,
    cursorBlink: true,
    scrollback: 10000,
    allowProposedApi: false,
    allowTransparency: false,
    disableStdin: true,
    theme: {
      background: "#101519",
      foreground: "#e1e8e5",
      cursor: "#a4efbd",
      selectionBackground: "#335748",
      black: "#182027",
      red: "#ff8585",
      green: "#a4efbd",
      yellow: "#eac787",
      blue: "#8fbded",
      magenta: "#d7a5e6",
      cyan: "#8fd7d7",
      white: "#e1e8e5",
    },
  });
  const fit = new FitAddon();
  terminal.loadAddon(fit);
  terminal.open(element);
  terminal.onData((data) => input(data));
  element.addEventListener(
    "wheel",
    (event) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      const pixels =
        event.deltaY *
        (event.deltaMode === 1
          ? 13.2
          : event.deltaMode === 2
            ? element.clientHeight
            : 1);
      if (terminalHistory.active) terminalHistory.scrollBy(pixels);
      else if (pixels < 0) terminalHistory.open(-pixels);
    },
    { passive: false, capture: true },
  );
  let touchY: number | undefined;
  let touchOpened = false;
  element.addEventListener(
    "touchstart",
    (event) => {
      touchOpened = false;
      touchY =
        event.touches.length === 1 ? event.touches[0]!.clientY : undefined;
    },
    { passive: true, capture: true },
  );
  element.addEventListener(
    "touchmove",
    (event) => {
      if (touchY === undefined || event.touches.length !== 1) return;
      const offset = event.touches[0]!.clientY - touchY;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (terminalHistory.active) {
        terminalHistory.scrollBy(-offset);
        touchY = event.touches[0]!.clientY;
      } else if (offset > 12 && !touchOpened) {
        touchOpened = true;
        terminalHistory.open(offset);
        touchY = event.touches[0]!.clientY;
      }
    },
    { passive: false, capture: true },
  );
  terminal.onBinary((data) => {
    if (controls)
      paneCommand("pty_input", {
        data: encode(Uint8Array.from(data, (c) => c.charCodeAt(0))),
      });
  });
  view = { terminal, fit, element, execution: pane.execution_id };
  views.set(pane.pane_id, view);
  return view;
}
function renderTabs() {
  const nav = get("tabs");
  nav.replaceChildren();
  for (let i = 1; i <= 5; i++) {
    const name = `tab${i}`,
      pane = panes.find((p) => label(p) === name),
      button = document.createElement("button");
    button.textContent = name;
    button.role = "tab";
    button.id = `tab-${i}`;
    button.setAttribute("aria-selected", String(selected === name));
    button.setAttribute("aria-controls", "terminal");
    button.tabIndex = selected === name ? 0 : -1;
    button.className = selected === name ? "selected" : "";
    button.addEventListener("click", () => select(name));
    button.addEventListener("keydown", (event) => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key))
        return;
      event.preventDefault();
      const next =
        event.key === "Home"
          ? 1
          : event.key === "End"
            ? 5
            : ((i + (event.key === "ArrowRight" ? 1 : -1) + 4) % 5) + 1;
      select(`tab${next}`);
      get(`tab-${next}`).focus();
    });
    if (!pane) button.classList.add("waiting");
    nav.append(button);
  }
}
function select(name: string) {
  dictation?.cancel();
  leaveHistory();
  get("back-to-prompt").hidden = true;
  const old = current();
  if (old && subscribed) {
    send({ type: "unsubscribe_pty", pane_id: old.pane_id });
    subscribed = "";
  }
  selected = name;
  localStorage.setItem("tabs-selected", name);
  setControl(false);
  renderTabs();
  get("terminal").setAttribute("aria-label", name);
  for (const view of views.values()) view.element.hidden = true;
  const pane = current();
  if (!pane) {
    empty(
      machine?.online
        ? "Waiting for this terminal"
        : "Your computer is offline",
      machine?.online
        ? "Closed terminals return automatically."
        : "Leave your computer on and connected to the internet.",
      true,
    );
    return;
  }
  const view = makeView(pane);
  view.element.hidden = false;
  get("empty-state").hidden = true;
  const activeEpoch = epoch;
  subscribed =
    socket?.readyState === WebSocket.OPEN
      ? `${pane.pane_id}:${pane.execution_id ?? ""}`
      : "";
  requestAnimationFrame(() => {
    if (epoch !== activeEpoch || current()?.pane_id !== pane.pane_id) return;
    dimensions();
    if (subscribed && socket?.readyState === WebSocket.OPEN) {
      send({
        type: "subscribe_pty",
        pane_id: pane.pane_id,
        execution_id: pane.execution_id,
        tmux_session: pane.tmux_session,
        cols: view.terminal.cols,
        rows: view.terminal.rows,
      });
    }
  });
}
async function api<T>(path: string, body: unknown): Promise<T> {
  const response = await fetch(path, {
    signal: AbortSignal.timeout(12000),
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    cache: "no-store",
  });
  const value = (await response.json()) as T & { error?: string };
  if (!response.ok)
    throw Object.assign(new Error(value.error ?? "Could not connect."), {
      status: response.status,
    });
  return value;
}
function handle(envelope: Message) {
  if (envelope.type === "machines") {
    connectionId = String(envelope.connection_id);
    const list = envelope.machines as Machine[];
    const next = list.find((m) => m.name === "thinkcentre") ?? list[0];
    const changed =
      machine?.id !== next?.id || machine?.online !== next?.online;
    machine = next;

    if (!machine?.online) {
      setStatus("Computer offline", "offline");
      setControl(false);
      subscribed = "";
      empty(
        "Your computer is offline",
        "Leave your computer on and connected to the internet.",
        true,
      );
    } else {
      setStatus("Connected", "live");
      if (changed) send({ type: "detect_processes" });
    }
    return;
  }
  if (
    envelope.type === "terminal_control" &&
    envelope.machine_id === machine?.id &&
    envelope.pane_id === current()?.pane_id
  ) {
    setControl(envelope.controller === connectionId);
    return;
  }
  if (envelope.type === "machine_error") {
    terminalHistory.fail(envelope.request_id);
    const message = String(envelope.message ?? "Could not open terminal.");
    notice(message);
    if (/execution|refresh/i.test(message)) {
      subscribed = "";
      send({ type: "detect_processes" });
    } else if (/control/i.test(message)) setControl(false);
    return;
  }
  if (envelope.type !== "machine_event" || envelope.machine_id !== machine?.id)
    return;
  const message = envelope.message as Message;
  if (message.type === "detected_process_logs") {
    if (typeof message.logs === "string")
      terminalHistory.receive(envelope.request_id, message.logs);
    return;
  }
  if (message.type === "detected_processes") {
    const incoming = (message.processes as Pane[]).filter(
      (p) => p.tmux_session === "clawtab" && /^tab[1-5]$/.test(label(p)),
    );
    const old = current();
    const identity = old ? `${old.pane_id}:${old.execution_id ?? ""}` : "";
    panes = incoming;
    const livePanes = new Set(incoming.map((pane) => pane.pane_id));
    for (const [id, view] of views)
      if (!livePanes.has(id)) {
        view.terminal.dispose();
        view.element.remove();
        views.delete(id);
      }
    renderTabs();
    const pane = current(),
      next = pane ? `${pane.pane_id}:${pane.execution_id ?? ""}` : "";
    if (!subscribed || identity !== next) select(selected);
    return;
  }
  if (message.type === "pty_output") {
    const view = views.get(String(message.pane_id));
    if (!view) return;
    try {
      view.terminal.write(
        Uint8Array.from(atob(String(message.data)), (c) => c.charCodeAt(0)),
      );
    } catch {
      notice("A terminal update could not be read.");
    }
    return;
  }
  if (message.type === "pty_exit" && message.pane_id === current()?.pane_id) {
    subscribed = "";
    setControl(false);
    empty("This terminal closed", "A fresh terminal will return shortly.");
    send({ type: "detect_processes" });
  }
  if (message.type === "subscribe_pty_ack" && message.success === false) {
    subscribed = "";
    empty("Could not open terminal", "Tap Try again to reconnect.", true);
  }
}
function stop() {
  dictation?.cancel();
  leaveHistory();
  epoch++;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = undefined;
  const old = socket;
  socket = undefined;
  old?.close();
  subscribed = "";
  setControl(false);
}
function schedule() {
  if (!authorized || document.hidden || !navigator.onLine) return;
  const delay = Math.min(30000, 1000 * 2 ** Math.min(retry++, 5));
  reconnectTimer = setTimeout(() => void connect(), delay);
}
async function connect() {
  stop();
  if (!authorized || document.hidden) return;
  if (!navigator.onLine) {
    setStatus("Offline", "offline");
    empty(
      "You’re offline",
      "Your terminals are safe. We’ll reconnect when you’re back online.",
      true,
    );
    return;
  }
  const run = epoch;
  setStatus("Connecting");
  empty("Connecting to your desk", "Restoring your private connection.");
  try {
    await api("/app/session", credential ? { device_secret: credential } : {});
    if (run !== epoch || !authorized) return;
    const url = new URL("/app/ws", location.href);
    url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(url);
    socket = ws;
    const handshakeTimeout = setTimeout(() => {
      if (ws.readyState !== WebSocket.OPEN) ws.close();
    }, 12000);
    ws.onopen = () => {
      clearTimeout(handshakeTimeout);
      if (run !== epoch) return;
      retry = 0;
    };
    ws.onmessage = (event) => {
      if (run !== epoch) return;
      try {
        handle(JSON.parse(String(event.data)) as Message);
      } catch {
        notice("Could not read a connection update.");
      }
    };
    ws.onclose = () => {
      clearTimeout(handshakeTimeout);
      if (run !== epoch) return;
      socket = undefined;
      subscribed = "";
      setControl(false);
      setStatus("Reconnecting");
      empty(
        "Reconnecting",
        "Your terminal is still running. Input won’t be sent until connected.",
        true,
      );
      schedule();
    };
    ws.onerror = () => ws.close();
  } catch (error) {
    if (run !== epoch) return;
    const e = error as Error & { status?: number };
    if (e.status === 401) {
      await saveDevice(undefined).catch(() => {});
      credential = undefined;
      authorized = false;
      workspace.hidden = true;
      setup.hidden = false;
      get("setup-error").textContent = "This device needs to be linked again.";
      get("setup-error").hidden = false;
      return;
    }
    setStatus("Connection interrupted", "offline");
    empty(
      "Could not reach your desk",
      "Check your internet connection, then try again.",
      true,
    );
    schedule();
  }
}
function showWorkspace() {
  setup.hidden = true;
  workspace.hidden = false;
  renderTabs();
  authorized = true;
  void connect();
}
async function enroll(value: string) {
  const button = get<HTMLButtonElement>("connect");
  button.disabled = true;
  button.textContent = "Connecting…";
  get("setup-error").hidden = true;
  try {
    let link = value.trim();
    try {
      const url = new URL(link);
      link = new URLSearchParams(url.hash.slice(1)).get("link") ?? link;
    } catch {
      /* raw secret */
    }
    const body = blocked
      ? { link_secret: link }
      : value.trim().includes("#link=")
        ? { link_secret: link }
        : { secret: link };
    const response = await api<{ device_secret: string }>("/app/enroll", body);
    credential = response.device_secret;
    await saveDevice(credential).catch(() => {
      /* The persistent HttpOnly cookie is a fallback for browsers that restrict IndexedDB. */
    });
    secretInput.value = "";
    showWorkspace();
  } catch (e) {
    get("setup-error").textContent =
      e instanceof Error ? e.message : "Could not connect this device.";
    get("setup-error").hidden = false;
  } finally {
    button.disabled = false;
    button.textContent = "Connect device";
  }
}
get<HTMLFormElement>("setup-form").addEventListener("submit", (event) => {
  event.preventDefault();
  void enroll(secretInput.value);
});
get("reveal").addEventListener("click", () => {
  secretInput.type = secretInput.type === "password" ? "text" : "password";
  get("reveal").textContent = secretInput.type === "password" ? "Show" : "Hide";
  get("reveal").setAttribute(
    "aria-label",
    secretInput.type === "password" ? "Show secret" : "Hide secret",
  );
});
dictation = setupDictation({
  button: get<HTMLButtonElement>("dictate"),
  target: () =>
    controls &&
    subscribed &&
    machine?.online &&
    socket?.readyState === WebSocket.OPEN
      ? `${epoch}:${machine.id}:${subscribed}`
      : undefined,
  context: () => {
    const buffer = activeView()?.terminal.buffer.active;
    if (!buffer) return "";
    let row = buffer.baseY + buffer.cursorY;
    let line = buffer.getLine(row);
    let text = line?.translateToString(false, 0, buffer.cursorX) ?? "";
    // Only the logical cursor line, including soft wraps; never older output.
    while (line?.isWrapped && row > buffer.baseY && text.length < 512) {
      line = buffer.getLine(--row);
      text = (line?.translateToString(false) ?? "") + text;
    }
    return text.slice(-512);
  },
  insert: (text) => {
    ctrl = false;
    get("ctrl").setAttribute("aria-pressed", "false");
    leaveHistory();
    activeView()?.terminal.scrollToBottom();
    activeView()?.terminal.paste(text);
  },
  notice,
});
get("keyboard").addEventListener("click", () => {
  leaveHistory();
  activeView()?.terminal.focus();
});
get("ctrl").addEventListener("click", () => {
  ctrl = !ctrl;
  get("ctrl").setAttribute("aria-pressed", String(ctrl));
  activeView()?.terminal.focus();
});
const keys: Record<string, string> = {
  escape: "\x1b",
  tab: "\t",
  up: "\x1b[A",
  down: "\x1b[B",
  left: "\x1b[D",
  right: "\x1b[C",
  enter: "\r",
};
for (const button of document.querySelectorAll<HTMLButtonElement>(
  "[data-key]",
)) {
  button.addEventListener("pointerdown", (event) => event.preventDefault());
  button.addEventListener("click", () => {
    input(keys[button.dataset.key!]!);
    activeView()?.terminal.focus();
  });
}
get("take-control").addEventListener("click", () => {
  const view = activeView();
  paneCommand("take_control", {
    cols: view?.terminal.cols ?? 80,
    rows: view?.terminal.rows ?? 24,
  });
});
for (const id of ["reconnect", "empty-retry"])
  get(id).addEventListener("click", () => {
    get("app-menu").hidden = true;
    void connect();
  });
get("menu-toggle").addEventListener("click", () => {
  get("app-menu").hidden = !get("app-menu").hidden;
  get("menu-toggle").setAttribute(
    "aria-expanded",
    String(!get("app-menu").hidden),
  );
});
get("forget").addEventListener("click", () => {
  if (
    !confirm(
      "Forget this device? You’ll need a new QR link or your setup secret to reconnect.",
    )
  )
    return;
  void (async () => {
    try {
      await api("/app/forget", {});
    } catch {
      notice("Could not revoke the device. Reconnect before forgetting it.");
      return;
    }
    stop();
    authorized = false;
    credential = undefined;
    await saveDevice(undefined).catch(() => {});
    for (const view of views.values()) {
      view.terminal.dispose();
      view.element.remove();
    }
    views.clear();
    panes = [];
    workspace.hidden = true;
    setup.hidden = false;
    get("app-menu").hidden = true;
  })();
});
let installPrompt: (Event & { prompt?: () => Promise<void> }) | undefined;
window.addEventListener("beforeinstallprompt", (event) => {
  event.preventDefault();
  installPrompt = event;
  get("install-now").hidden = false;
});
for (const button of document.querySelectorAll("[data-install]"))
  button.addEventListener("click", () => {
    get("app-menu").hidden = true;
    get<HTMLDialogElement>("install-dialog").showModal();
  });
get("close-install").addEventListener("click", () =>
  get<HTMLDialogElement>("install-dialog").close(),
);
get("install-now").addEventListener("click", () => {
  void installPrompt?.prompt?.();
});
window.addEventListener("appinstalled", () =>
  get<HTMLDialogElement>("install-dialog").close(),
);
new ResizeObserver(() => requestAnimationFrame(dimensions)).observe(
  get("terminal"),
);
window.visualViewport?.addEventListener("resize", () => {
  document.documentElement.style.setProperty(
    "--app-height",
    `${window.visualViewport!.height}px`,
  );
  requestAnimationFrame(dimensions);
});
window.addEventListener("online", () => {
  if (authorized) void connect();
});
window.addEventListener("offline", () => {
  stop();
  setStatus("Offline", "offline");
  empty(
    "You’re offline",
    "Your terminals are safe. We’ll reconnect when you’re back online.",
    true,
  );
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden) stop();
  else if (authorized) void connect();
});
window.addEventListener("pagehide", stop);
window.addEventListener("pageshow", (event) => {
  if (event.persisted && authorized) void connect();
});
setInterval(() => {
  if (!document.hidden && controls && subscribed) paneCommand("renew_control");
}, 10000);
if ("serviceWorker" in navigator)
  window.addEventListener("load", () => {
    void navigator.serviceWorker.register("/sw.js").catch(() => {
      /* Installation still works without offline cache. */
    });
  });
async function start() {
  const fragment = new URLSearchParams(location.hash.slice(1)),
    link = fragment.get("link");
  if (location.hash)
    history.replaceState(null, "", location.pathname + location.search);
  if (link) {
    blocked = true;
    setup.hidden = false;
    secretInput.value = link;
    get("secret-help").textContent =
      "This invitation links only this device. Tap Connect device to continue.";
    return;
  }
  try {
    credential = await readDevice();
  } catch {
    /* A persistent cookie may still reconnect this device. */
  }
  try {
    await api("/app/session", credential ? { device_secret: credential } : {});
    showWorkspace();
  } catch (error) {
    const e = error as Error & { status?: number };
    if (credential && e.status !== 401) {
      showWorkspace();
      return;
    }
    setup.hidden = false;
  }
}
void start();

let stopScanner: (() => void) | undefined;
const scannerDialog = get<HTMLDialogElement>("scan-dialog");
function closeScanner() {
  stopScanner?.();
  stopScanner = undefined;
  scannerDialog.close();
}
get("close-scan").addEventListener("click", closeScanner);
scannerDialog.addEventListener("cancel", closeScanner);
document.addEventListener("visibilitychange", () => {
  if (document.hidden && scannerDialog.open) closeScanner();
});
get("scan-qr").addEventListener("click", () => {
  void (async () => {
    scannerDialog.showModal();
    get("scan-error").hidden = true;
    try {
      const [{ BrowserQRCodeReader }, { default: jsQR }] = await Promise.all([
        import("@zxing/browser"),
        import("jsqr"),
      ]);
      if (!scannerDialog.open) return;
      const video = get<HTMLVideoElement>("scan-video");
      let accepted = false;
      let fallback: ReturnType<typeof setInterval> | undefined;
      const accept = (value: string, stop: () => void) => {
        if (accepted || !scannerDialog.open) return;
        try {
          const url = new URL(value),
            token = new URLSearchParams(url.hash.slice(1)).get("link");
          if (
            url.origin !== location.origin ||
            !token ||
            !/^[A-Za-z0-9_-]{43}$/.test(token)
          )
            throw new Error(
              "This is not a valid Tabs invitation. Generate a fresh QR code on the linking page.",
            );
          accepted = true;
          if (fallback) clearInterval(fallback);
          stop();
          closeScanner();
          blocked = true;
          secretInput.value = token;
          get("secret-help").textContent =
            "Invitation scanned. Connecting this device…";
          void enroll(token);
        } catch (error) {
          get("scan-error").textContent =
            error instanceof Error
              ? error.message
              : "Could not read invitation.";
          get("scan-error").hidden = false;
        }
      };
      const reader = new BrowserQRCodeReader();
      const controls = await reader.decodeFromConstraints(
        {
          video: {
            facingMode: { ideal: "environment" },
            width: { ideal: 1920 },
            height: { ideal: 1080 },
          },
          audio: false,
        },
        video,
        (result, _error, control) => {
          if (result) accept(result.getText(), () => control.stop());
        },
      );
      if (!scannerDialog.open || accepted) {
        controls.stop();
        return;
      }
      const track = (
        video.srcObject as MediaStream | null
      )?.getVideoTracks()[0];
      if (track) {
        const capabilities =
          track.getCapabilities() as MediaTrackCapabilities & {
            focusMode?: string[];
          };
        if (capabilities.focusMode?.includes("continuous"))
          void track
            .applyConstraints({
              advanced: [
                { focusMode: "continuous" } as MediaTrackConstraintSet,
              ],
            })
            .catch(() => {});
      }
      const canvas = document.createElement("canvas"),
        ctx = canvas.getContext("2d", { willReadFrequently: true });
      let frame = 0;
      fallback = setInterval(() => {
        if (
          !scannerDialog.open ||
          accepted ||
          !ctx ||
          video.readyState < 2 ||
          !video.videoWidth ||
          !video.videoHeight
        )
          return;
        // Alternate the full sensor frame with a sharper central crop. This
        // avoids relying on a single decoder or losing small screen-displayed codes.
        const crop = frame++ % 2 === 0,
          side = Math.min(video.videoWidth, video.videoHeight);
        const width = crop ? side : video.videoWidth,
          height = crop ? side : video.videoHeight;
        const scale = Math.min(1, 1280 / Math.max(width, height));
        canvas.width = Math.round(width * scale);
        canvas.height = Math.round(height * scale);
        ctx.drawImage(
          video,
          crop ? (video.videoWidth - side) / 2 : 0,
          crop ? (video.videoHeight - side) / 2 : 0,
          width,
          height,
          0,
          0,
          canvas.width,
          canvas.height,
        );
        const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const code = jsQR(pixels.data, pixels.width, pixels.height, {
          inversionAttempts: "attemptBoth",
        });
        if (code) accept(code.data, () => controls.stop());
      }, 250);
      stopScanner = () => {
        if (fallback) clearInterval(fallback);
        controls.stop();
      };
    } catch (error) {
      get("scan-error").textContent =
        error instanceof DOMException && error.name === "NotAllowedError"
          ? "Camera access is blocked. Allow the camera in Safari settings, or paste the invitation link below."
          : "Could not start the camera. Use HTTPS and allow camera access, or paste the invitation link.";
      get("scan-error").hidden = false;
    }
  })();
});
