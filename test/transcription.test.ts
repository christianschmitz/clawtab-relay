import { afterEach, expect, it, vi } from "vitest";
import { transcribe } from "../src/transcription";

afterEach(() => vi.restoreAllMocks());
const recording = (type = "audio/mp4", body: BodyInit = "recorded-audio") =>
  new Request("https://relay.test/app/transcribe", {
    method: "POST",
    headers: { "Content-Type": type },
    body,
  });
it("transcribes an iPhone recording with a server-only key and fixed OpenAI model", async () => {
  const upstream = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(Response.json({ text: "Hello from my phone" }));
  const response = await transcribe(recording(), "test-server-key");
  expect(await response.json()).toEqual({ text: "Hello from my phone" });
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  const [url, init] = upstream.mock.calls[0]!;
  expect(url).toBe("https://api.openai.com/v1/audio/transcriptions");
  expect(new Headers(init?.headers).get("Authorization")).toBe(
    "Bearer test-server-key",
  );
  const form = init!.body as FormData;
  expect(form.get("model")).toBe("gpt-transcribe");
  const file = form.get("file") as File;
  expect(file.name).toBe("dictation.mp4");
  expect(file.type).toBe("audio/mp4");
  expect(await file.text()).toBe("recorded-audio");
});
it("rejects unconfigured, unsupported, empty, and oversized recordings without calling OpenAI", async () => {
  const upstream = vi.spyOn(globalThis, "fetch");
  expect((await transcribe(recording(), undefined)).status).toBe(503);
  expect((await transcribe(recording("text/plain"), "test-key")).status).toBe(
    415,
  );
  expect(
    (await transcribe(recording("audio/webm", ""), "test-key")).status,
  ).toBe(400);
  expect(
    (
      await transcribe(
        recording("audio/webm", new Uint8Array(4 * 1024 * 1024 + 1)),
        "test-key",
      )
    ).status,
  ).toBe(413);
  expect(upstream).not.toHaveBeenCalled();
});
it("does not leak upstream errors or credentials", async () => {
  vi.spyOn(globalThis, "fetch").mockResolvedValue(
    new Response("private-upstream-detail", { status: 401 }),
  );
  const response = await transcribe(recording(), "test-server-key");
  expect(response.status).toBe(502);
  const text = await response.text();
  expect(text).not.toContain("private-upstream-detail");
  expect(text).not.toContain("test-server-key");
  expect(text).toContain("key needs access");
});
it("accepts WebM and reports invalid or failed transcription without inserting text", async () => {
  const upstream = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(Response.json({ text: 123 }));
  expect(
    (await transcribe(recording("audio/webm;codecs=opus"), "test-key")).status,
  ).toBe(502);
  expect(
    ((upstream.mock.calls[0]![1]!.body as FormData).get("file") as File).name,
  ).toBe("dictation.webm");
  upstream.mockRejectedValue(new Error("private network detail"));
  const response = await transcribe(recording(), "test-key");
  expect(response.status).toBe(504);
  expect(await response.text()).not.toContain("private network detail");
});

it("uses bounded preceding text as context with coding terminology", async () => {
  const upstream = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(Response.json({ text: "endpoint" }));
  const request = recording();
  request.headers.set(
    "X-Dictation-Context",
    encodeURIComponent("Update AssetId for café "),
  );
  expect((await transcribe(request, "test-key")).status).toBe(200);
  const prompt = (upstream.mock.calls[0]![1]!.body as FormData).get(
    "prompt",
  ) as string;
  expect(prompt).toContain("endpoint");
  expect(prompt).toContain("Update AssetId for café ");
  expect(prompt).toContain("do not repeat the preceding text");
});
it("rejects malformed and oversized context before calling OpenAI", async () => {
  const upstream = vi.spyOn(globalThis, "fetch");
  for (const context of ["%invalid", "x".repeat(513), "%20".repeat(2049)]) {
    const request = recording();
    request.headers.set("X-Dictation-Context", context);
    expect((await transcribe(request, "test-key")).status).toBe(400);
  }
  expect(upstream).not.toHaveBeenCalled();
});
