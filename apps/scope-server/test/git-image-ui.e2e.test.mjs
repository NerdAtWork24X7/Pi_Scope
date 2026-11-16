// End-to-end test for the Git view's image diff rendering: selecting an image
// file must show a before/after pair instead of git's "Binary files differ".
//
//   node --test apps/scope-server/test/git-image-ui.e2e.test.mjs

import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";

import { startMockBackend } from "./mock-backend.mjs";
import { launchBrowser, sleep } from "./harness.mjs";

const CWD = "/tmp/pi-scope-e2e/git-image-ui";
const FILE = "assets/logo.png";
const OLD = "data:image/png;base64,UkVE";
const NEW = "data:image/png;base64,QkxVRQ==";

let browser;
let mock;
let context = null;
let page = null;
let pageErrors = [];

before(async () => {
  mock = await startMockBackend();
  browser = await launchBrowser();
});
after(async () => {
  if (browser) await browser.close();
  if (mock) await mock.close();
});

async function boot() {
  context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.addInitScript((cwd) => localStorage.setItem("scope-cwd", cwd), CWD);
  page = await context.newPage();
  pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(String(e)));
  page.on("console", (m) => {
    if (m.type() !== "error") return;
    if (/Failed to load resource/.test(m.text())) return;
    pageErrors.push(m.text());
  });

  const status = {
    git: true, cwd: CWD, branch: "main", head: "abc1234", detached: false,
    upstream: null, ahead: 0, behind: 0, remotes: [],
    files: [{ path: FILE, section: "unstaged", status: "modified" }],
  };
  await page.route("**/git/status**", (route) => route.fulfill({
    status: 200, contentType: "application/json", body: JSON.stringify(status),
  }));
  await page.route("**/git/log**", (route) => route.fulfill({
    status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, commits: [] }),
  }));
  await page.route("**/git/image**", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({
      ok: true, cwd: CWD, file: FILE, mime: "image/png",
      oldRev: "HEAD", newRev: "WORKTREE",
      old: { dataUrl: OLD, bytes: 3 },
      new: { dataUrl: NEW, bytes: 5 },
    }),
  }));

  await page.goto(`${mock.base}/?token=test-token#view=git`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(`.git-file[data-path="${FILE}"]`);
  await sleep(120);
  return page;
}

describe("git image diff UI", () => {
  test("selecting an image file renders a before/after pair", async () => {
    await boot();
    await page.click(`.git-file[data-path="${FILE}"]`);
    await page.waitForSelector("#git-diff-body .git-image-diff img");

    const imgs = page.locator("#git-diff-body .git-image-diff img");
    assert.equal(await imgs.count(), 2, "one image per side");
    assert.equal(await imgs.nth(0).getAttribute("src"), OLD);
    assert.equal(await imgs.nth(1).getAttribute("src"), NEW);
    assert.equal(await page.locator("#git-diff-body .git-diff").count(), 0, "no binary text diff");
    assert.deepEqual(pageErrors, []);
  });
});
