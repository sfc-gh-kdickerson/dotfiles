import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readUserPolicy } from "./config.ts";
import { registerPolicy } from "./policy.ts";

export default function manualSkillToolPolicy(pi: ExtensionAPI) {
  registerPolicy(pi, { read: cwd => readUserPolicy(cwd, getAgentDir()), allowManualInput: true });
}
