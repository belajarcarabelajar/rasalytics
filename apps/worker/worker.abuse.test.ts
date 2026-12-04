import { afterEach, expect, spyOn, test } from "bun:test";
import worker from "./worker.js";

const BASE = "https://api-rasalytics.belajarcarabelajar.com";
const VID = "dQw4w9WgXcQ";
const SITEVERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const ENV = { YOUTUBE_API_KEY: "dummy", TURNSTILE_SECRET_KEY: "test-secret" };

const restorers: Array<() => void> = [];
afterEach(() => {
  while (restorers.length) restorers.pop()!();
});

type Route = (url: URL) => Response | Promise<Response>;

// Answers siteverify with a pass and records only video API calls
function mockUpstream(route: Route) {
  const calls: URL[] = [];
  const spy = spyOn(globalThis, "fetch").mockImplementation((async (input: any) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.href === SITEVERIFY) {
      return Response.json({ success: true, hostname: "rasalytics.belajarcarabelajar.com" });
    }
    calls.push(url);
    return route(url);
  }) as any);
  restorers.push(() => spy.mockRestore());
  return calls;
}

function oneComment(): Route {
  return (url) => {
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
  };
}

function recordingLimiter() {
  const keys: string[] = [];
  return {
    keys,
    limiter: {
      limit: async ({ key }: { key: string }) => {
        keys.push(key);
        return { success: true };
      },
    },
  };
}

function analyzeBody(extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ videoId: VID, turnstileToken: "test-token", ...extra });
}

function postWith(contentType: string | null, body = analyzeBody()): Request {
  const headers: Record<string, string> = { Origin: "http://localhost:3000", "CF-Connecting-IP": "203.0.113.9" };
  if (contentType !== null) headers["Content-Type"] = contentType;
  // A byte body keeps the runtime from filling in a text/plain content type
  return new Request(`${BASE}/api/analyze-video`, {
    method: "POST",
    headers,
    body: new TextEncoder().encode(body),
  });
}

test("content-type text/plain gets 415 and makes no upstream call and no rate-limiter call", async () => {
  const calls = mockUpstream(oneComment());
  const { keys, limiter } = recordingLimiter();
  const response = await worker.fetch(postWith("text/plain"), { ...ENV, ANALYZE_RATE_LIMITER: limiter }, {});
  expect(response.status).toBe(415);
  expect(await response.json()).toEqual({ error: "Content-Type must be application/json" });
  expect(response.headers.get("Access-Control-Allow-Origin")).toBe("http://localhost:3000");
  expect(calls).toHaveLength(0);
  expect(keys).toHaveLength(0);
});

test("no Content-Type header gets 415", async () => {
  const calls = mockUpstream(oneComment());
  const { keys, limiter } = recordingLimiter();
  const request = postWith(null);
  expect(request.headers.get("Content-Type")).toBeNull();
  const response = await worker.fetch(request, { ...ENV, ANALYZE_RATE_LIMITER: limiter }, {});
  expect(response.status).toBe(415);
  expect(calls).toHaveLength(0);
  expect(keys).toHaveLength(0);
});

test("a JSON-looking media type such as application/json-patch+json gets 415", async () => {
  mockUpstream(oneComment());
  const response = await worker.fetch(postWith("application/json-patch+json"), ENV, {});
  expect(response.status).toBe(415);
});

test("application/json; charset=utf-8 is accepted", async () => {
  mockUpstream(oneComment());
  const response = await worker.fetch(postWith("application/json; charset=utf-8"), ENV, {});
  expect(response.status).toBe(200);
});

test("APPLICATION/JSON is accepted", async () => {
  mockUpstream(oneComment());
  const response = await worker.fetch(postWith("APPLICATION/JSON"), ENV, {});
  expect(response.status).toBe(200);
});

test("a video whose threads all have hidden replies makes at most 40 upstream calls", async () => {
  let threadPage = 0;
  const calls = mockUpstream((url) => {
    if (url.pathname === "/youtube/v3/videos") return Response.json({ items: [] });
    if (url.pathname === "/youtube/v3/comments") {
      return Response.json({ nextPageToken: "MORE", items: [] });
    }
    threadPage++;
    return Response.json({
      nextPageToken: `P${threadPage + 1}`,
      items: Array.from({ length: 100 }, (_, i) => ({
        id: `t${threadPage}_${i}`,
        snippet: {
          totalReplyCount: 50,
          topLevelComment: { id: `c${threadPage}_${i}`, snippet: { authorDisplayName: "u", textOriginal: "bagus sekali" } },
        },
        replies: { comments: [] },
      })),
    });
  });
  const response = await worker.fetch(postWith("application/json", analyzeBody({ maxPages: 5 })), ENV, {});
  expect(response.status).toBe(200);
  expect(calls.length).toBeLessThanOrEqual(40);
  expect(calls.length).toBeGreaterThan(30);
  expect(((await response.json()) as any).hasMore).toBe(true);
});
