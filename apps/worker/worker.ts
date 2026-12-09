import { preprocess, analyzeEdgeSafe } from "../../packages/sentiment-core/src/shared-sentiment.js";
import { getShingles, jaccard } from "../../packages/sentiment-core/src/forensics.js";

import { z } from "zod";

interface Env {
  YOUTUBE_API_KEY?: string;
  TURNSTILE_SECRET_KEY?: string;
  ANALYZE_RATE_LIMITER?: { limit(options: { key: string }): Promise<{ success: boolean }> };
}

// Must match [ratelimits.simple].period in wrangler.toml; limit() does not report it
const RATE_LIMIT_PERIOD_SECONDS = 60;
const ANALYZE_CACHE_TTL_SECONDS = 3600;

// The Cache API only accepts GET keys, so the POST body is mapped onto a synthetic URL
function analyzeCacheKey(videoId: string, maxPages: number): Request {
  const key = `https://rasalytics-api.cache/analyze-video/${videoId}?maxPages=${maxPages}`;
  return new Request(key, { method: "GET" });
}

// Absent under `bun test` and in Workers previews; caching is then skipped
function analyzeCache(): Cache | undefined {
  return (globalThis as { caches?: { default?: Cache } }).caches?.default;
}

const TURNSTILE_SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
// Cloudflare's documented test secret; its validation answer always reports example.com as the hostname
const TURNSTILE_DUMMY_SECRET = "1x0000000000000000000000000000000AA";
const TURNSTILE_HOSTS = new Set(["rasalytics.belajarcarabelajar.com", "rasalytics-web.pages.dev"]);
const TURNSTILE_PREVIEW_HOST = /^[a-z0-9-]+\.rasalytics-web\.pages\.dev$/;

function turnstileHostAllowed(hostname: unknown, secret: string): boolean {
  if (typeof hostname !== "string") return false;
  if (TURNSTILE_HOSTS.has(hostname) || TURNSTILE_PREVIEW_HOST.test(hostname)) return true;
  return hostname === "example.com" && secret === TURNSTILE_DUMMY_SECRET;
}

// Any network error, non-200 answer, unsuccessful outcome or foreign hostname counts as a failed check
async function verifyTurnstile(token: string | undefined, secret: string, remoteIp: string | null): Promise<boolean> {
  if (!token) return false;
  try {
    const form = new FormData();
    form.append("secret", secret);
    form.append("response", token);
    if (remoteIp) form.append("remoteip", remoteIp);
    const res = await fetch(TURNSTILE_SITEVERIFY_URL, { method: "POST", body: form });
    if (!res.ok) return false;
    const outcome = (await res.json()) as { success?: unknown; hostname?: unknown };
    return outcome.success === true && turnstileHostAllowed(outcome.hostname, secret);
  } catch {
    return false;
  }
}

const AnalyzeVideoSchema = z.object({
  videoId: z
    .string()
    .min(1, "Missing videoId")
    .regex(/^[a-zA-Z0-9_-]{11}$/, "Invalid videoId"),
  // Optional here so a missing token is answered with 403 by the Turnstile check, not 400
  turnstileToken: z.string().optional(),
  maxPages: z.number().int().min(1).max(5, { message: "maxPages must be 5 or fewer" }).optional().default(1),
});

const YouTubeVideoSchema = z.object({
  items: z.array(
    z.object({
      snippet: z.object({
        title: z.string(),
        channelTitle: z.string(),
      }).passthrough(),
      statistics: z.object({
        viewCount: z.string().optional(),
        likeCount: z.string().optional(),
        commentCount: z.string().optional(),
      }).passthrough(),
    }).passthrough()
  ).optional(),
}).passthrough();

const YouTubeCommentSchema = z.object({
  id: z.string(),
  snippet: z.object({
    authorDisplayName: z.string(),
    textOriginal: z.string().optional(),
    textDisplay: z.string().optional(),
    likeCount: z.number().optional(),
    publishedAt: z.string().optional(),
  }).passthrough(),
}).passthrough();

const YouTubeCommentThreadSchema = z.object({
  nextPageToken: z.string().optional(),
  items: z.array(
    z.object({
      id: z.string(),
      snippet: z.object({
        totalReplyCount: z.number().optional().default(0),
        topLevelComment: YouTubeCommentSchema,
      }).passthrough(),
      replies: z.object({
        comments: z.array(YouTubeCommentSchema).optional(),
      }).passthrough().optional(),
    }).passthrough()
  ).optional(),
}).passthrough();

