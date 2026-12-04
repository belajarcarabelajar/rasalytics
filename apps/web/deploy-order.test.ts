import { afterAll, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dir, "deploy-website.sh");
const scratch = mkdtempSync(join(tmpdir(), "deploy-order-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

// Runs a copy of the deploy script in a throwaway tree where bun and bunx only log their arguments
function runDeploy(name: string, siteKey: string) {
  const repo = join(scratch, name);
  mkdirSync(join(repo, "apps", "web", "public"), { recursive: true });
  mkdirSync(join(repo, "apps", "worker"), { recursive: true });
  copyFileSync(script, join(repo, "apps", "web", "deploy-website.sh"));
  writeFileSync(join(repo, "apps", "web", "public", "app.v8.js"), `const TURNSTILE_SITE_KEY = '${siteKey}';\n`);
  const bin = join(repo, "bin");
  mkdirSync(bin);
  const log = join(repo, "calls.log");
  for (const tool of ["bun", "bunx"]) {
    const path = join(bin, tool);
    writeFileSync(path, `#!/bin/sh\necho "${tool} $*" >> "${log}"\n`);
    chmodSync(path, 0o755);
  }
  const proc = Bun.spawnSync(["bash", join("apps", "web", "deploy-website.sh")], {
    cwd: repo,
    env: { PATH: `${bin}:/usr/bin:/bin`, HOME: repo },
  });
  const calls = existsSync(log) ? readFileSync(log, "utf-8").trim().split("\n") : [];
  return { exitCode: proc.exitCode, calls, output: proc.stdout.toString() + proc.stderr.toString() };
}

test("Pages is deployed before the Worker", () => {
  const { exitCode, calls } = runDeploy("filled", "0x4AAAAAAAexampleSiteKey");
  expect(exitCode).toBe(0);
  const pages = calls.findIndex((c) => c.startsWith("bunx wrangler pages deploy"));
  const worker = calls.findIndex((c) => /^bunx wrangler deploy .*worker\.ts/.test(c));
  expect(pages).toBeGreaterThanOrEqual(0);
  expect(worker).toBeGreaterThanOrEqual(0);
  expect(pages).toBeLessThan(worker);
});

test("the script refuses to deploy while the site key placeholder remains", () => {
  const { exitCode, calls, output } = runDeploy("placeholder", "REPLACE_WITH_TURNSTILE_SITE_KEY");
  expect(exitCode).not.toBe(0);
  expect(calls.filter((c) => c.includes("deploy") || c.includes("secret"))).toEqual([]);
  expect(output).toContain("REPLACE_WITH_TURNSTILE_SITE_KEY");
});
