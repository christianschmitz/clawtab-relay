export function setupDictation(options: {
  button: HTMLButtonElement;
  target: () => string | undefined;
  context: () => string;
  insert: (text: string) => void;
  notice: (message: string) => void;
}) {
  const { button, notice } = options;
  interface Session {
    target: string;
    context: string;
    held: boolean;
    controller: AbortController;
    stream?: MediaStream;
    recorder?: MediaRecorder;
    chunks: Blob[];
    bytes: number;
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
  function stopTracks(run: Session) {
    run.stream?.getTracks().forEach((track) => track.stop());
  }
  function cancel() {
    const previous = session;
    session = undefined;
    clearTimeout(previous?.timer);
    if (previous) {
      previous.controller.abort();
      if (previous.recorder) {
        previous.recorder.ondataavailable = null;
        previous.recorder.onstop = null;
        previous.recorder.onerror = null;
        if (previous.recorder.state !== "inactive") previous.recorder.stop();
      }
      stopTracks(previous);
      previous.chunks = [];
    }
    render();
  }
  async function finish(run: Session) {
    stopTracks(run);
    if (session !== run) return;
    if (run.held) {
      cancel();
      notice("Recording was interrupted. Try again.");
      return;
    }
    const audio = new Blob(run.chunks, {
      type: run.recorder?.mimeType || run.chunks[0]?.type,
    });
    run.chunks = [];
    if (!audio.size) {
      cancel();
      notice("No audio recorded. Hold the microphone and try again.");
      return;
    }
    try {
      const response = await fetch("/app/transcribe", {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: {
          "Content-Type": audio.type,
          "X-Dictation-Context": encodeURIComponent(run.context),
        },
        body: audio,
        signal: run.controller.signal,
      });
      const result = (await response.json()) as {
        text?: unknown;
        error?: string;
      };
      if (session !== run) return;
      if (!response.ok)
        throw new Error(result.error ?? "Could not transcribe speech.");
      if (typeof result.text !== "string")
        throw new Error("Invalid transcription response.");
      const text = result.text
        .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g, " ")
        .trim();
      cancel();
      if (options.target() !== run.target) return;
      if (text) options.insert(text);
      else notice("No speech detected. Hold the microphone and try again.");
    } catch (error) {
      if (session !== run) return;
      cancel();
      notice(
        error instanceof Error
          ? error.message
          : "Could not transcribe speech. Try again.",
      );
    }
  }
  async function start() {
    if (session) return;
    const target = options.target();
    if (!target) {
      notice("Connect and take control of this terminal before dictating.");
      return;
    }
    if (
      !navigator.mediaDevices?.getUserMedia ||
      typeof MediaRecorder === "undefined"
    ) {
      notice("Microphone recording is unavailable in this browser.");
      return;
    }
    const mimeType = [
      "audio/mp4",
      "audio/webm;codecs=opus",
      "audio/webm",
      "audio/ogg;codecs=opus",
    ].find((type) => MediaRecorder.isTypeSupported(type));
    if (!mimeType) {
      notice("This browser cannot record a supported audio format.");
      return;
    }
    const run: Session = {
      target,
      context: new TextDecoder().decode(
        new TextEncoder().encode(options.context().slice(-512)),
      ),
      held: true,
      controller: new AbortController(),
      chunks: [],
      bytes: 0,
    };
    session = run;
    render();
    run.timer = setTimeout(() => {
      cancel();
      notice("Recording timed out. Try a shorter message.");
    }, 90000);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true },
        video: false,
      });
      run.stream = stream;
      if (session !== run || !run.held) {
        stopTracks(run);
        return;
      }
      const recorder = (run.recorder = new MediaRecorder(stream, {
        mimeType,
        audioBitsPerSecond: 128000,
      }));
      recorder.ondataavailable = ({ data }) => {
        if (session !== run || !data.size) return;
        run.bytes += data.size;
        if (run.bytes > 4 * 1024 * 1024) {
          cancel();
          notice("Recording is too large. Try a shorter message.");
          return;
        }
        run.chunks.push(data);
      };
      recorder.onerror = () => {
        if (session === run) {
          cancel();
          notice("Microphone recording failed. Try again.");
        }
      };
      recorder.onstop = () => void finish(run);
      recorder.start(1000);
    } catch (error) {
      if (session !== run) return;
      cancel();
      notice(
        error instanceof DOMException && error.name === "NotAllowedError"
          ? "Allow microphone access for this app, then hold the button again."
          : "Could not start the microphone. Check permissions and try again.",
      );
    }
  }
  function release() {
    if (!session?.held) return;
    const run = session;
    run.held = false;
    if (!run.recorder) {
      cancel();
      notice("Hold the button again after allowing microphone access.");
      return;
    }
    clearTimeout(run.timer);
    run.timer = setTimeout(() => {
      cancel();
      notice("Transcription timed out. Try again.");
    }, 60000);
    render();
    run.recorder.stop();
  }
  button.addEventListener("pointerdown", (event) => {
    if (!event.isPrimary || event.button !== 0) return;
    event.preventDefault();
    button.setPointerCapture(event.pointerId);
    void start();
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
    if (!event.repeat) void start();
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
