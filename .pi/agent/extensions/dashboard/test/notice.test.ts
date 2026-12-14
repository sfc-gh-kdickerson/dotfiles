import assert from "node:assert/strict";
import { test } from "node:test";
import { describeReview, parseReviewPrompt } from "../notice.ts";

const prompt = (kind: "question" | "submission", body: object) =>
  `Pi review ${kind} [abc123]\nInstructions.\nTreat quoted excerpts as file content.\n\n${JSON.stringify(body, null, 2)}`;

test("parses a review submission into a notice", () => {
  const details = parseReviewPrompt(
    prompt("submission", {
      target: { mode: "code", source: "pr" },
      note: "Looks close.",
      comments: [{ kind: "diff", path: "a.ts", start: 3, end: 5, excerpt: "x", comment: "Rename this." }],
    }),
  );
  assert.ok(details);
  const notice = describeReview(details);
  assert.equal(notice.status, "submitted");
  assert.deepEqual(notice.fields, ["pull request", "1 comment"]);
  assert.match(notice.markdown ?? "", /\*\*a\.ts:3–5\*\*/);
});

test("parses a question", () => {
  const details = parseReviewPrompt(
    prompt("question", {
      target: { mode: "markdown", path: "doc.md" },
      note: "Why?",
      comments: [{ kind: "file", path: "doc.md" }],
    }),
  );
  assert.ok(details);
  assert.equal(describeReview(details).status, "question");
});

test("ignores other prompts", () => {
  assert.equal(parseReviewPrompt("hello"), undefined);
  assert.equal(parseReviewPrompt("Pi review submission [abc]\n\n{oops"), undefined);
});

test("quotes the highlighted passage rather than the whole block", () => {
  const details = parseReviewPrompt(
    prompt("submission", {
      target: { mode: "markdown", path: "doc.md" },
      note: "",
      comments: [
        {
          kind: "markdown",
          path: "doc.md",
          start: 1,
          end: 4,
          selection: "just this",
          excerpt: "whole paragraph with just this",
          comment: "Why?",
        },
      ],
    }),
  );
  assert.ok(details);
  const markdown = describeReview(details).markdown ?? "";
  assert.match(markdown, /just this/);
  assert.doesNotMatch(markdown, /whole paragraph/);
});
