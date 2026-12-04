import { afterEach, describe, expect, spyOn, test } from "bun:test";
import worker from "./worker.js";

const BASE = "https://api-rasalytics.belajarcarabelajar.com";
const VID = "dQw4w9WgXcQ";
const SITEVERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const SECRET = "test-secret";
const ENV = { YOUTUBE_API_KEY: "dummy", TURNSTILE_SECRET_KEY: SECRET };
const SITE_HOST = "rasalytics.belajarcarabelajar.com";

const restorers: Array<() => void> = [];
afterEach(() => {
  while (restorers.length) restorers.pop()!();
});

type Siteverify = (form: FormData) => Response | Promise<Response>;

// Fake network: siteverify goes to its own handler, every other URL is the video API
function mockNetwork(siteverify: Siteverify) {
  const videoCalls: URL[] = [];
  const verifyForms: FormData[] = [];
  const spy = spyOn(globalThis, "fetch").mockImplementation((async (input: any, init?: any) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.href === SITEVERIFY) {
      expect(request.method).toBe("POST");
      const form = await request.formData();
      verifyForms.push(form);
      return siteverify(form);
    }
    videoCalls.push(url);
    if (url.pathname === "/youtube/v3/videos") return Response.json({ items: [] });
    return Response.json({
      items: [
        {
          id: "t1",
          snippet: {
            totalReplyCount: 0,
            topLevelComment: { id: "c1", snippet: { authorDisplayName: "u", textOriginal: "bagus sekali" } },
          },
        },
      ],
    });
  }) as any);
  restorers.push(() => spy.mockRestore());
  return { videoCalls, verifyForms };
}

function pass(hostname = SITE_HOST): Siteverify {
  return () => Response.json({ success: true, hostname });
}

function analyzeRequest(body: Record<string, unknown>, ip = "198.51.100.40"): Request {
  return new Request(`${BASE}/api/analyze-video`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "http://localhost:3000", "CF-Connecting-IP": ip },
    body: JSON.stringify(body),
  });
}

describe("Turnstile is required", () => {
  test("a request without turnstileToken gets 403 with no video API call", async () => {
    const { videoCalls } = mockNetwork(pass());
    const response = await worker.fetch(analyzeRequest({ videoId: VID }), ENV, {});
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "Turnstile verification failed" });
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("http://localhost:3000");
    expect(videoCalls).toHaveLength(0);
  });

  test("a token siteverify rejects gets 403 with no video API call", async () => {
    const { videoCalls, verifyForms } = mockNetwork(() =>
      Response.json({ success: false, "error-codes": ["invalid-input-response"] }),
    );
    const response = await worker.fetch(analyzeRequest({ videoId: VID, turnstileToken: "bad-token" }), ENV, {});
    expect(response.status).toBe(403);
    expect(verifyForms).toHaveLength(1);
    expect(videoCalls).toHaveLength(0);
  });

  test("an unreachable siteverify gets 403 with no video API call", async () => {
    const { videoCalls } = mockNetwork(() => {
      throw new TypeError("network down");
    });
    const response = await worker.fetch(analyzeRequest({ videoId: VID, turnstileToken: "tok" }), ENV, {});
    expect(response.status).toBe(403);
    expect(videoCalls).toHaveLength(0);
  });

  test("a non-200 siteverify answer gets 403 even when its body claims success", async () => {
    const { videoCalls } = mockNetwork(() => Response.json({ success: true, hostname: SITE_HOST }, { status: 500 }));
    const response = await worker.fetch(analyzeRequest({ videoId: VID, turnstileToken: "tok" }), ENV, {});
    expect(response.status).toBe(403);
    expect(videoCalls).toHaveLength(0);
  });

  test("a missing TURNSTILE_SECRET_KEY gets 500 and makes no call at all", async () => {
    const { videoCalls, verifyForms } = mockNetwork(pass());
    const response = await worker.fetch(
      analyzeRequest({ videoId: VID, turnstileToken: "tok" }),
      { YOUTUBE_API_KEY: "dummy" },
      {},
    );
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "TURNSTILE_SECRET_KEY not configured on server" });
    expect(verifyForms).toHaveLength(0);
    expect(videoCalls).toHaveLength(0);
  });

  test("a token siteverify accepts reaches the video API", async () => {
    const { videoCalls } = mockNetwork(pass());
    const response = await worker.fetch(analyzeRequest({ videoId: VID, turnstileToken: "tok" }), ENV, {});
    expect(response.status).toBe(200);
    expect(videoCalls.length).toBeGreaterThan(0);
  });

  test("a request without turnstileToken gets 403 even when the analysis is already cached", async () => {
    const CACHED_BODY = JSON.stringify({ cached: "analysis-from-cache" });
    const matched: string[] = [];
    // Answers every key with a hit, so a cache read placed before the Turnstile check would leak this body
    const fakeCache = {
      async match(key: Request | string): Promise<Response | undefined> {
        matched.push(typeof key === "string" ? key : key.url);
        return new Response(CACHED_BODY, { headers: { "Content-Type": "application/json" } });
      },
      async put(): Promise<void> {},
    };
    const g = globalThis as any;
    const hadCaches = "caches" in g;
    const originalCaches = g.caches;
    g.caches = { default: fakeCache };
    restorers.push(() => {
      if (hadCaches) g.caches = originalCaches;
      else delete g.caches;
    });
    const { videoCalls } = mockNetwork(pass());

    const response = await worker.fetch(analyzeRequest({ videoId: VID }), ENV, {});
    expect(response.status).toBe(403);
    const text = await response.text();
    expect(text).not.toContain("analysis-from-cache");
    expect(JSON.parse(text)).toEqual({ error: "Turnstile verification failed" });
    expect(matched).toHaveLength(0);
    expect(videoCalls).toHaveLength(0);
  });
});

