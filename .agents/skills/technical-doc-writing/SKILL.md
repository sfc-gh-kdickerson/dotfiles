---
name: technical-doc-writing
description: >
  Write and review structured engineering documents: design docs, RFCs,
  one-pagers, technical specs, architecture decision records (ADRs), decision
  logs, analyses, roadmaps, and postmortems. Covers choosing the format,
  structuring the argument so a reader can decide or act, and reviewing a
  draft for gaps that get docs sent back. Use whenever the user is drafting,
  outlining, structuring, tightening, or reviewing an internal engineering
  decision or design document, including phrasings like "write a design doc",
  "draft an RFC", "turn this into a one-pager", "spec out the implementation",
  "write a decision log", "write up an analysis", "draft a roadmap", "write an
  ADR", "write up the postmortem", "review my design doc", or "does this doc
  make sense", even when they don't name the format. Prefers tables, diagrams,
  code blocks, and worked examples over prose walls. Don't table leftover
  sentences. Not for API reference, READMEs, tutorials, end-user docs, or
  general prose humanizing (use natural-writing).
user_invocable: true
arguments:
  - name: target
    description: "Optional: a topic to write about, a path to a draft to revise or review, or a short description of the doc. If omitted, use whatever doc is in play."
    required: false
---

# Technical doc writing

A technical doc exists to move a decision or an implementation forward in someone else's head. The reader has a job — approve it, build it, or remember later why it was built this way — and the document either lets them do that job fast or wastes their time. Length is not the goal. A reader who can decide after one page beats a reader still confused after ten.

## Principles

These come before everything else in this skill. When a rule below seems to conflict with one of them, the principle wins.

- **Inform concisely.** Nobody likes reading reams of material. Say what the reader needs and stop there. If a shorter version keeps the same information, ship the shorter version.
- **Always add value.** Every section, sentence, table, and diagram has to tell the reader something they didn't know or couldn't infer. Restating, recapping, and background the reader already has all fail this test. Cut them.
- **Don't flood people.** Pick what matters for the reader's job and leave the rest out, or link to it. A complete investigation log is not a doc. Ten review comments of equal weight hide the two that matter. Lead with the few things that change the decision.

Most weak engineering docs fail the same few ways: they open with the solution before the reader knows the problem, they never say what's out of scope, they present one option as if no others existed, and they hedge where they should commit. This skill is about avoiding those, in whatever format fits.

## Step 1 — Decide what you're writing, and for whom

Before drafting, pin down three things. They change the shape of everything after.

- **Reader and their job.** A staff engineer approving an approach, a teammate who'll implement it, and a maintainer reading it cold in six months each need something different. Write for the primary one.
- **The decision or action the doc must produce.** "Get sign-off on using X." "Let someone build Y without asking me questions." "Record why we chose Z so we stop relitigating it." If you can't name it in a sentence, you're not ready to draft.
- **The format.** Pick by purpose, not by habit:

| Format | Use it when the job is… | Reference |
|---|---|---|
| **One-pager** | Align, or get a quick yes/no on a direction | `references/one-pager.md` |
| **Design doc / RFC** | Propose a non-trivial technical approach and invite review | `references/design-doc.md` |
| **Implementation / tech spec** | Tell someone exactly how to build an already-agreed approach | `references/implementation-spec.md` |
| **ADR** | Record one decision and its rationale, durably | `references/adr-postmortem.md` |
| **Decision log** | Capture related decisions, rationale, and pending items from a discussion or review | `references/adr-postmortem.md` |
| **Analysis / investigation** | Answer a question from evidence, including benchmarks and gap analyses | `references/analysis-and-plans.md` |
| **Roadmap / plan** | Sequence and track delivery toward a goal | `references/analysis-and-plans.md` |
| **Postmortem** | Explain an incident: what happened, why, what changes | `references/adr-postmortem.md` |

Read the matching reference file for the skeleton and section-by-section guidance. If two formats seem to fit, you usually want the lighter one first — a one-pager to align, then a design doc once the direction holds.

For mixed docs, pick the dominant reader task; other jobs become sections or linked docs. Proposed versus decided is status, not a separate format.

If the reader or the decision is genuinely unclear and would change how you write, ask the user one specific question instead of guessing and falling back on generic doc-voice.

## Orientation and status

- **State purpose and scope near the title.** One line on what this doc is for and what it does not cover.
- **Lead with the answer, if there is one.** Give the problem and recommendation or conclusion in a short opening summary. Otherwise lead with the question and what will settle it. A decision log needs an outcome index, not a second introduction.
- **Keep status true and visible.** Use the actual state, such as Draft, In review, Decided, Superseded, or Stalled. Record who agreed and when for settled decisions. Mark a superseded or stalled section both there and at the top of the doc; link its replacement if one exists. Move retained dead branches to a labeled appendix. Do not silently turn a recommendation into an approved decision.

## The spine most of these share

The formats differ, but the load-bearing structure underneath most of them is the same, and each part earns its place:

1. **Problem / context first.** Establish the problem before the detailed solution; the opening summary can pair the problem with the answer. A reader who doesn't understand the problem can't evaluate the answer — they'll just pattern-match on whether it looks familiar.
2. **Goals and non-goals.** Non-goals do the most work per line in the whole doc: they stop reviewers from dragging in scope you deliberately cut, and they tell the implementer where to stop.
3. **The proposal.** The actual answer, concrete enough to act on. Show it — diagram, table, code — where a paragraph would only describe it.
4. **Alternatives considered.** This is what separates a design doc from a sales pitch. Showing the options you rejected, and why, proves you did the work and preempts the reviewer's first question: "why not X?" Include the null, smaller, or incremental option when it is a live contender. Strawmen fool no one; use real alternatives with real tradeoffs.
5. **Drawbacks, risks, and tradeoffs.** Answer the blunt question the strongest RFC processes bake in as a required section — "why should we *not* do this?" — then cover what could go wrong and what you're giving up. Naming a weakness yourself buys more trust than hiding it costs you.
6. **Rollout / sequencing** (for anything that ships): how it lands safely, in what order, behind what flag, with what backout.
7. **Open questions.** Surface what you haven't resolved, what evidence or next step would resolve each question, and an owner if there is one. Hiding an open question doesn't close it; it just relocates it to a review comment, where it's more expensive.

A one-pager compresses several of these to a line each; an implementation spec expands 3 and 6 and compares only live local choices, linking to settled decisions. Analyses and plans have different skeletons; do not force them into the proposal spine. The reference files say which parts matter for each.

## Writing it well

Reviewers judge a doc partly on whether it reads like someone who knew what they were saying wrote it. A few habits carry most of that, tuned for technical docs specifically.

### Show, don't tell

A blob of text that *describes* a comparison, a flow, an interface, or a before/after is usually the wrong medium. Tables, diagrams, code blocks, and worked examples carry more information per line and are easier to parse. Write the artifact first. Keep the prose as the caption: what to notice, not a restatement of what's already on the page.

If a section is a comparison, mapping, flow, interface, or before/after, pick that medium. Then add only the sentences the artifact doesn't already say. Don't force a table onto a claim that is one sentence.

| If the section is… | Prefer |
|---|---|
| Options / tradeoffs | Table (option × criterion). One "why this one" sentence after. |
| Architecture or data/control flow | Diagram. Sequence for ordered hops; boxes-and-arrows for components. |
| Interface, schema, config, error, command | Fenced code or typed signature, verbatim. |
| Before vs after, current vs proposed | Two labeled blocks or a two-column table. |
| Timeline (rollout, incident) | Timestamped table, not a narrative. |
| Mapping (case → behavior, flag → effect, component → change) | Table. |
| Worked example | Input → output (or request → trace), not a description of what would happen. |

**Don't** narrate the comparison:

> Redis is fast but we lose the queue on process restart. Postgres is durable and we already run it, but publish latency is higher. SQS would work but adds a cloud dependency we don't have today.

**Do** put it where the eye can scan it:

| Option | Durable | Ops | Why not |
|---|---|---|---|
| Redis | No | We run it | Lost queue on restart |
| Postgres | Yes | We run it | **This proposal** — latency we can live with |
| SQS | Yes | New vendor | Cloud dependency we don't have |

A diagram that restates the paragraph, a table with one row, or pseudocode where the real signature exists is decoration. The test: could a reader skip the surrounding prose and still get the claim?

Tables are great but table exhaustion is a real thing. They earn their keep when the eye has to line things up — option × criterion, case → behavior, flag → effect. They stop earning it when every leftover fact becomes a two-column grid, or when three tables sit in a row because the leftover sentences had nowhere else to go. A reader who just scanned three tables will skip the fourth.

Leave a sentence when the claim is one fact, a caveat, or a caption. Don't split one idea across adjacent tables, and don't table a list of notes that have nothing in common except that they used to be prose. A two-row "Notes" table is a paragraph wearing a grid.

Prose still does the work a picture can't: the decision, the why, the caveat, the recommendation. Problem statements stay in sentences. Don't diagram a one-liner. Don't table one either.

In Markdown, Mermaid is fine when the destination reliably renders it. For a substantive figure headed to a destination that doesn't render Mermaid, especially Google Docs or Confluence, make an editable standalone HTML visualization beside the document (inline SVG is fine), render it to a PNG, and embed that PNG with a Markdown image link and meaningful alt text. Inspect the figure at the document's rendered width. Don't create visuals for decoration or simple flows.

A one-pager still follows this, at smaller scale: a three-row alternatives table beats three paragraphs; a full architecture diagram belongs in the design doc.

### Sentence-level habits

