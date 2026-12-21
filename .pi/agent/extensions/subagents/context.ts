import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export type ChildContext = Pick<ExtensionContext, "cwd" | "isProjectTrusted" | "model" | "thinkingLevel"> & {
  modelRegistry: Pick<ExtensionContext["modelRegistry"], "getAll">;
  sessionManager: Pick<ExtensionContext["sessionManager"], "getSessionFile">;
};

/** Values needed to spawn a child, detached from the owning SDK executor. */
export const snapshotChildContext = (context: ChildContext): ChildContext => {
  const cwd = context.cwd;
  const model = context.model;
  const thinkingLevel = context.thinkingLevel;
  const trusted = context.isProjectTrusted();
  const models = [...context.modelRegistry.getAll()];
  const sessionFile = context.sessionManager.getSessionFile();
  return {
    cwd,
    model,
    thinkingLevel,
    isProjectTrusted: () => trusted,
    modelRegistry: { getAll: () => models },
    sessionManager: { getSessionFile: () => sessionFile },
  };
};