const DUMMY_SECRET = "1x0000000000000000000000000000000AA";

describe("Turnstile passes through", () => {
  test("siteverify receives the secret, the token and the client IP, then the video API is called", async () => {
    const { videoCalls, verifyForms } = mockNetwork(pass());
    const response = await worker.fetch(
      analyzeRequest({ videoId: VID, turnstileToken: "visitor-token" }, "203.0.113.77"),
      ENV,
      {},
    );
    expect(response.status).toBe(200);
    expect(verifyForms).toHaveLength(1);
    const form = verifyForms[0]!;
    expect(form.get("secret")).toBe(SECRET);
    expect(form.get("response")).toBe("visitor-token");
    expect(form.get("remoteip")).toBe("203.0.113.77");
    expect(videoCalls.length).toBeGreaterThan(0);
  });

  test("a request without CF-Connecting-IP sends no remoteip", async () => {
    const { verifyForms } = mockNetwork(pass());
    const request = new Request(`${BASE}/api/analyze-video`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ videoId: VID, turnstileToken: "tok" }),
    });
    const response = await worker.fetch(request, ENV, {});
    expect(response.status).toBe(200);
    expect(verifyForms[0]!.has("remoteip")).toBe(false);
  });

  for (const hostname of [SITE_HOST, "rasalytics-web.pages.dev", "abc123.rasalytics-web.pages.dev"]) {
    test(`a token issued on ${hostname} passes`, async () => {
      mockNetwork(pass(hostname));
      const response = await worker.fetch(analyzeRequest({ videoId: VID, turnstileToken: "tok" }), ENV, {});
      expect(response.status).toBe(200);
    });
  }

  for (const hostname of [
    "evil.example.net",
    "a.b.rasalytics-web.pages.dev",
    "evilrasalytics-web.pages.dev",
    "rasalytics.belajarcarabelajar.com.evil.net",
    "",
  ]) {
    test(`a token issued on "${hostname}" gets 403 with no video API call`, async () => {
      const { videoCalls } = mockNetwork(pass(hostname));
      const response = await worker.fetch(analyzeRequest({ videoId: VID, turnstileToken: "tok" }), ENV, {});
      expect(response.status).toBe(403);
      expect(videoCalls).toHaveLength(0);
    });
  }

  test("a siteverify answer without a hostname gets 403", async () => {
    mockNetwork(() => Response.json({ success: true }));
    const response = await worker.fetch(analyzeRequest({ videoId: VID, turnstileToken: "tok" }), ENV, {});
    expect(response.status).toBe(403);
  });

  test("with the documented dummy secret the example.com hostname passes", async () => {
    mockNetwork(pass("example.com"));
    const response = await worker.fetch(
      analyzeRequest({ videoId: VID, turnstileToken: "XXXX.DUMMY.TOKEN.XXXX" }),
      { YOUTUBE_API_KEY: "dummy", TURNSTILE_SECRET_KEY: DUMMY_SECRET },
      {},
    );
    expect(response.status).toBe(200);
  });

  test("with any other secret the example.com hostname gets 403", async () => {
    const { videoCalls } = mockNetwork(pass("example.com"));
    const response = await worker.fetch(analyzeRequest({ videoId: VID, turnstileToken: "tok" }), ENV, {});
    expect(response.status).toBe(403);
    expect(videoCalls).toHaveLength(0);
  });

  test("no ENVIRONMENT value is read or can switch the hostname check off", async () => {
    mockNetwork(pass("example.com"));
    const read: string[] = [];
    const env = new Proxy(
      { ...ENV, ENVIRONMENT: "development" },
      {
        get(target, key, receiver) {
          read.push(String(key));
          return Reflect.get(target, key, receiver);
        },
      },
    );
    const response = await worker.fetch(analyzeRequest({ videoId: VID, turnstileToken: "tok" }), env as any, {});
    expect(response.status).toBe(403);
    expect(read).toContain("TURNSTILE_SECRET_KEY");
    expect(read).not.toContain("ENVIRONMENT");
  });
});
