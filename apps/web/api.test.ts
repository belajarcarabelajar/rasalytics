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

test("the highest slider position sends the Worker limit of 5 pages, not an all-pages value", () => {
  const { helpers } = loadApp(SITE_HOST);
  expect(typeof helpers.scanDepth).toBe("function");
  const max = sliderMax();
  const depth = helpers.scanDepth(max, max);
  expect(depth.maxPages).toBe(5);
  expect(depth.label).toBe("MAX (5 PAGES)");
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

const DUMMY_SITE_KEY = "1x00000000000000000000AA";

test("the analyze body carries the widget token", () => {
  const { helpers } = loadApp(SITE_HOST);
  expect(helpers.analyzeBody("dQw4w9WgXcQ", 3, "tok-1")).toEqual({
    videoId: "dQw4w9WgXcQ",
    maxPages: 3,
    turnstileToken: "tok-1",
  });
});

test("a failed human check asks the visitor to repeat the check", () => {
  const { helpers } = loadApp(SITE_HOST);
  expect(helpers.apiErrorMessage(403, null, { error: "Turnstile verification failed" })).toBe(
    "HUMAN CHECK FAILED. COMPLETE THE CHECK AGAIN, THEN RETRY.",
  );
});

test("an upstream 403 that is not the human check keeps the server message", () => {
  const { helpers } = loadApp(SITE_HOST);
  expect(helpers.apiErrorMessage(403, null, { error: "Failed to fetch comment threads" })).toBe(
    "Failed to fetch comment threads",
  );
});

test("the dummy Turnstile site key is used only on localhost and 127.0.0.1", () => {
  const { helpers } = loadApp(SITE_HOST);
  expect(helpers.turnstileSiteKey("localhost")).toBe(DUMMY_SITE_KEY);
  expect(helpers.turnstileSiteKey("127.0.0.1")).toBe(DUMMY_SITE_KEY);
  for (const host of [SITE_HOST, "rasalytics-web.pages.dev", "abc.rasalytics-web.pages.dev"]) {
    const key = helpers.turnstileSiteKey(host);
    expect(typeof key).toBe("string");
    expect(key.length).toBeGreaterThan(0);
    expect(key).not.toBe(DUMMY_SITE_KEY);
  }
});

function stubElement(): any {
  const btnText = { textContent: "INITIALIZE SCAN" };
  return {
    value: "",
    max: "5",
    textContent: "",
    disabled: false,
    style: {} as Record<string, string>,
    listeners: {} as Record<string, (e: any) => any>,
    addEventListener(type: string, fn: (e: any) => any) {
      this.listeners[type] = fn;
    },
    setAttribute() {},
    removeAttribute() {},
    querySelector: () => btnText,
  };
}

// Runs the page script with stub DOM, widget and network; the widget is ready through the
// onload callback named in the Turnstile script tag of index.html
function loadPage(hostname: string, tokens: string[]) {
  const scriptTag = indexHtml.match(/<script[^>]*src="https:\/\/challenges\.cloudflare\.com\/turnstile\/v0\/api\.js\?([^"]*)"[^>]*>/);
  if (!scriptTag) throw new Error("no Turnstile script tag in index.html");
  const params = new URLSearchParams(scriptTag[1]!.replace(/&amp;/g, "&"));
  const onload = params.get("onload");
  if (!onload) throw new Error("Turnstile script tag has no onload callback");

  const elements = new Map<string, any>();
  const listeners: Record<string, () => void> = {};
  const document: any = {
    addEventListener: (type: string, fn: () => void) => {
      listeners[type] = fn;
    },
    getElementById: (id: string) => {
      if (!elements.has(id)) elements.set(id, stubElement());
      return elements.get(id);
    },
  };
  const turnstile = {
    renders: [] as Array<[string, any]>,
    resets: [] as string[],
    render(target: string, options: any) {
      this.renders.push([target, options]);
      return "widget-1";
    },
    getResponse: (id: string) => (id === "widget-1" ? tokens.shift() : undefined),
    reset(id: string) {
      this.resets.push(id);
    },
  };
  const requests: any[] = [];
  const fetch = async (url: string, init: any) => {
    requests.push({ url, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ error: "Turnstile verification failed" }), { status: 403 });
  };
  const window: any = { location: { hostname }, turnstile };
  eval(appJs);
  void document;
  void fetch;
  listeners.DOMContentLoaded!();
  window[onload]();

  const el = (id: string) => document.getElementById(id);
  const submit = async (videoId: string) => {
    el("videoInput").value = videoId;
    el("pagesInput").value = "3";
    await el("controlForm").listeners.submit({ preventDefault() {} });
  };
  return { turnstile, requests, submit, el };
}

test("the page renders the widget in its container with the site key for the host", () => {
  const { turnstile } = loadPage("localhost", []);
  expect(turnstile.renders).toHaveLength(1);
  const [target, options] = turnstile.renders[0]!;
  expect(target).toBe("#turnstileWidget");
  expect(indexHtml).toMatch(/<div[^>]*id="turnstileWidget"/);
  expect(options.sitekey).toBe(DUMMY_SITE_KEY);
});

test("each submit sends a fresh widget token and resets the widget afterwards", async () => {
  const { turnstile, requests, submit, el } = loadPage(SITE_HOST, ["tok-1", "tok-2"]);
  await submit("dQw4w9WgXcQ");
  expect(requests).toHaveLength(1);
  expect(requests[0].url).toBe("https://api-rasalytics.belajarcarabelajar.com/api/analyze-video");
  expect(requests[0].body).toEqual({ videoId: "dQw4w9WgXcQ", maxPages: 3, turnstileToken: "tok-1" });
  expect(turnstile.resets).toEqual(["widget-1"]);
  expect(el("errorContainer").textContent).toBe(
    "ERR: HUMAN CHECK FAILED. COMPLETE THE CHECK AGAIN, THEN RETRY.",
  );

  await submit("dQw4w9WgXcQ");
  expect(requests).toHaveLength(2);
  expect(requests[1].body.turnstileToken).toBe("tok-2");
  expect(turnstile.resets).toEqual(["widget-1", "widget-1"]);
});

test("a submit before the check is done shows a message and sends no request", async () => {
  const { requests, submit, el } = loadPage(SITE_HOST, []);
  await submit("dQw4w9WgXcQ");
  expect(requests).toHaveLength(0);
  expect(el("errorContainer").textContent).toBe("ERR: COMPLETE THE HUMAN CHECK FIRST.");
});
