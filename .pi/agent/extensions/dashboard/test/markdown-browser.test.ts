import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { browserDefaults, readReview } from "../config.ts";
import { startReviewServer } from "../server.ts";

// Optional: PI_REVIEW_CHROMIUM=/path/to/chromium node --test test/markdown-browser.test.ts
const executablePath = process.env.PI_REVIEW_CHROMIUM;
test(
  "Markdown sidebar groups, draft editing, conversation rendering, and submission with the review panel hidden",
  {
    skip: !executablePath && "Set PI_REVIEW_CHROMIUM to run the Markdown browser smoke test",
    timeout: 30_000,
  },
  async t => {
    const { launch } = await import("puppeteer-core");
    const root = await mkdtemp(join(await realpath(tmpdir()), "pi-markdown-browser-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "core.hooksPath=/dev/null", ...args]);
    git("init", "-q");
    await writeFile(join(root, "clean.md"), "# Clean doc\n");
    git("add", ".");
    git("-c", "user.name=Tester", "-c", "user.email=test@example.com", "commit", "-qm", "Docs");
    const diagram = "```mermaid\ngraph LR\nA[Start] --> B[End]\n```";
    await writeFile(
      join(root, "changed.md"),
      ["| Name | State |", "| --- | --- |", "| alpha | beta |", "| gamma | delta |", "", "Next **paragraph**.", "", diagram].join("\n"),
    );
    const prompts: string[] = [];
    const server = await startReviewServer(
      root,
      {
        isIdle: () => true,
        hasModel: () => true,
        sendPrompt(prompt) {
          prompts.push(prompt);
          server.delivery?.messageEnded({ role: "user", content: prompt, timestamp: 1 });
          server.delivery?.messageEnded({
            role: "assistant",
            timestamp: 2,
            provider: "fixture",
            model: "fixture",
            api: "anthropic-messages",
            stopReason: "stop",
            usage: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            content: [
              { type: "text", text: `**Rendered reply**\n\n${diagram}\n\n<img src="https://example.invalid/image.png" onerror="bad()">` },
            ],
          });
          server.delivery?.agentSettled(false);
        },
      },
      browserDefaults(readReview({ getSettings: () => ({}) })),
    );
    t.after(server.close);
    const browser = await launch({ executablePath, args: ["--no-sandbox"] });
    t.after(() => browser.close());
    const page = await browser.newPage();
    page.setDefaultTimeout(6_000);
    await page.setViewport({ width: 1400, height: 1100 });
    const failures: string[] = [],
      network: string[] = [];
    page.on("pageerror", error => failures.push(String(error)));
    page.on("request", request => {
      if (/^https?:/.test(request.url()) && !request.url().startsWith(new URL(server.url).origin + "/")) network.push(request.url());
    });
    await page.goto(server.url.replace("/#", "/?fixture&md=changed.md#"));
    const click = async (selector: string) => {
      await page.waitForSelector(selector, { visible: true, timeout: 6_000 });
      await page.click(selector);
    };
    const decoded = (selector: string) => page.$eval(selector, el => (el as HTMLImageElement).decode());
    await page.waitForSelector('.document-group[aria-label="Changed"] [data-value="changed.md"]');
    await page.waitForSelector('.document img[alt="Mermaid diagram"]');
    await decoded('.document img[alt="Mermaid diagram"]');
    assert.equal(await page.$$eval(".document table", els => els.length), 1);
    assert.equal(await page.$$eval(".document thead th", els => els.length), 2);
    await click('[aria-label="Comment on table row at line 4"]');
    await page.type("#body", "Row draft");
    await click('#compose button[type="submit"]');
    await page.waitForSelector(".row-thread .comment-card");
    await page.evaluate(() => {
      const from = document.querySelector('[data-block="2"] .block-content:nth-child(2)')!.firstChild!;
      const to = document.querySelector('[data-block="3"] strong')!.firstChild!;
      const range = document.createRange();
      range.setStart(from, 0);
      range.setEnd(to, 9);
      const selection = getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
    });
    await click('[data-act="selection-comment"]');
    assert.equal(await page.$eval(".composer-anchor pre", el => el.textContent), "delta Next paragraph");
    await page.type("#body", "Cross-block draft");
    await click('#compose button[type="submit"]');
    await page.waitForFunction(() => document.querySelectorAll("mark.doc-quote").length === 3);
    await click(".row-thread [data-act=delete]");
    await click("#toast [data-act=undo-markdown-delete]");
    await page.waitForSelector(".row-thread .comment-card");
    await click('[data-act="file"][data-value="clean.md"]');
    await page.waitForSelector('.document-group[aria-label="Recent"] [data-value="clean.md"]');
    await click('#rail [data-act="ask"]');
    await page.type("#body", "Explain this.");
    await click('#compose button[type="submit"]');
    await click('[data-act="messages"]');
    await page.waitForSelector(".agent-reply strong");
    assert.equal(await page.$eval(".agent-reply strong", el => el.textContent), "Rendered reply");
    await decoded('.agent-reply img[alt="Mermaid diagram"]');
    await click('dialog [data-act="close"]');
    await click('#files [data-act="file"][data-value="changed.md"]');
    await page.waitForSelector('.document-card[aria-label="changed.md"]');
    await click('#navigation-controls [data-act="toggle-rail"]');
    await page.waitForSelector("#rail-panel[hidden]");
    const quickSubmit = '#review-submit [data-act="submit"]:enabled';
    for (const width of [500, 1400]) {
      await page.setViewport({ width, height: 400 });
      await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
      await page.waitForSelector(quickSubmit, { visible: true });
      assert.ok(
        await page.$eval(quickSubmit, el => {
          const rect = el.getBoundingClientRect();
          return scrollY > 0 && el.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
        }),
      );
    }
    await click(quickSubmit);
    await page.waitForSelector("dialog[open] #dialog-title");
    assert.equal(await page.$eval("#dialog-title", el => el.textContent), "Submit review to Pi");
    assert.equal(await page.$$eval("dialog .summary-list li", rows => rows.length), 2);
    await page.type("#body", "Overall review note");
    await click('#compose button[type="submit"]');
    await page.waitForFunction(() => document.querySelector("#toast")?.textContent === "Review queued for Pi.");
    assert.ok(await page.$("#rail-panel[hidden]"));
    assert.match(prompts.at(-1) ?? "", /Overall review note/);
    assert.match(prompts.at(-1) ?? "", /Cross-block draft/);
    assert.deepEqual(network, []);
    assert.deepEqual(failures, []);
  },
);

test(
  "Reveal in tree opens the Files panel and focuses the previewed file in its folder",
  { skip: !executablePath, timeout: 30_000 },
  async t => {
    const { launch } = await import("puppeteer-core");
    const root = await mkdtemp(join(await realpath(tmpdir()), "pi-reveal-browser-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    execFileSync("git", ["init", "-q", root]);
    await mkdir(join(root, "docs/chapter"), { recursive: true });
    await Promise.all([
      ...Array.from({ length: 24 }, (_, i) => writeFile(join(root, `docs/chapter/notes-${i}.md`), "# Notes\n")),
      writeFile(join(root, "docs/chapter/target.md"), "# Target document\n"),
      writeFile(join(root, "docs/chapter/nearby.ts"), "export const nearby = true;\n"),
      writeFile(join(root, "docs/chapter/target.ts"), "export const target = true;\n"),
    ]);
    const server = await startReviewServer(
      root,
      { isIdle: () => true, hasModel: () => true, sendPrompt() {} },
      browserDefaults(readReview({ getSettings: () => ({}) })),
    );
    t.after(server.close);
    const browser = await launch({ executablePath, args: ["--no-sandbox"] });
    t.after(() => browser.close());
    const page = await browser.newPage();
    page.setDefaultTimeout(6_000);
    await page.setViewport({ width: 1400, height: 700 });
    await page.goto(server.url.replace("/#", "/?fixture&md=docs/chapter/target.md#"));
    const outerFolder = '#files [data-act="folder"][data-value="docs/"]';
    const innerFolder = '#files [data-act="folder"][data-value="docs/chapter/"]';
    const reveal = async (path: string) => {
      const control = `#main [data-act="reveal-file"][data-value="${path}"]`;
      const row = `#files [data-tree-file][data-value="${path}"]`;
      await page.waitForSelector(control, { visible: true });
      await page.click(control);
      await page.waitForSelector('#files-panel:not([hidden]) [data-value="tree"][aria-pressed="true"]');
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await page.waitForSelector(`${row}[aria-current="true"]:focus`);
      assert.ok(
        await page.$eval(row, el => {
          const nav = el.closest("nav")!.getBoundingClientRect();
          const rect = el.getBoundingClientRect();
          return rect.top >= nav.top - 1 && rect.bottom <= nav.bottom + 1;
        }),
      );
    };
    await page.waitForSelector(innerFolder, { visible: true });
    await page.click(innerFolder);
    await page.click(outerFolder);
    await page.click('#sidebar [data-act="file-view"][data-value="list"]');
    await page.click('#sidebar [data-act="toggle-files"]');
    await reveal("docs/chapter/target.md");
    assert.ok(await page.$('[aria-label="Changed"] [data-value="docs/chapter/target.md"]'));
    await page.waitForSelector('#files [data-tree-file][data-value="docs/chapter/notes-23.md"]', { visible: true });
    await page.click('#files [data-tree-file][data-value="docs/chapter/notes-23.md"]');
    await page.waitForSelector('.document-card[aria-label="docs/chapter/notes-23.md"]');

    await page.click("#code-link");
    const codeCard = '.file-card[data-path="docs/chapter/target.ts"]';
    await page.waitForSelector(codeCard);
    await page.click(`${codeCard} [data-act="toggle-file"]`);
    await page.click(innerFolder);
    await page.click(outerFolder);
    await page.setViewport({ width: 500, height: 700 });
    await page.click('#sidebar [data-act="toggle-files"]');
    await reveal("docs/chapter/target.ts");
    assert.ok(await page.$(`${codeCard}[data-folded]`));
    await page.waitForSelector('#files [data-tree-file][data-value="docs/chapter/nearby.ts"]', { visible: true });
  },
);

test(
  "Files panel resizes by dragging or keyboard and remembers its width",
  {
    skip: !executablePath && "Set PI_REVIEW_CHROMIUM to run the Files panel browser test",
    timeout: 30_000,
  },
  async t => {
    const { launch } = await import("puppeteer-core");
    const root = await mkdtemp(join(await realpath(tmpdir()), "pi-resize-browser-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    await writeFile(join(root, "target.md"), "# Target document\n");
    const server = await startReviewServer(
      root,
      { isIdle: () => true, hasModel: () => true, sendPrompt() {} },
      browserDefaults(readReview({ getSettings: () => ({}) })),
    );
    t.after(server.close);
    const browser = await launch({ executablePath, args: ["--no-sandbox"] });
    t.after(() => browser.close());
    const page = await browser.newPage();
    page.setDefaultTimeout(6_000);
    await page.setViewport({ width: 1400, height: 700 });
    await page.goto(server.url.replace("/#", "/?fixture&md=target.md#"));
    const handle = "#files-resize";
    const assertWidth = async (expected: number) => {
      await page.waitForSelector(`${handle}[aria-valuenow="${expected}"]`, { visible: true });
      assert.equal(await page.$eval("#files-panel", panel => panel.getBoundingClientRect().width), expected);
    };
    const drag = async (delta: number, expected: number) => {
      const { x, y } = await page.$eval(handle, el => {
        const rect = el.getBoundingClientRect();
        return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + 40) };
      });
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + delta, y, { steps: 4 });
      await assertWidth(expected);
      await page.mouse.up();
    };
    await page.waitForSelector(".document-card");
    await assertWidth(228);
    await drag(120, 348);
    await page.reload();
    await page.waitForSelector(".document-card");
    await assertWidth(348);
    await drag(-48, 300);
    await page.keyboard.press("ArrowRight");
    await assertWidth(316);
    const toggle = '#navigation-controls [data-act="toggle-files"]';
    await page.click(toggle);
    await page.waitForSelector(handle, { hidden: true });
    await page.click(toggle);
    await assertWidth(316);

    await page.setViewport({ width: 600, height: 700 });
    await assertWidth(270);
    await page.setViewport({ width: 500, height: 700 });
    await page.waitForSelector(handle, { hidden: true });
    await page.setViewport({ width: 1400, height: 700 });
    await assertWidth(316);
    await drag(-300, 150);
  },
);
