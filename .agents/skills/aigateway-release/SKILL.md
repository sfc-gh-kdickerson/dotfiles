---
name: aigateway-release
description: >
  How AI Gateway code (snowflake-eng/cortex) and config (snowflake-eng/aigateway-config)
  reach QA, preprod and prod clusters, and in what order to merge a change. Use whenever
  the user asks how or when an AI Gateway / authadapter / als / telemetry change ships,
  how to enable a new feature or flag in QA/preprod/prod, what order to merge cortex vs
  aigateway-config PRs, what the Jenkins image cut / image-bump bot / promote.yml / GCO promotion
  does, why a change hasn't reached a cluster, or how to hotfix or roll back.
---

# AI Gateway release flow

cortex builds the binary. aigateway-config decides what runs where. Source of truth:
`aigateway-config/.github/workflows/{image-bump,promote,rollback}.yml`,
`aigateway-config/.snowflake/gco.yaml`, `aigateway-config/.agents/skills/*`,
`cortex/corvo/pipelines/release/cut_prod_binary_release_branch.groovy`.
If the repos are checked out in the current project, re-check these before quoting
times; schedules change. Times are America/Los_Angeles, weekdays only.

## Cut the image, then bump the pin

1. **Cortex cut (Jenkins, 10:00 and 13:00):** `cut_binary_release_branch` snapshots
   cortex `master` HEAD into `release-corvo-v<date>_<time>_<sha>` and triggers the
   build of `corvo/app:release-ai-gateway-v…`. A change is included if its merge
   commit is an ancestor of `<sha>` (`git merge-base --is-ancestor <merge-sha> <sha>`).
2. **Image bump (aigateway-config, 10:40 and 13:40):** `image-bump.yml` checks the
   latest regular cut's Jenkins build status, then opens and merges an "Image bump
   release-ai-gateway-v…" PR to `main`. It updates the `telemetry`, `als`,
   `auth_adapter`, and `ingress_als` pins in `config/image_tags.textproto` and
   regenerates overlays. It skips if the build is still pending, the branch head
   moved (`_cp-<sha>` tag), or the pin is already current. A failed build fails the
   workflow. Cherry-pick branches are not candidates. Envoy, SnowIdentity SDS,
   redis-auth, and reflector are pinned by hand. Voltron and CIS are not released
   through this repo.

## Branch = environment

| Tier | Deploys from | Moves when |
| --- | --- | --- |
| QA (qa3, qa6, eastus2k8sqa1, gke-us-east4-dev-qa1) | `main` | every merge (ArgoCD) |
| preprod (8 clusters) | `preprod` | `promote.yml` advances it to the `main` snapshot at 11:00 and 14:00; GCO rolls it out |
| prod-early (~47) | `gco/aigateway/prod-early` | GCO from preprod, 10:15, 16h bake, human approval |
| prod-late | `gco/aigateway/prod-late` | GCO from prod-early, 10:00, 16h bake |

A promotion carries one upstream snapshot. Merge the image bump before the config
that needs it so the config cannot get ahead of the supporting image in a regular
promotion. QA syncs `main` through ArgoCD, including the image pins.

A branch move isn't proof that the rollout finished. For scheduled GCO promotions,
the 16h bake starts at the upstream rule's latest **completed rollout**, not its
branch update. Use `/find-my-commit` to distinguish branch presence from rollout
status.

## Order of merges

- **New flag/behavior that config enables:** merge the cortex PR with the feature off
  by default. Wait for an image-bump PR containing it to merge to `main` (Slack
  "🖼️ AI Gateway image bump merged to main", or `/find-my-commit <pr>` in
  aigateway-config). Confirm the QA authadapter pods are running a tag that contains
  the change, then merge the config PR. Unknown flags can make authadapter refuse to
  start; ext_proc is `failure_mode_allow: false`, so that takes out gateway traffic
  on the cluster.
- **Removing a flag:** remove it from config first. Wait for that config to roll out
  to every affected tier, including prod-late if it uses the flag, then remove the
  flag from cortex.
