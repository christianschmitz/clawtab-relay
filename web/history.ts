import { AnsiUp } from "ansi_up";

const PAGE = 256;
const LIMIT = 10300;
const plain = (line: string) => line.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");

// Match stable rows near the top, excluding the mutable live screen at the end.
// Never guess if reflow, truncation, or repeated output makes the anchor ambiguous.
export function olderRows(
  capture: string[],
  anchor: string[],
): string[] | undefined {
  let match = -1;
  const lines = capture.map(plain);
  for (let start = 0; start <= lines.length - anchor.length; start++) {
    if (!anchor.every((line, index) => line === lines[start + index])) continue;
    if (match !== -1) return undefined;
    match = start;
  }
  return match === -1 ? undefined : capture.slice(0, match);
}

export class TerminalHistory {
  readonly element = document.createElement("div");
  private content = document.createElement("div");
  private status = document.createElement("button");
  private anchor: string[] = [];
  private requested = 0;
  private pending?: { id: string; timer: ReturnType<typeof setTimeout> };
  private exhausted = false;
  private initialOffset = 80;

  constructor(
    private options: {
      parent: HTMLElement;
      request: (id: string, lines: number) => boolean;
      change: () => void;
      empty?: () => void;
    },
  ) {
    this.element.className = "terminal-history";
    this.element.hidden = true;
    this.element.tabIndex = 0;
    this.element.setAttribute("role", "region");
    this.element.setAttribute("aria-label", "Terminal history");
    this.status.className = "history-status";
    this.status.hidden = true;
    this.status.addEventListener("click", () => this.load());
    this.element.addEventListener(
      "wheel",
      (event) => {
        if (!this.active || this.content.childElementCount) return;
        event.preventDefault();
        const pixels =
          event.deltaY *
          (event.deltaMode === 1
            ? 13.2
            : event.deltaMode === 2
              ? this.element.clientHeight
              : 1);
        this.scrollBy(pixels);
      },
      { passive: false },
    );
    this.element.append(this.content);
    options.parent.append(this.element, this.status);
    this.element.addEventListener(
      "scroll",
      () => {
        if (this.element.scrollTop < 240) this.load();
      },
      { passive: true },
    );
  }
  get active() {
    return !this.element.hidden;
  }
  open(offset = 80) {
    if (this.active) {
      this.scrollBy(-offset);
      return;
    }
    this.initialOffset = Math.max(0, offset);
    this.element.hidden = false;
    this.element.focus({ preventScroll: true });
    this.options.change();
    this.load();
  }
  scrollBy(pixels: number) {
    if (!this.active) return;
    if (this.content.childElementCount === 0)
      this.initialOffset = Math.max(0, this.initialOffset - pixels);
    else this.element.scrollTop += pixels;
  }
  close() {
    clearTimeout(this.pending?.timer);
    this.pending = undefined;
    this.element.hidden = true;
    this.status.hidden = true;
    this.element.removeAttribute("aria-busy");
    this.content.replaceChildren();
    this.anchor = [];
    this.requested = 0;
    this.exhausted = false;
    this.options.change();
  }
  private load() {
    if (!this.active || this.pending || this.exhausted) return;
    const id = crypto.randomUUID();
    const previous = this.requested;
    this.requested = Math.min(LIMIT, previous + PAGE);
    const timer = setTimeout(() => this.fail(id), 12000);
    this.pending = { id, timer };
    this.element.setAttribute("aria-busy", "true");
    this.status.textContent = "Loading…";
    this.status.disabled = true;
    this.status.hidden = false;
    if (!this.options.request(id, this.requested)) this.fail(id);
  }
  fail(id: unknown) {
    if (!this.pending || id !== this.pending.id) return;
    clearTimeout(this.pending?.timer);
    this.pending = undefined;
    this.element.removeAttribute("aria-busy");
    this.requested = Math.max(0, this.requested - PAGE);
    this.status.textContent = "Retry history";
    this.status.disabled = false;
    this.status.hidden = false;
  }
  receive(id: unknown, logs: string) {
    if (!this.active || !this.pending || id !== this.pending.id) return;
    clearTimeout(this.pending?.timer);
    this.pending = undefined;
    this.element.removeAttribute("aria-busy");
    this.status.hidden = true;
    const capture = logs.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
    const first = this.anchor.length === 0;
    const added = first ? capture : olderRows(capture, this.anchor);
    if (!added) {
      this.exhausted = true;
      this.status.textContent = "History changed. Return to prompt to refresh.";
      this.status.disabled = true;
      this.status.hidden = false;
      return;
    }
    this.exhausted =
      capture.length < this.requested || this.requested === LIMIT;
    if (!first && added.length === 0) this.exhausted = true;
    if (added.length) {
      const height = this.element.scrollHeight;
      const top = this.element.scrollTop;
      const page = document.createElement("pre");
      page.className = "history-page";
      const ansi = new AnsiUp();
      ansi.escape_html = true;
      ansi.url_allowlist = {};
      page.innerHTML = ansi.ansi_to_html(added.join("\n") + "\n");
      this.content.prepend(page);
      this.anchor = capture
        .slice(0, Math.min(128, Math.max(1, capture.length - 64)))
        .map(plain);
      // Native anchoring is disabled: compensate once, after prepending only the new page.
      this.element.scrollTop = first
        ? Math.max(
            0,
            this.element.scrollHeight -
              this.element.clientHeight -
              this.initialOffset,
          )
        : top + this.element.scrollHeight - height;
    }
    if (
      first &&
      this.exhausted &&
      this.element.scrollHeight <= this.element.clientHeight
    ) {
      this.close();
      this.options.empty?.();
      return;
    }
    if (
      this.element.scrollHeight <= this.element.clientHeight &&
      !this.exhausted
    )
      this.load();
  }
}
