import { textOf } from "../lib/text.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerTranscriptDecoration } from "../native-transcript/insertion.ts";
import { createTranscriptNoticeRenderer } from "../quiet-transcript/api.ts";
import { describeReview, parseReviewPrompt, type ReviewDetails } from "./notice.ts";

const reviewMessageType = "review:message";

/** Draw the dashboard's prompt as a notice. The model still receives the original text. */
export function mountReviewTranscript(pi: ExtensionAPI): () => void {
  pi.registerMessageRenderer<ReviewDetails>(
    reviewMessageType,
    createTranscriptNoticeRenderer("review", ({ details }) => details && describeReview(details)),
  );
  return registerTranscriptDecoration("review", ({ message, displayMessage }) => {
    if (message.role !== "user" || displayMessage.role !== "user") return;
    const text = textOf(message.content);
    const details = parseReviewPrompt(text);
    if (!details) return;
    return {
      displayMessage: {
        role: "custom",
        customType: reviewMessageType,
        content: text,
        display: true,
        details,
        timestamp: message.timestamp,
      },
    };
  });
}