const YouTubeCommentsResponseSchema = z.object({
  nextPageToken: z.string().optional(),
  items: z.array(YouTubeCommentSchema).optional(),
}).passthrough();

const DEFAULT_ORIGIN = "https://rasalytics.belajarcarabelajar.com";
// Single-label https previews of the rasalytics-web Pages project only
const PAGES_PREVIEW_ORIGIN = /^https:\/\/[a-z0-9-]+\.rasalytics-web\.pages\.dev$/;
const ALLOWED_ORIGINS = new Set([
  "http://localhost:8787",
  "http://127.0.0.1:8787",
  "http://localhost:3000",
  "http://127.0.0.1:3000",
  DEFAULT_ORIGIN,
  "https://rasalytics-web.pages.dev",
]);

export default {
  async fetch(request: Request, env: Env, ctx: any): Promise<Response> {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin") || "";

    let allowOrigin = DEFAULT_ORIGIN;
    if (ALLOWED_ORIGINS.has(origin) || PAGES_PREVIEW_ORIGIN.test(origin)) {
      allowOrigin = origin;
    }

    const corsHeaders = {
      "Access-Control-Allow-Origin": allowOrigin,
      "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      Vary: "Origin",
      "X-Content-Type-Options": "nosniff",
      "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
      "X-Frame-Options": "DENY",
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders });
    }

    if (url.pathname === "/api/health" && request.method === "GET") {
      return new Response(JSON.stringify({ status: "ok", type: "edge-sentiment" }), {
        headers: { "Content-Type": "application/json", ...corsHeaders },
      });
    }

    if (url.pathname === "/api/analyze-video" && request.method === "POST") {
      const mediaType = (request.headers.get("Content-Type") || "").split(";")[0]!.trim().toLowerCase();
      if (mediaType !== "application/json") {
        return new Response(JSON.stringify({ error: "Content-Type must be application/json" }), {
          status: 415,
          headers: { "Content-Type": "application/json", ...corsHeaders },
        });
      }

      if (env.ANALYZE_RATE_LIMITER) {
        const clientIp = request.headers.get("CF-Connecting-IP") || "unknown";
        const { success } = await env.ANALYZE_RATE_LIMITER.limit({ key: clientIp });
        if (!success) {
          return new Response(JSON.stringify({ error: "Too many requests" }), {
            status: 429,
            headers: {
              "Content-Type": "application/json",
              "Retry-After": String(RATE_LIMIT_PERIOD_SECONDS),
              ...corsHeaders,
            },
          });
        }
      }

      let jsonBody: unknown;
      try {
        jsonBody = await request.json();
      } catch {
        return new Response(JSON.stringify({ error: "Invalid JSON body" }), {
          status: 400,
          headers: { "Content-Type": "application/json", ...corsHeaders },
        });
      }

      try {
        const parsedBody = AnalyzeVideoSchema.safeParse(jsonBody);

        if (!parsedBody.success) {
          // Trace the offending value
          for (const issue of parsedBody.error.issues) {
            const pathStr = issue.path.join(".");
            let receivedValue: any = jsonBody;
            for (const key of issue.path) {
              receivedValue = receivedValue?.[key];
            }
            const safeValue = JSON.stringify(receivedValue)
              ?.replace(/[\r\n]+/g, " ")
              .substring(0, 1000) || "undefined";
            console.error(`Validation failed at field path "${pathStr}": received ${safeValue}. Error: ${issue.message}`);
          }

          const errorMessage = parsedBody.error.issues.map((e) => e.message).join(", ");
          const structuredError = {
            error: errorMessage,
            details: parsedBody.error.issues.map((issue) => ({
              path: issue.path.join("."),
              message: issue.message,
            })),
          };

          return new Response(JSON.stringify(structuredError), {
            status: 400,
            headers: { "Content-Type": "application/json", ...corsHeaders },
          });
        }

        const body = parsedBody.data;

        if (!env.YOUTUBE_API_KEY) {
          return new Response(
            JSON.stringify({ error: "YOUTUBE_API_KEY not configured on server" }),
            { status: 500, headers: { "Content-Type": "application/json", ...corsHeaders } },
          );
        }

        if (!env.TURNSTILE_SECRET_KEY) {
          return new Response(
            JSON.stringify({ error: "TURNSTILE_SECRET_KEY not configured on server" }),
            { status: 500, headers: { "Content-Type": "application/json", ...corsHeaders } },
          );
        }

        const verified = await verifyTurnstile(
          body.turnstileToken,
          env.TURNSTILE_SECRET_KEY,
          request.headers.get("CF-Connecting-IP"),
        );
        if (!verified) {
          return new Response(JSON.stringify({ error: "Turnstile verification failed" }), {
            status: 403,
            headers: { "Content-Type": "application/json", ...corsHeaders },
          });
        }

        const maxPages = body.maxPages;
        const apiKey = env.YOUTUBE_API_KEY;
        const videoId = body.videoId;

        const cache = analyzeCache();
        const cacheKey = analyzeCacheKey(videoId, maxPages);
        const cached = await cache?.match(cacheKey);
        if (cached) {
          return new Response(await cached.text(), {
            headers: { "Content-Type": "application/json", ...corsHeaders },
          });
        }

        let subrequestCount = 0;
        const MAX_SUBREQUESTS = 40;

        // 1. Fetch Video Details
        let videoDetails = {
          title: "Unknown",
          channel: "Unknown",
          views: 0,
          likes: 0,
          commentCount: 0,
        };
        try {
          if (subrequestCount >= MAX_SUBREQUESTS) throw new Error("Limit");
          const vUrl = new URL("https://www.googleapis.com/youtube/v3/videos");
          vUrl.searchParams.append("part", "snippet,statistics");
          vUrl.searchParams.append("id", videoId);
          vUrl.searchParams.append("key", apiKey);
          const vRes = await fetch(vUrl.toString());
          subrequestCount++;
          if (vRes.ok) {
            const rawData = (await vRes.json()) as unknown;
            const parsedData = YouTubeVideoSchema.safeParse(rawData);
            if (parsedData.success) {
              const vData = parsedData.data;
              if (vData.items && vData.items.length > 0) {
                const vInfo = vData.items[0];
                videoDetails = {
                  title: vInfo.snippet.title,
                  channel: vInfo.snippet.channelTitle,
                  views: parseInt(vInfo.statistics.viewCount || "0"),
                  likes: parseInt(vInfo.statistics.likeCount || "0"),
                  commentCount: parseInt(vInfo.statistics.commentCount || "0"),
                };
              }
            } else {
              console.error("Failed to parse video details:", parsedData.error.message);
            }
          }
        } catch (e: any) {
          console.error("Error fetching video details:", e.message || e);
        }

        interface CommentData {
          id: string;
          author: string;
          text: string;
          likes: number;
          publishedAt?: string;
        }

        // 2. Fetch Comments (Pagination & Replies)
        let allComments: CommentData[] = [];
        let pageToken = "";
        let pageCount = 0;
        // Set when an upstream error cut the result short; the first reason is kept
        let partial = false;
        let partialReason = "";
        const markPartial = (reason: string) => {
          if (!partial) {
            partial = true;
            partialReason = reason;
          }
        };

        while (pageCount < maxPages) {
          const ytUrl = new URL("https://www.googleapis.com/youtube/v3/commentThreads");
          ytUrl.searchParams.append("part", "snippet,replies");
          ytUrl.searchParams.append("videoId", videoId);
          ytUrl.searchParams.append("key", apiKey);
          ytUrl.searchParams.append("maxResults", "100");
          ytUrl.searchParams.append("textFormat", "plainText");
          if (pageToken) ytUrl.searchParams.append("pageToken", pageToken);

          if (subrequestCount >= MAX_SUBREQUESTS) {
            break; // Circuit breaker: stop fetching pages to avoid 500 error
          }
          const response = await fetch(ytUrl.toString());
          subrequestCount++;
          if (!response.ok) {
            if (pageCount === 0) {
              const errText = await response.text();
              console.error("YouTube API Error:", errText);
              return new Response(JSON.stringify({ error: "Failed to fetch comment threads" }), {
                status: response.status,
                headers: { "Content-Type": "application/json", ...corsHeaders },
              });
            }
            markPartial("comment page request failed");
            break; // Stop paginating on error
          }

          const rawData = (await response.json()) as unknown;
          const parsedData = YouTubeCommentThreadSchema.safeParse(rawData);
          if (!parsedData.success) {
            console.error("Failed to parse comment threads:", parsedData.error.message);
            markPartial("comment page parse failed");
            break;
          }

          const data = parsedData.data;
          const items = data.items || [];
          if (items.length === 0) break;

          for (const item of items) {
            const snippet = item.snippet.topLevelComment.snippet;
            allComments.push({
              id: item.snippet.topLevelComment.id,
              author: snippet.authorDisplayName,
              text: snippet.textOriginal || snippet.textDisplay || "",
              likes: snippet.likeCount || 0,
              publishedAt: snippet.publishedAt,
            });

            // Gather inline replies
            if (item.replies && item.replies.comments) {
              for (const reply of item.replies.comments) {
                allComments.push({
                  id: reply.id,
                  author: reply.snippet.authorDisplayName,
                  text: reply.snippet.textOriginal || reply.snippet.textDisplay || "",
                  likes: reply.snippet.likeCount || 0,
                  publishedAt: reply.snippet.publishedAt,
                });
              }
            }

            // If there are more replies than returned inline, fetch them (up to 5 pages)
            if (item.snippet.totalReplyCount > (item.replies?.comments?.length || 0)) {
              let rPageToken = "";
              let rPageCount = 0;
              while (rPageCount < maxPages) {
                try {
                  const rUrl = new URL("https://www.googleapis.com/youtube/v3/comments");
                  rUrl.searchParams.append("part", "snippet");
                  rUrl.searchParams.append("parentId", item.id);
                  rUrl.searchParams.append("key", apiKey);
                  rUrl.searchParams.append("maxResults", "100");
                  rUrl.searchParams.append("textFormat", "plainText");
                  if (rPageToken) rUrl.searchParams.append("pageToken", rPageToken);

                  if (subrequestCount >= MAX_SUBREQUESTS) {
                    break; // Circuit breaker for replies
                  }
                  const rRes = await fetch(rUrl.toString());
                  subrequestCount++;
                  if (rRes.ok) {
                    const rawRData = (await rRes.json()) as unknown;
                    const parsedRData = YouTubeCommentsResponseSchema.safeParse(rawRData);

                    if (parsedRData.success) {
                      const rData = parsedRData.data;
                      for (const reply of rData.items || []) {
                        // avoid duplicates by checking if we already have it
                        const exists = item.replies?.comments?.some((c) => c.id === reply.id);
                        if (!exists) {
                          allComments.push({
                            id: reply.id,
                            author: reply.snippet.authorDisplayName,
                            text: reply.snippet.textOriginal || reply.snippet.textDisplay || "",
                            likes: reply.snippet.likeCount || 0,
                            publishedAt: reply.snippet.publishedAt,
                          });
                        }
                      }
                      rPageToken = rData.nextPageToken || "";
                      if (!rPageToken) break;
                    } else {
                      console.error("Failed to parse replies:", parsedRData.error.message);
                      markPartial("reply parse failed");
                      break;
                    }
                  } else {
                    markPartial("reply request failed");
                    break;
                  }
                } catch (e) {
                  markPartial("reply request failed");
                  break;
                }
                rPageCount++;
              }
            }
          }

          pageToken = data.nextPageToken;
          if (!pageToken) break;
          pageCount++;
        }

        if (allComments.length === 0) {
          return new Response(JSON.stringify({ error: "No comments found or comments disabled" }), {
            status: 404,
            headers: { "Content-Type": "application/json", ...corsHeaders },
          });
        }

        // 3. Process Sentiments
        let positive = 0;
        let negative = 0;
        let neutral = 0;
        let mixed = 0;
        let spam = 0;
        let toxic = 0;
        let buzzer = 0;
        const processedComments = [];
        const recentShingles: { id: string; shingles: Set<string>; groupId: string }[] = [];
        const buzzerRingsMap = new Map<string, { count: number; text: string }>();
        const timeSeriesMap = new Map<string, { pos: number; neg: number }>();

        for (const c of allComments) {
          const res = analyzeEdgeSafe(c.text);
          if (res.label === "POSITIVE") positive++;
          else if (res.label === "NEGATIVE") negative++;
          else if (res.label === "MIXED") mixed++;
          else if (res.label === "NEUTRAL") neutral++;

          if (res.isSpam) spam++;
          if (res.isToxic) toxic++;

          // Buzzer check
          const { normalized } = preprocess(c.text);
          const cShingles = getShingles(normalized);
          let isBuzzer = false;
          let matchedGroup = "";

          if (cShingles.size > 0 && !res.isSpam) {
            for (const recent of recentShingles) {
              const score = jaccard(cShingles, recent.shingles);
              if (score > 0.75) {
                isBuzzer = true;
                matchedGroup = recent.groupId || recent.id;
                if (!recent.groupId) recent.groupId = matchedGroup;
                break;
              }
            }
          }

          if (isBuzzer) {
            buzzer++;
            const existing = buzzerRingsMap.get(matchedGroup) || { count: 0, text: c.text };
            existing.count++;
            buzzerRingsMap.set(matchedGroup, existing);
          }

          if (cShingles.size > 0 && !res.isSpam) {
            recentShingles.push({
              id: c.id || Math.random().toString(),
              shingles: cShingles,
              groupId: matchedGroup,
            });
            if (recentShingles.length > 1000) recentShingles.shift();
          }

          // Time series
          if (c.publishedAt) {
            const dateStr = c.publishedAt.substring(0, 10);
            const ts = timeSeriesMap.get(dateStr) || { pos: 0, neg: 0 };
            if (res.label === "POSITIVE") ts.pos++;
            else if (res.label === "NEGATIVE") ts.neg++;
            timeSeriesMap.set(dateStr, ts);
          }

          processedComments.push({
            ...c,
            sentiment: res.label,
            score: res.score,
            confidence: res.confidence,
            reasoning: res.reasoning,
            isSpam: res.isSpam,
            isToxic: res.isToxic,
            isBuzzer: isBuzzer,
            buzzerGroup: matchedGroup,
          });
        }

        const topPositive = processedComments
          .filter((c) => c.sentiment === "POSITIVE" && !c.isSpam && !c.isToxic && !c.isBuzzer)
          .sort((a, b) => b.likes - a.likes)
          .slice(0, 5);
        const topNegative = processedComments
          .filter((c) => c.sentiment === "NEGATIVE" && !c.isSpam && !c.isToxic && !c.isBuzzer)
          .sort((a, b) => b.likes - a.likes)
          .slice(0, 5);

        const buzzerRings = Array.from(buzzerRingsMap.entries())
          .map(([id, data]) => ({ id, count: data.count, text: data.text }))
          .sort((a, b) => b.count - a.count)
          .slice(0, 5);

        const timeSeries = Array.from(timeSeriesMap.entries())
          .map(([date, data]) => ({ date, pos: data.pos, neg: data.neg }))
          .sort((a, b) => a.date.localeCompare(b.date));

        const total = processedComments.length;

        const resultJson = JSON.stringify({
          videoDetails,
          hasMore: subrequestCount >= MAX_SUBREQUESTS,
          partial,
          partialReason,
          total,
          positive,
          negative,
          neutral,
          mixed,
          spam,
          toxic,
          buzzer,
          topPositive,
          topNegative,
          buzzerRings,
          timeSeries,
          allComments: processedComments, // returned for export capabilities
        });

        // A partial result would pin an upstream hiccup for the whole TTL, so only complete ones are kept
        if (cache && !partial) {
          try {
            await cache.put(
              cacheKey,
              new Response(resultJson, {
                headers: {
                  "Content-Type": "application/json",
                  "Cache-Control": `public, max-age=${ANALYZE_CACHE_TTL_SECONDS}`,
                },
              }),
            );
          } catch (e: any) {
            console.error("Failed to cache analyze result:", e?.message || e);
          }
        }

        return new Response(resultJson, {
          headers: { "Content-Type": "application/json", ...corsHeaders },
        });
      } catch (err: any) {
        console.error("Worker error handling /api/analyze-video:", err);
        return new Response(JSON.stringify({ error: "Internal error" }), {
          status: 500,
          headers: { "Content-Type": "application/json", ...corsHeaders },
        });
      }
    }

    return new Response(JSON.stringify({ error: "Not Found" }), {
      status: 404,
      headers: { "Content-Type": "application/json", ...corsHeaders },
    });
  },
};
