import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const TAKE_APPROVAL = "manual-skill-tool-policy:v1:take-approval";
export type ApprovalRequest = {
  tool: string;
  callId: string;
  input: Record<string, unknown>;
  approve(): void;
};

/** Opt-in check at execution time, after all tool_call hooks have run. */
export const takeToolApproval = (events: ExtensionAPI["events"], tool: string, callId: string, input: Record<string, unknown>) => {
  let approved = false;
  events.emit(TAKE_APPROVAL, {
    tool,
    callId,
    input,
    approve: () => {
      approved = true;
    },
  } satisfies ApprovalRequest);
  return approved;
};
