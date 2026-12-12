import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startReviewServer } from "../server.ts";

const executablePath = process.env.PI_REVIEW_CHROMIUM;
test(
  "fits interactive previews and lets the file panel collapse without exposing the dashboard",
  { skip: !executablePath && "Set PI_REVIEW_CHROMIUM to run the Visualizations browser smoke test", timeout: 30_000 },
  async t => {
    const { launch } = await import("puppeteer-core");
    const root = await mkdtemp(join(await realpath(tmpdir()), "pi-visualizations-browser-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const directory = join(root, "visualizations");
    await mkdir(directory);
    const chart = join(directory, "chart.html");
    await writeFile(
      chart,
      `<!doctype html><meta charset="utf-8"><h1>Sample chart</h1>
<div id="chart" style="width: 1600px; text-align: right"><button id="toggle">Show details</button></div>
<p id="details" hidden>The details</p>
<script>document.querySelector('#toggle').onclick = () => {
  document.querySelector('#details').hidden = false;
  document.querySelector('#chart').style.width = 'calc(100% + 700px)';
};</script>`,
    );
    const server = await startReviewServer(root, { isIdle: () => true, hasModel: () => true, sendPrompt: () => {} });
    t.after(server.close);
    const url = new URL(server.url);
    // Exercise what the browser sees through a port forward: a different Host, same backend and URL fragment.
    const forward = createServer(socket => {
      const target = connect(Number(url.port), "127.0.0.1");
      target.on("error", () => socket.destroy());
      socket.on("error", () => target.destroy());
      socket.on("close", () => target.destroy());
      target.on("close", () => socket.destroy());
      socket.pipe(target).pipe(socket);
    });
    await new Promise<void>(resolve => forward.listen(0, "127.0.0.1", resolve));
    t.after(() => forward.close());
    const address = forward.address();
    assert.ok(address && typeof address !== "string");
    const forwarded = new URL(url);
    forwarded.port = String(address.port);
    forwarded.search = "?fixture&md=";
    const browser = await launch({ executablePath, args: ["--no-sandbox"] });
    t.after(() => browser.close());
    const page = await browser.newPage();
    page.setDefaultTimeout(6_000);
    await page.setViewport({ width: 1280, height: 800 });
    await page.goto(forwarded.href);
    const navigate = (selector: string) => Promise.all([page.waitForNavigation(), page.click(selector)]);
    await navigate("#visualizations-link");
    assert.equal(new URL(page.url()).pathname, "/visualizations");
    assert.equal(new URL(page.url()).hash, url.hash);
    assert.deepEqual(await page.$$eval(".dashboard-nav a", links => links.map(a => a.textContent)), [
      "Context",
      "Code",
      "Markdown",
      "Visualizations",
    ]);
    const fileSelector = "#visualizations-files button";
    const expand = "#visualizations-expand-preview";
    await page.waitForSelector(fileSelector);
    await page.waitForSelector(expand, { hidden: true });
    await page.click(fileSelector);
    const frameSelector = "#visualizations-preview";
    const getPreview = async () => {
      const element = await page.waitForSelector(`${frameSelector}[src]`, { visible: true });
      const frame = await element?.contentFrame();
      assert.ok(frame);
      return frame;
    };
    const frame = await getPreview();
    const waitForFit = () => frame.waitForFunction(() => {
      const edge = document.querySelector("#toggle")?.getBoundingClientRect().right;
      const viewport = document.documentElement;
      return edge !== undefined && edge > 0 && edge <= viewport.clientWidth + 1 && viewport.scrollWidth === viewport.clientWidth;
    });
    const assertTallPreview = async () => {
      const { top, height, viewportHeight } = await page.$eval(frameSelector, element => {
        const { top, height } = element.getBoundingClientRect();
        return { top, height, viewportHeight: window.innerHeight };
      });
      const geometry = `${height}px tall, starts at ${top}px, ${viewportHeight}px viewport`;
      assert.ok(height >= 0.8 * viewportHeight && top <= viewportHeight / 3, `expected a tall preview near the top: ${geometry}`);
      t.diagnostic(`Preview: ${geometry}`);
    };
    await waitForFit();
    await assertTallPreview();
    await frame.click("#toggle");
    assert.equal(await frame.$eval("#details:not([hidden])", element => element.textContent), "The details");
    await waitForFit();

    const filePanel = "#visualizations-file-panel";
    const filesToggle = "#visualizations-toggle-files";
    const expandedWidth = await page.$eval(frameSelector, element => element.clientWidth);
    await page.click(expand);
    await page.waitForSelector(".dashboard-nav", { hidden: true });
    await page.waitForSelector(filePanel, { hidden: true });
    assert.equal(await page.evaluate(() => document.fullscreenElement === null), true);
    assert.equal(await page.$eval(expand, button => button.textContent), "Restore layout");
    assert.ok(
      await page.$eval(frameSelector, element => element.clientWidth > innerWidth * 0.9 && element.clientHeight > innerHeight * 0.9),
    );
    await waitForFit();
    assert.equal(await frame.$eval("#details:not([hidden])", element => element.textContent), "The details");
    await page.click(expand);
    await page.waitForSelector(".dashboard-nav", { visible: true });
    await page.waitForSelector(filePanel, { visible: true });
    assert.equal(await page.$eval(expand, button => button.textContent), "Expand preview");
    assert.equal(await page.$eval(frameSelector, element => element.clientWidth), expandedWidth);
    assert.equal(await frame.$eval("#details:not([hidden])", element => element.textContent), "The details");

    await page.click("#visualizations-hide-files");
    await page.waitForSelector(filePanel, { hidden: true });
    assert.equal(await page.$eval(filesToggle, element => element.getAttribute("aria-expanded")), "false");
    assert.ok((await page.$eval(frameSelector, element => element.clientWidth)) > expandedWidth);
    await waitForFit();
    assert.equal(await frame.$eval("#details:not([hidden])", element => element.textContent), "The details");
    await page.click("#visualizations-files-edge");
    await page.waitForSelector(filePanel, { visible: true });
    assert.equal(await page.$eval(filesToggle, element => element.getAttribute("aria-expanded")), "true");
    await page.setViewport({ width: 480, height: 780 });
    await waitForFit();
    await page.click(filesToggle);
    await page.waitForSelector(filePanel, { hidden: true });
    await waitForFit();
    await assertTallPreview();
    await page.click(expand);
    await page.waitForSelector(".dashboard-nav", { hidden: true });
    await page.keyboard.press("Escape");
    await page.waitForSelector(".dashboard-nav", { visible: true });
    await page.waitForSelector(filePanel, { hidden: true });
    assert.equal(new URL(frame.url()).hash, "");
    assert.equal(await frame.evaluate(() => self.origin), "null");
    assert.equal(await frame.evaluate(() => document.referrer), "");
    await assert.rejects(
      frame.evaluate(() => window.parent.document.title),
      /SecurityError|Blocked a frame/,
    );
    await writeFile(chart, "<h1 id='updated'>Updated chart</h1>");
    await writeFile(join(directory, "another.html"), "<h1>Another chart</h1>");
    await page.click("#visualizations-refresh");
    await page.waitForFunction(selector => document.querySelectorAll(selector).length === 2, {}, fileSelector);
    assert.deepEqual(await page.$$eval(fileSelector, buttons => buttons.map(b => b.textContent)), ["another.html", "chart.html"]);
    const refreshed = await getPreview();
    await refreshed.waitForSelector("#updated");
    assert.equal(await refreshed.evaluate(() => getComputedStyle(document.documentElement).zoom), "1");
    await navigate("#context-link");
    assert.equal(new URL(page.url()).pathname, "/context");
    await page.setViewport({ width: 1280, height: 800 });
    await navigate("#visualizations-link");
    await page.waitForSelector(fileSelector);
    await page.waitForSelector(filePanel, { hidden: true });
    assert.equal(new URL(page.url()).hash, url.hash);
  },
);
