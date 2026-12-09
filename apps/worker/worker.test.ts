import { expect, test, spyOn } from "bun:test";
import worker from "./worker.js";

const SITEVERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const ENV = { YOUTUBE_API_KEY: "dummy", TURNSTILE_SECRET_KEY: "test-secret" };
const TOKEN = "test-token";

// Answers siteverify with a pass and hands every other URL to the fake video API
function withSiteverify(videoApi: (url: any) => Promise<Response>): any {
  return async (url: any) =>
    String(url) === SITEVERIFY
      ? Response.json({ success: true, hostname: "rasalytics.belajarcarabelajar.com" })
      : videoApi(url);
}

test("POST /api/analyze-video with invalid body returns 400 error", async () => {
  const request = new Request("https://api-rasalytics.belajarcarabelajar.com/api/analyze-video", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ videoId: "" }), // invalid, empty
  });

  const env = ENV;
  const ctx = {};

  const response = await worker.fetch(request, env, ctx);
  expect(response.status).toBe(400);

  const data = (await response.json()) as any;
  expect(data.error).toContain("Missing videoId");
});

test("POST /api/analyze-video logs validation errors without log injection", async () => {
  const consoleErrorSpy = spyOn(console, "error").mockImplementation(() => {});

  const request = new Request("https://api-rasalytics.belajarcarabelajar.com/api/analyze-video", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ videoId: "dQw4w9WgXcQ", turnstileToken: TOKEN, maxPages: "100\n\r injection" }),
  });

  const env = ENV;
  const ctx = {};

  const response = await worker.fetch(request, env, ctx);
  expect(response.status).toBe(400);

  expect(consoleErrorSpy).toHaveBeenCalled();
  const lastCall = consoleErrorSpy.mock.calls[consoleErrorSpy.mock.calls.length - 1][0];
  expect(lastCall).not.toContain("\n");
  expect(lastCall).not.toContain("\r");

  consoleErrorSpy.mockRestore();
});

