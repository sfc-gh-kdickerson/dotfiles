import { codeChanges, finishCode, type CodeSnapshot, type PullRequestIdentity } from "./git-source.ts";
import { renderBlocks, renderReply, readDocument, documents, imagePath, type Block, type ImageSources } from "./markdown.ts";
import { isCodeTarget, type Target } from "./model.ts";
import { digest, discover, type Workspace } from "./workspace.ts";

export { documents, imagePath, renderBlocks };
export { discover };
export type { Block, ImageSources, Workspace };
export type { Target } from "./model.ts";

export type MarkdownSnapshot = {
  mode: "markdown";
  path: string;
  source: string;
  blocks: Block[];
  title: string;
  description: string;
  revision: string;
};
/** `description` is the sanitized HTML of the pull request body, empty when there is none. */
export type PullRequest = Omit<PullRequestIdentity, "body"> & { description: string };
export type CodeReview = Omit<CodeSnapshot, "pullRequest"> & { pullRequest?: PullRequest };
export type Snapshot = { id: string } & (({ mode: "code" } & CodeReview) | MarkdownSnapshot);

// GitHub descriptions get the same sanitizer as Pi's replies; one that fails to render is left out.
const describe = (body: string) => {
  try {
    return body ? renderReply(body).trim() : "";
  } catch {
    return "";
  }
};

// `reuse` returns an already-built snapshot with the same ID, skipping highlighting and rendering.
export async function snapshot(
  workspace: Workspace,
  target: Target,
  signal: AbortSignal,
  reuse: (id: string) => Snapshot | undefined = () => undefined,
): Promise<Snapshot> {
  if (isCodeTarget(target)) {
    if (!workspace.git) throw new Error("Select a Git worktree for code review.");
    const data = await codeChanges(workspace, target, signal);
    const id = digest([workspace.id, target, data]);
    const built = reuse(id);
    if (built) return built;
    const { pullRequest, ...code } = await finishCode(data, signal);
    if (!pullRequest) return { id, mode: "code", ...code };
    const { body, ...pr } = pullRequest;
    return { id, mode: "code", ...code, pullRequest: { ...pr, description: describe(body) } };
  }
  const document = await readDocument(workspace, target.path, signal);
  const id = digest([workspace.id, target, document.source, [...document.images.values()].map(digest)]);
  const built = reuse(id);
  if (built) return built;
  return {
    id,
    mode: "markdown",
    path: target.path,
    source: document.source,
    blocks: renderBlocks(document.source, document.images, document.tokens, target.path),
    title: "Review rendered Markdown",
    description: "Select a passage or comment on a whole block.",
    revision: "working tree",
  };
}
