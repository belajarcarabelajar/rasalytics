import worker from "../../apps/worker/worker.ts";

// Cloudflare's documented Turnstile test secret and token, so no real widget is needed
const DUMMY_SECRET = "1x0000000000000000000000000000000AA";
const DUMMY_TOKEN = "XXXX.DUMMY.TOKEN.XXXX";
const SITEVERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init?: any) => {
  if (String(input) === SITEVERIFY) {
    return Response.json({ success: true, hostname: "example.com" });
  }
  return realFetch(input, init);
}) as typeof fetch;

const req = new Request("http://127.0.0.1:8787/api/analyze-video", {
  method: "POST",
  headers: {
    Origin: "http://localhost:3000",
    "Content-Type": "application/json",
  },
  body: JSON.stringify({ videoId: "dQw4w9WgXcQ", maxPages: 1, turnstileToken: DUMMY_TOKEN }),
});

const res = await worker.fetch(req, { YOUTUBE_API_KEY: "dummy", TURNSTILE_SECRET_KEY: DUMMY_SECRET }, {});
console.log(res.status);
const text = await res.text();
console.log(text);