test("POST /api/analyze-video handles video details fetch error gracefully", async () => {
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(withSiteverify(async (url: any) => {
    const urlStr = String(url);
    if (urlStr.includes("youtube/v3/videos")) {
      throw new Error("Simulated network error fetching video details");
    }
    if (urlStr.includes("youtube/v3/commentThreads")) {
      return new Response(
        JSON.stringify({
          items: [
            {
              id: "thread_id_1",
              snippet: {
                topLevelComment: {
                  id: "comment_id_1",
                  snippet: {
                    authorDisplayName: "Mock User",
                    textOriginal: "This is a mock comment.",
                    likeCount: 10,
                    publishedAt: "2026-07-06T00:00:00Z",
                  },
                },
                totalReplyCount: 0,
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({}), { status: 200 });
  }));

  const request = new Request("https://api-rasalytics.belajarcarabelajar.com/api/analyze-video", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ videoId: "dQw4w9WgXcQ", turnstileToken: TOKEN, maxPages: 1 }),
  });

  const env = ENV;
  const ctx = {};

  try {
    const response = await worker.fetch(request, env, ctx);
    expect(response.status).toBe(200);
    const data = (await response.json()) as any;
    expect(data.videoDetails.title).toBe("Unknown");
    expect(data.videoDetails.channel).toBe("Unknown");
    expect(data.videoDetails.views).toBe(0);
    expect(data.videoDetails.likes).toBe(0);
    expect(data.videoDetails.commentCount).toBe(0);
    expect(data.total).toBe(1);
  } finally {
    fetchSpy.mockRestore();
  }
});

test("POST /api/analyze-video with maxPages exactly the boundary (5) passes validation", async () => {
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(withSiteverify(async (url: any) => {
    const urlStr = String(url);
    if (urlStr.includes("youtube/v3/videos")) {
      return new Response(
        JSON.stringify({
          items: [
            {
              snippet: { title: "Mock Video", channelTitle: "Mock Channel" },
              statistics: { viewCount: "100", likeCount: "50", commentCount: "5" },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (urlStr.includes("youtube/v3/commentThreads")) {
      return new Response(
        JSON.stringify({
          items: [
            {
              snippet: {
                topLevelComment: {
                  id: "comment_id_1",
                  snippet: {
                    authorDisplayName: "Mock User",
                    textOriginal: "This is a mock comment.",
                    likeCount: 10,
                    publishedAt: "2026-07-06T00:00:00Z",
                  },
                },
                totalReplyCount: 0,
              },
              id: "thread_id_1",
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({}), { status: 200 });
  }));

  const request = new Request("https://api-rasalytics.belajarcarabelajar.com/api/analyze-video", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ videoId: "dQw4w9WgXcQ", turnstileToken: TOKEN, maxPages: 5 }),
  });

  const env = ENV;
  const ctx = {};

  try {
    const response = await worker.fetch(request, env, ctx);
    expect(response.status).toBe(200);
    const data = (await response.json()) as any;
    expect(data.videoDetails.title).toBe("Mock Video");
    expect(data.total).toBe(1);
  } finally {
    fetchSpy.mockRestore();
  }
});

test("POST /api/analyze-video with maxPages one below the boundary (4) passes validation", async () => {
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(withSiteverify(async (url: any) => {
    const urlStr = String(url);
    if (urlStr.includes("youtube/v3/videos")) {
      return new Response(
        JSON.stringify({
          items: [
            {
              snippet: { title: "Mock Video 2", channelTitle: "Mock Channel 2" },
              statistics: { viewCount: "100", likeCount: "50", commentCount: "5" },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (urlStr.includes("youtube/v3/commentThreads")) {
      return new Response(
        JSON.stringify({
          items: [
            {
              snippet: {
                topLevelComment: {
                  id: "comment_id_2",
                  snippet: {
                    authorDisplayName: "Mock User 2",
                    textOriginal: "This is another mock comment.",
                    likeCount: 5,
                    publishedAt: "2026-07-06T00:00:00Z",
                  },
                },
                totalReplyCount: 0,
              },
              id: "thread_id_2",
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({}), { status: 200 });
  }));

  const request = new Request("https://api-rasalytics.belajarcarabelajar.com/api/analyze-video", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ videoId: "dQw4w9WgXcQ", turnstileToken: TOKEN, maxPages: 4 }),
  });

  const env = ENV;
  const ctx = {};

  try {
    const response = await worker.fetch(request, env, ctx);
    expect(response.status).toBe(200);
    const data = (await response.json()) as any;
    expect(data.videoDetails.title).toBe("Mock Video 2");
    expect(data.total).toBe(1);
  } finally {
    fetchSpy.mockRestore();
  }
});

test("POST /api/analyze-video with maxPages one above the boundary (6) fails validation with structured error", async () => {
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async () => Response.json({})) as any);
  const request = new Request("https://api-rasalytics.belajarcarabelajar.com/api/analyze-video", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ videoId: "dQw4w9WgXcQ", turnstileToken: TOKEN, maxPages: 6 }),
  });

  const env = ENV;
  const ctx = {};

  try {
    const response = await worker.fetch(request, env, ctx);
    expect(response.status).toBe(400);

    const data = (await response.json()) as any;
    expect(data.error).toContain("maxPages must be 5 or fewer");
    expect(data.details).toBeArray();
    expect(data.details).toHaveLength(1);
    expect(data.details[0].path).toBe("maxPages");
    expect(data.details[0].message).toBe("maxPages must be 5 or fewer");
    expect(fetchSpy).not.toHaveBeenCalled();
  } finally {
    fetchSpy.mockRestore();
  }
});

test("POST /api/analyze-video handles fetch replies exception gracefully", async () => {
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(withSiteverify(async (url: any) => {
    const urlStr = String(url);
    if (urlStr.includes("youtube/v3/videos")) {
      return new Response(
        JSON.stringify({
          items: [
            {
              snippet: { title: "Mock Video", channelTitle: "Mock Channel" },
              statistics: { viewCount: "100", likeCount: "50", commentCount: "5" },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (urlStr.includes("youtube/v3/commentThreads")) {
      return new Response(
        JSON.stringify({
          items: [
            {
              id: "parent_comment_1",
              snippet: {
                topLevelComment: {
                  id: "comment_id_1",
                  snippet: {
                    authorDisplayName: "Mock User",
                    textOriginal: "This is a mock comment.",
                    likeCount: 10,
                    publishedAt: "2026-07-06T00:00:00Z",
                  },
                },
                totalReplyCount: 1, // Triggers fetch to /youtube/v3/comments
              },
              replies: {
                comments: [], // No inline replies, forcing the fetch
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (urlStr.includes("youtube/v3/comments")) {
      throw new Error("Simulated network error fetching replies");
    }
    return new Response(JSON.stringify({}), { status: 200 });
  }));

  const request = new Request("https://api-rasalytics.belajarcarabelajar.com/api/analyze-video", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ videoId: "dQw4w9WgXcQ", turnstileToken: TOKEN, maxPages: 1 }),
  });

  const env = ENV;
  const ctx = {};

  try {
    const response = await worker.fetch(request, env, ctx);
    expect(response.status).toBe(200);
    const data = (await response.json()) as any;
    expect(data.videoDetails.title).toBe("Mock Video");
    // Ensure the main comment is still processed despite the error fetching replies
    expect(data.total).toBe(1);
    expect(data.allComments).toHaveLength(1);
    expect(data.allComments[0].id).toBe("comment_id_1");
  } finally {
    fetchSpy.mockRestore();
  }
});

const RANKING_COMMENTS = [
  { id: "c_low", text: "bagus sekali videonya", likes: 2, publishedAt: "2026-07-08T10:00:00Z" },
  { id: "c_high", text: "keren banget penjelasannya", likes: 9, publishedAt: "2026-07-06T10:00:00Z" },
  { id: "c_mid", text: "mantap terima kasih ilmunya", likes: 5, publishedAt: "2026-07-07T10:00:00Z" },
];

async function analyzeMockComments(comments: typeof RANKING_COMMENTS) {
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(withSiteverify(async (url: any) => {
    const urlStr = String(url);
    if (urlStr.includes("youtube/v3/videos")) {
      return Response.json({
        items: [
          {
            snippet: { title: "Mock Video", channelTitle: "Mock Channel" },
            statistics: { viewCount: "100", likeCount: "50", commentCount: String(comments.length) },
          },
        ],
      });
    }
    if (urlStr.includes("youtube/v3/commentThreads")) {
      return Response.json({
        items: comments.map((c) => ({
          id: `thread_${c.id}`,
          snippet: {
            topLevelComment: {
              id: c.id,
              snippet: {
                authorDisplayName: "user_01",
                textOriginal: c.text,
                likeCount: c.likes,
                publishedAt: c.publishedAt,
              },
            },
            totalReplyCount: 0,
          },
        })),
      });
    }
    return Response.json({});
  }));

  const request = new Request("https://api-rasalytics.belajarcarabelajar.com/api/analyze-video", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ videoId: "dQw4w9WgXcQ", turnstileToken: TOKEN, maxPages: 1 }),
  });

  try {
    const response = await worker.fetch(request, ENV, {});
    expect(response.status).toBe(200);
    return (await response.json()) as any;
  } finally {
    fetchSpy.mockRestore();
  }
}

test("POST /api/analyze-video ranks top positive comments by likes, highest first", async () => {
  const data = await analyzeMockComments(RANKING_COMMENTS);
  expect(data.topPositive.map((c: any) => c.id)).toEqual(["c_high", "c_mid", "c_low"]);
});

test("POST /api/analyze-video returns the sentiment time series in date order", async () => {
  const data = await analyzeMockComments(RANKING_COMMENTS);
  expect(data.timeSeries).toEqual([
    { date: "2026-07-06", pos: 1, neg: 0 },
    { date: "2026-07-07", pos: 1, neg: 0 },
    { date: "2026-07-08", pos: 1, neg: 0 },
  ]);
});