- **Cut throat-clearing and hedging.** Delete the "In today's landscape…" windup and the "it could perhaps be argued that this may…" qualifiers. Commit to the claim or drop it. Confidence isn't a tell; it's the absence of waffling.
- **Break the symmetry.** The tidy intro → three balanced bullets → recap-that-restates-the-intro shape is a machine default. Let sections run to unequal lengths. End on your last real point, not a summary of points the reader just read.
- **Drop inflated vocabulary.** delve, leverage (as a verb), robust, seamless, crucial, pivotal, myriad, underscore, foster, showcase. When a plainer word exists, use it — "use" over "leverage," "important" over "crucial."
- **Watch the em dash and the rule-of-three.** Both pour out of AI drafts. A comma or period usually does the em dash's job; "fast, reliable, and scalable" triads are reflexive — vary them or cut one.
- **Be concrete.** Numbers, real component names, actual tradeoffs. "p99 dropped from 420ms to 90ms" beats "significantly improved performance." Concreteness of content; show-don't-tell is concreteness of *form*.

**The technical exception — read this before applying the list above.** General prose advice says strip inline code tokens, exact flags, and ALL_CAPS constants out of sentences. In a technical doc that inverts: the literal `NUM_WORKERS`, the exact error string, the specific version, the precise number **are the content**, and a reader will search for them. Keep them verbatim and exact. Prefer a fenced block over a sentence stuffed with backticks — that's the show-don't-tell form of the same rule. Precision beats rhythm here. The test is whether the reader needs the exact string or just the idea behind it — in design and implementation docs, far more often the exact string.

For a deeper pass on prose that still reads like a model wrote it, the **natural-writing** skill (if installed) covers the full set of tells. Use it as a finishing pass, and apply the technical exception above on top of it.

## Reviewing a doc

Whether you're reviewing your own draft before sharing it or someone else's for feedback, read it three times as three different people, skipping lenses that don't apply. An investigation need not be implementation-ready; a roadmap need not re-argue the design.

- **The approver.** Can they reach a yes or no from this, and say why? If the doc doesn't surface a clear decision and the information needed to make it, it isn't ready.
- **The implementer.** Could they build this without a follow-up meeting? Where would they get stuck or have to guess — including reconstructing a flow or an interface from prose?
- **The maintainer in six months.** Will they understand *why*, not just what? Rationale is the part that rots first and matters most later.

Then run the checklist:

- Does the opening establish the problem and state the answer, or the question and what will settle it?
- Is the motivation convincing to someone who didn't already want this?
- Are non-goals stated explicitly?
- For a live choice, are the alternatives real, with honest reasons for rejection — or strawmen? Is a null, smaller, or incremental option addressed when it is a contender?
- Does the doc own its drawbacks, or read as one-sided advocacy?
- Is every claim falsifiable? "This will scale" is not; "handles 10k rps at p99 < 100ms on one node" is.
- Are open questions surfaced, or conspicuously absent?
- Could you cut 20% without losing information? Length without decisions is a smell.
- Does every section add something the reader didn't already have? Is the doc, or the review, flooding the reader with material they don't need for their job?
- Is a comparison, flow, interface, mapping, or timeline still a paragraph? If it could be a table, diagram, code block, or before/after, that's the gap.
- Did the medium pass overshoot into table exhaustion — stacked tables, a "notes" grid of leftovers, two-row tables that were sentences? Merge, or put the leftovers back in prose.

The first three checks — convincing motivation, correct grasp of the design's impact, and candor about drawbacks and alternatives — are the exact three signals the Rust RFC process uses to separate strong proposals from weak ones. A doc that misses them gets received badly no matter how polished the prose.

When you find a problem, name the specific gap and where, not a vague "add more detail." "No non-goals — a reviewer will ask whether this covers streaming, so say if it doesn't" is actionable. "Needs work" is not.

### If you're the reviewer, not the author

Review itself fails in predictable ways (Squarespace's engineering team named these): reviewers unsure what they're even supposed to evaluate, authors buried under an undifferentiated pile of comments, approvers going *silent* instead of giving a clear signal, and no agreed point at which review is "done." Counter them directly — say which dimension you're reviewing (correctness? scope? naming?), and when you're satisfied, say yes out loud. A "yes, if" — approve with your conditions attached — unblocks the author instead of making them wait for another round, and reads as collaboration rather than gatekeeping.

## Working mode

- **Fresh draft:** confirm reader + decision + format, pull the reference skeleton, and write toward the decision. For each section, pick the medium (table / diagram / code / prose) before writing the paragraph. Default to Markdown unless the user names a medium.
- **Revising a draft** (the target is a path or pasted text): read once for structure, once for medium, once for prose. Fix structure before medium, medium before wording — a beautifully worded paragraph that should have been a table still gets sent back; so does a section that's four tables of leftover notes. Preserve the author's meaning and any hard constraints (length caps, required sections). You're changing how it lands, not what it claims.
- **Reviewing without rewriting:** deliver the three-reader read plus checklist findings as specific, located notes the author can act on.

## Sources

The structure and review heuristics here are grounded in primary sources — the Rust RFC template and process, Michael Nygard's ADR post and MADR, and the Google SRE book and workbook on postmortems — plus one named single-company practice (Squarespace). Full list with links, and honest notes on what *isn't* yet verified (one-pagers, Google and Amazon specifics), in `references/sources.md`.
