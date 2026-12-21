const code = "PI_SUBAGENT_CLEANUP_FAILED";

/** A failed allocation whose executor could not be confirmed released. */
export const cleanupFailure = (error: unknown) =>
  Object.assign(new Error(error instanceof Error ? error.message : String(error), { cause: error }), { code });

export const isCleanupFailure = (error: unknown): boolean =>
  typeof error === "object" && error !== null && "code" in error && error.code === code;
