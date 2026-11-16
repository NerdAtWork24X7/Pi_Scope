// End-to-end tests for the Git view's image sides (`GET /git/image`).
//
// Git's textual diff only reports "Binary files … differ"; the Git view shows a
// before/after image pair instead. This route hands it the raw bytes for the
// working tree, the index, or any commit-ish, encoded as data URLs.
//
//   node --test apps/scope-server/test/git-image.e2e.test.mjs

import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as net from "node:net";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..", "..");
const SERVER = path.join(ROOT, "apps", "scope-server", "server.ts");

const TOKEN = "git-image-test-token";
const RED_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const BLUE_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

let child;
let base;
let tmpDir;
let repoDir;

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function git(cwd, args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

async function waitForHealth(timeoutMs = 20_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try { if ((await fetch(`${base}/health`)).ok) return; } catch { /* not up */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error("server did not become healthy");
}

async function api(pathname) {
  const res = await fetch(`${base}${pathname}`, {
    headers: { authorization: `Bearer ${TOKEN}` },
  });
  let data = null;
  try { data = await res.json(); } catch { /* non-JSON */ }
  return { res, data };
}

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "scope-git-image-"));
  repoDir = path.join(tmpDir, "repo");

  fs.mkdirSync(repoDir, { recursive: true });
  git(repoDir, ["init", "-q"]);
  git(repoDir, ["config", "user.email", "test@example.com"]);
  git(repoDir, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repoDir, "logo.png"), RED_PNG);
  git(repoDir, ["add", "logo.png"]);
  git(repoDir, ["commit", "-qm", "add logo"]);

  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, [SERVER], {
    cwd: ROOT,
    env: {
      ...process.env,
      SCOPE_PORT: String(port),
      SCOPE_HOST: "127.0.0.1",
      SCOPE_DB_PATH: path.join(tmpDir, "scope.db"),
      SCOPE_AUTH_TOKEN: TOKEN,
      SCOPE_FILE_ROOT: tmpDir,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr.on("data", (d) => process.stderr.write(`[server] ${d}`));
  await waitForHealth();
});

after(async () => {
  if (child) {
    child.kill("SIGKILL");
    await new Promise((r) => child.once("exit", r));
  }
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("git image sides", () => {
  const params = (extra) => `/git/image?${new URLSearchParams({ cwd: repoDir, file: "logo.png", ...extra })}`;

  test("returns HEAD vs worktree as PNG data URLs", async () => {
    fs.writeFileSync(path.join(repoDir, "logo.png"), BLUE_PNG);
    const { res, data } = await api(params({ old: "HEAD", new: "WORKTREE" }));
    assert.ok(res.ok, `HTTP ${res.status}`);
    assert.equal(data.ok, true);
    assert.equal(data.mime, "image/png");
    assert.match(data.old.dataUrl, /^data:image\/png;base64,/);
    assert.match(data.new.dataUrl, /^data:image\/png;base64,/);
    assert.notEqual(data.old.dataUrl, data.new.dataUrl, "the two sides are the two revisions");
    assert.equal(data.old.bytes, RED_PNG.length);
    assert.equal(data.new.bytes, BLUE_PNG.length);
  });

  test("returns HEAD vs index for a staged image", async () => {
    git(repoDir, ["add", "logo.png"]);
    const { res, data } = await api(params({ old: "HEAD", new: "INDEX" }));
    assert.ok(res.ok, `HTTP ${res.status}`);
    assert.equal(data.ok, true);
    assert.equal(data.new.bytes, BLUE_PNG.length);
    // Leave the tree staged for the next test.
  });

  test("a missing side is null (untracked/added image)", async () => {
    const { res, data } = await api(params({ old: "", new: "WORKTREE" }));
    assert.ok(res.ok, `HTTP ${res.status}`);
    assert.equal(data.old, null);
    assert.notEqual(data.new, null);

    fs.writeFileSync(path.join(repoDir, "new.png"), RED_PNG);
    const added = await api(
      `/git/image?${new URLSearchParams({ cwd: repoDir, file: "new.png", old: "", new: "WORKTREE" })}`,
    );
    assert.ok(added.res.ok, `HTTP ${added.res.status}`);
    assert.equal(added.data.old, null);
    assert.match(added.data.new.dataUrl, /^data:image\/png;base64,/);
  });

  test("supports commit ranges and rejects an option-like revision", async () => {
    git(repoDir, ["commit", "-qm", "update logo"]);
    const { res, data } = await api(params({ old: "HEAD^", new: "HEAD" }));
    assert.ok(res.ok, `HTTP ${res.status}`);
    assert.equal(data.old.bytes, RED_PNG.length);
    assert.equal(data.new.bytes, BLUE_PNG.length);

    const bad = await api(params({ old: "-n1", new: "HEAD" }));
    assert.equal(bad.res.status, 400);
    assert.match(bad.data.error, /revision/);
  });
});
