interface SpeechResult {
  readonly isFinal: boolean;
  readonly 0: { transcript: string };
}
interface Recognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onstart: (() => void) | null;
  onresult: ((event: { results: ArrayLike<SpeechResult> }) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}
type SpeechWindow = Window & {
  SpeechRecognition?: new () => Recognition;
  webkitSpeechRecognition?: new () => Recognition;
};

export function setupDictation(options: {
  button: HTMLButtonElement;
  target: () => string | undefined;
  insert: (text: string) => void;
  notice: (message: string) => void;
}) {
  const { button, notice } = options;
  interface Session {
    recognition: Recognition;
    target: string;
    held: boolean;
    started: boolean;
    ended: boolean;
    transcript: string;
    timer?: ReturnType<typeof setTimeout>;
  }
  let session: Session | undefined;

  function render() {
    button.setAttribute("aria-pressed", String(!!session?.held));
    button.setAttribute("aria-busy", String(!!session && !session.held));
    button.setAttribute(
      "aria-label",
      session?.held
        ? "Listening. Release to insert text"
        : session
          ? "Transcribing speech"
          : "Hold to dictate",
    );
  }
  function cancel() {
    const previous = session;
    session = undefined;
    clearTimeout(previous?.timer);
    if (previous) {
      previous.recognition.onstart = null;
      previous.recognition.onresult = null;
      previous.recognition.onerror = null;
      previous.recognition.onend = null;
      previous.recognition.abort();
    }
    render();
  }
  function finish() {
    if (!session || session.held || !session.ended) return;
    const { transcript, target } = session;
    cancel();
    if (options.target() !== target) return;
    // Never turn dictated line breaks or control characters into terminal keys.
    const text = transcript
      .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g, " ")
      .trim();
    if (text) options.insert(text);
    else notice("No speech detected. Hold the microphone and try again.");
  }
  function start() {
    if (session) return;
    const target = options.target();
    if (!target) {
      notice("Connect and take control of this terminal before dictating.");
      return;
    }
    const Speech =
      (window as SpeechWindow).SpeechRecognition ??
      (window as SpeechWindow).webkitSpeechRecognition;
    if (!Speech) {
      notice(
        "Speech recognition is unavailable here. Use your phone keyboard’s microphone.",
      );
      return;
    }
    const recognition = new Speech();
    recognition.lang = navigator.language || "en-US";
    recognition.continuous = true;
    recognition.interimResults = false;
    const run: Session = {
      recognition,
      target,
      held: true,
      started: false,
      ended: false,
      transcript: "",
    };
    session = run;
    recognition.onstart = () => {
      if (session !== run) return;
      run.started = true;
      if (!run.held) recognition.stop();
    };
    recognition.onresult = (event) => {
      if (session !== run) return;
      run.transcript = Array.from(event.results)
        .filter((result) => result.isFinal)
        .map((result) => result[0].transcript)
        .join(" ");
    };
    recognition.onerror = ({ error }) => {
      if (session !== run) return;
      cancel();
      notice(
        error === "not-allowed" || error === "service-not-allowed"
          ? "Allow speech recognition for this app and enable Siri on iPhone, then try again."
          : error === "no-speech"
            ? "No speech detected. Try again."
            : "Could not transcribe speech. Try again or use your keyboard’s microphone.",
      );
    };
    recognition.onend = () => {
      if (session !== run) return;
      run.ended = true;
      finish();
    };
    run.timer = setTimeout(() => {
      cancel();
      notice("Dictation timed out. Try a shorter message.");
    }, 90000);
    render();
    try {
      recognition.start();
    } catch {
      cancel();
      notice(
        "Could not start the microphone. Check speech recognition permissions.",
      );
    }
  }
  function release() {
    if (!session?.held) return;
    const run = session;
    run.held = false;
    clearTimeout(run.timer);
    run.timer = setTimeout(() => {
      cancel();
      notice("Transcription timed out. Try again.");
    }, 12000);
    render();
    if (run.ended) finish();
    else if (run.started) run.recognition.stop();
  }
  button.addEventListener("pointerdown", (event) => {
    if (!event.isPrimary || event.button !== 0) return;
    event.preventDefault();
    button.setPointerCapture(event.pointerId);
    start();
  });
  button.addEventListener("pointerup", (event) => {
    if (!event.isPrimary) return;
    event.preventDefault();
    release();
  });
  button.addEventListener("pointercancel", cancel);
  button.addEventListener("lostpointercapture", () => {
    if (session?.held) cancel();
  });
  button.addEventListener("contextmenu", (event) => event.preventDefault());
  button.addEventListener("keydown", (event) => {
    if (event.key !== " " && event.key !== "Enter") return;
    event.preventDefault();
    if (!event.repeat) start();
  });
  button.addEventListener("keyup", (event) => {
    if (event.key !== " " && event.key !== "Enter") return;
    event.preventDefault();
    release();
  });
  window.addEventListener("blur", cancel);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) cancel();
  });
  render();
  return { cancel };
}
