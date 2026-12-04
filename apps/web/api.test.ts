import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const appJs = readFileSync(join(import.meta.dir, "public", "app.v8.js"), "utf-8");
const indexHtml = readFileSync(join(import.meta.dir, "public", "index.html"), "utf-8");
const SITE_HOST = "rasalytics.belajarcarabelajar.com";

// Evaluates the browser script against a stub window and returns its WORKER_URL and helpers
function loadApp(hostname: string): { workerUrl: string; helpers: any; exportHelpers: any } {
  const window: any = { location: { hostname } };
  const document: any = { addEventListener: () => {} };
  const workerUrl = eval(`${appJs}\n;WORKER_URL`);
  void document;
  return {
    workerUrl,
    helpers: window.RasalyticsApiHelpers,
    exportHelpers: window.RasalyticsExportHelpers,
  };
}

function sliderMax(): string {
  const tag = indexHtml.match(/<input[^>]*id="pagesInput"[^>]*>/);
  if (!tag) throw new Error("no pagesInput in index.html");
  const max = tag[0].match(/\bmax="(\d+)"/);
  if (!max) throw new Error("pagesInput has no max attribute");
  return max[1]!;
}

test("production pages call the API on the api-rasalytics custom domain", () => {
  expect(loadApp(SITE_HOST).workerUrl).toBe(
    "https://api-rasalytics.belajarcarabelajar.com",
  );
});

test("localhost still calls the local wrangler dev server", () => {
  expect(loadApp("localhost").workerUrl).toBe("http://127.0.0.1:8787");
});

test("a 429 response turns into a wait message using Retry-After seconds", () => {
  const { helpers } = loadApp(SITE_HOST);
  expect(helpers.apiErrorMessage(429, "60", { error: "Too many requests" })).toBe(
    "TOO MANY REQUESTS. TRY AGAIN IN 60 SECONDS.",
  );
});

test("a 429 response without a usable Retry-After asks to try again later", () => {
  const { helpers } = loadApp(SITE_HOST);
  expect(helpers.apiErrorMessage(429, null, {})).toBe("TOO MANY REQUESTS. TRY AGAIN LATER.");
});

test("other API errors keep the server message", () => {
  const { helpers } = loadApp(SITE_HOST);
  expect(helpers.apiErrorMessage(400, null, { error: "Invalid videoId" })).toBe("Invalid videoId");
  expect(helpers.apiErrorMessage(500, null, {})).toBe("API REJECTED REQUEST");
});

test("the highest slider position sends the Worker limit of 10 pages, not an all-pages value", () => {
  const { helpers } = loadApp(SITE_HOST);
  expect(typeof helpers.scanDepth).toBe("function");
  const max = sliderMax();
  const depth = helpers.scanDepth(max, max);
  expect(depth.maxPages).toBe(10);
  expect(depth.label).toBe("MAX (10 PAGES)");
  expect(depth.label).not.toContain("ALL PAGES");
});

test("a lower slider position sends its own page count", () => {
  const { helpers } = loadApp(SITE_HOST);
  expect(typeof helpers.scanDepth).toBe("function");
  expect(helpers.scanDepth("3", sliderMax())).toEqual({ maxPages: 3, label: "3 Pages" });
});

test("escapeCsv guards values starting with a formula character, tab or carriage return", () => {
  const { exportHelpers } = loadApp(SITE_HOST);
  for (const value of ["\tcmd", "\rcmd", "=1+1", "+1", "-1", "@SUM(A1)"]) {
    expect(exportHelpers.escapeCsv(value)).toBe(`"'${value}"`);
  }
});

test("escapeCsv only quotes a plain value", () => {
  const { exportHelpers } = loadApp(SITE_HOST);
  expect(exportHelpers.escapeCsv("bagus sekali")).toBe('"bagus sekali"');
  expect(exportHelpers.escapeCsv('say "hi"')).toBe('"say ""hi"""');
});