- **Code only:** merge to cortex `master`; bots do the rest.
- **Config only:** merge to aigateway-config `main`. Edit `config/` or `templates/`, run
  `make overlays`, commit both. Never hand-edit `overlays/`.

## Enabling a feature per tier

Put the flag in `config/cluster_overrides/<cluster>.textproto` for the target clusters,
not in `config/workloads.textproto` (that is fleet-wide, including prod). Existing
practice is qa6 first, then the rest of QA, then preprod.
- QA clusters: `sfc-or-dev-qa-k8s-qa3`, `sfc-or-dev-qa-k8s-qa6`, `eastus2k8sqa1`,
  `gke-us-east4-dev-qa1`.
- Preprod: `eastus2k8sazpreprod{2,3,4}a1`, `gke-us-east4-preprod-{1,2}`,
  `sfc-preprod-k8s-preprod{6,8}-1`, `sfc-preprod-k8s-preprod9`.

Overrides take effect when the target cluster rolls out the new config. For preprod,
merge to `main` before 11:00 for the morning promotion or before 14:00 for the afternoon
one. For prod, check the rollout of the target cluster's GCO tier.

## Best-case timing

| Monday change | QA can sync | Preprod promotion |
| --- | --- | --- |
| Cortex PR in the 10:00 cut | After the 10:40 image-bump run merges | Mon 11:00 |
| Cortex PR in the 13:00 cut | After the 13:40 image-bump run merges | Mon 14:00 |
| Config PR merged before 11:00 | After merge to `main` | Mon 11:00 |
| Config PR merged between the two promotions | After merge to `main` | Mon 14:00 |

Both Monday slots can reach prod-early Tuesday at 10:15 and prod-late Wednesday at
10:00 if the upstream rollouts complete in time for each bake and prod-early is
approved. Missing the morning cut can still leave the afternoon slot. Missing both
pushes the change to a later cut. These times are windows, not rollout completion
estimates.

## Urgent paths

- **Config hotfix:** merge to `main`, then `go run ./cmd/cherrypick cherry-pick config
  --pr N --to prod-late --dry-run` (cumulative: preprod → prod-early → prod-late).
  `--hotfix` deploys all clusters in one wave with no canary; only if intended. Or run
  `promote.yml` manually (team `cortex-ai-gateway-eng`). Manual prod runs require
  `expected_sha` for the upstream branch tip, and their 16h soak check uses the last
  write to that branch. Bypassing it requires `soak_override` and `override_reason`.
- **cortex hotfix:** run the Jenkins cut with `BASE_BRANCH=release-corvo-v…` to get a
  `-cp-` branch and image. The bot skips these, so open the `image_tags.textproto` PR
  yourself, then cherry-pick to tiers. (Inferred from the bot's skip rules; no written
  runbook found.)
- **Rollback:** `rollback.yml`, dry-run first, `last-promotion` or `explicit` to a
  `release_<tier>_…_promo` branch. Break-glass for prod; pause the rule's
  `trigger.promotion` first. Triage with `/triage-release-failure <flight-control-url>`.
  Reverting a config PR on `main` fixes QA within minutes.

## PR gates

- cortex PRs touching `aigateway/`: `aigateway-smoketest` (Jenkins builds your image and
  runs aigateway-config `make smoketests`), plus normal CI.
- aigateway-config PRs: smoketests, envoytests, go-tests, diffchecker, semgrep, prlint,
  gco-validate (when `.snowflake/gco.yaml` changes). In go-tests,
  `TestRunRendersRepoFixtures` compares committed overlays to a fresh render.
  `diffchecker` posts the rendered diff for review.

## Where to look

`#corvo-release-ops` (cut + e2e), release checkpoints webhook channel (image bump
merged/skipped/failed, 🍒 cherry-picks, 09:30 skip warning), `#ai-gateway-releases`
(GCO per-rule status), Flight Control, go/aig-proberdash. `/find-my-commit <pr>` in
aigateway-config traces a PR (cortex or config) to each stage;
`/validate-prod-promotion` before approving prod-early.
