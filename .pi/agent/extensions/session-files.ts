import { spawn } from "node:child_process";
import { once } from "node:events";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { run } from "./lib/exec.ts";
import { flag, group, readSettings, section } from "./lib/settings.ts";

/** `settings.json` → `changedFiles`. */
export const changedFilesSettings = section(
  "changedFiles",
  group({
    enabled: flag(true, "Register `/changed`"),
  }),
);

const readChangedFiles = (pi: Pick<ExtensionAPI, "getSettings">, ctx?: ExtensionContext) => readSettings(pi, changedFilesSettings, ctx);

async function runDiffview(cwd: string): Promise<string | undefined> {
  try {
    // Give Neovim the foreground TTY; it manages its own alternate screen.
    const command = "nvim --cmd 'let g:git_review = v:true' -c DiffviewOpen -c 'nnoremap q <Cmd>qa<CR>'";
    const child = spawn("bash", ["-m", "-c", `${command}; exit $?`], { cwd, stdio: "inherit" });
    const [code, signal] = await once(child, "exit");
    if (code === 127) return "nvim not found on PATH";
    if (code !== 0) return `Neovim exited (${signal ?? code})`;
  } catch (error) {
    return `Failed to launch Neovim: ${error instanceof Error ? error.message : String(error)}`;
  }
}

export default function (pi: ExtensionAPI) {
  let { enabled } = readChangedFiles(pi);
  pi.on("session_start", (_event, ctx) => {
    ({ enabled } = readChangedFiles(pi, ctx));
  });
  if (!enabled) return;

  let running = false;
  const openChanged = async (ctx: ExtensionContext) => {
    if (!enabled || running || ctx.mode !== "tui") return;
    if (!ctx.isIdle()) {
      ctx.ui.notify("Agent is busy; try /changed when it's idle", "warning");
      return;
    }
    running = true;
    try {
      const inside = await run("git", ["rev-parse", "--is-inside-work-tree"], { cwd: ctx.cwd, timeoutMs: 10_000 }).catch(() => "");
      if (inside.trim() !== "true") {
        ctx.ui.notify("/changed requires a Git worktree", "warning");
        return;
      }
      const error = await ctx.ui.custom<string | undefined>((tui, _theme, _kb, done) => {
        tui.stop({ preserveScreen: true });
        void runDiffview(ctx.cwd).then(error => {
          tui.start();
          done(error);
          if (error) tui.requestRender(true);
        });
        return { render: () => [], invalidate: () => {} };
      });
      if (error) ctx.ui.notify(error, "error");
    } finally {
      running = false;
    }
  };

  const description = "Open the current Git worktree in Neovim Diffview";
  pi.registerCommand("changed", { description, handler: async (_args, ctx) => openChanged(ctx) });
  pi.registerShortcut("ctrl+v", { description, handler: openChanged });
}
