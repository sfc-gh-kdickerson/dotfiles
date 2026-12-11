---
name: aigateway
description: >-
  Orient and investigate Snowflake's Cortex AI Gateway across service code and
  Kubernetes config. Use for gateway onboarding, request routing and authadapter,
  Envoy and SnowIdentity, config ownership and rendering, local testing, or
  diagnosing gateway traffic and telemetry. For release cadence, promotions,
  hotfixes, or rollbacks, use aigateway-release.
---

# AI Gateway

Start with the question, then open the relevant source or visualization below.
Check the source revision you're discussing and use the target cluster for deployed
behavior. If a repo isn't checked out, read it on GitHub or use the `sourcegraph` skill.

## Request path

```mermaid
flowchart LR
  C[Client] --> T[T1] --> E[AI Gateway Envoy]
  E -->|ext_proc| A[authadapter]
  A -->|resolvegateway| G[Global Services]
  A -.->|ADS: routes and clusters| E
  S[SnowIdentity sidecar] -.->|SDS: mTLS material| E
  E --> I[Voltron or CIS: inference]
  E --> N[Natoma: MCP]
```

Envoy handles connections and proxies the request. **ADS** is the stream for
Envoy's xDS route and cluster configuration. **SDS** supplies workload certificates
and trust material for mTLS. **`ext_proc`** is a separate per-request call to
authadapter, which uses GS's gateway resolution for authorization and request
metadata. Not every route follows the same path; check the route table and the
target cluster's configuration before assuming an upstream or a GS call.

## Where to look first

| Question | Source or next check |
| --- | --- |
| What owns the request decision? | [Cortex gateway README](https://github.com/snowflake-eng/cortex/tree/master/aigateway), then `cortex/aigateway/authadapter/extproc.go` (request processing), `gsresolve.go` (GS call), `routeconfig.go` and `snapshot.go` (route and cluster config). Inference backends live under `cortex/corvo/voltron/` and `cortex/corvo/cortexinference/`. |
| How does Envoy get its config and identity? | `aigateway-config/templates/envoy/envoy-config.yaml.tmpl` for listeners, filters, ADS and SDS; `templates/envoy/deployment.yaml.tmpl` for sidecars, mounts and startup args. Check bootstrap settings, xDS resources and TLS material separately. |
| Where do I change a setting? | [aigateway-config README](https://github.com/snowflake-eng/aigateway-config), then `config/` for values, `config/cluster_overrides/` for cluster-specific changes, and `templates/` for manifest structure. `cmd/overlaymgr` renders `overlays/`; don't edit generated overlays. Argo CD Application definitions are in [`k8sc-platform`](https://github.com/snowflake-eng/k8sc-platform), not in aigateway-config. |
| Why isn't config taking effect? | First identify the source: rendered Kubernetes config, xDS, or authadapter runtime config served by config-server (see `cortex/aigateway/authadapter/cmd.go`). For Kubernetes config, compare the rendered overlay, the Argo CD Application's revision/path, and what the running pod uses (image, args, mounted config). Don't infer a reload from a ConfigMap update: check how the process reads it. |
| What's the smallest useful test? | In cortex, test the affected package, e.g. `go test ./aigateway/authadapter/...`. In aigateway-config, `make diff` previews the render, `make overlays` regenerates files, and `make validate` checks the overlays with Kustomize. Use `make envoytests` for filter/routing behavior and `make smoketests` for Kubernetes wiring. Check the repo README for Docker, k3d, and image prerequisites. |
| Where did a 403 or 503 come from? | Start with the request ID, time window, cluster and endpoint. Use Envoy access log `response_code_details`, `response_flags`, and `upstream_cluster` to narrow it to the edge, authadapter/GS, or upstream. Confirm with logs or traces from that hop; the HTTP code alone isn't enough. |
| Where are the metrics or traces? | Start with the AI Gateway Traffic dashboard in Grafana or `go/aig-proberdash` for synthetic probes. `cortex/aigateway/ingress/als/` turns gateway Envoy logs into edge metrics. For customer inference spans on the Voltron path, follow Voltron Envoy logs through `cortex/aigateway/telemetry/als/` to `cortex/aigateway/telemetry/service/`. Keep those customer spans separate from internal service traces. For a CIS trace, read `cortex/.cortex/skills/cis-trace-correlation/SKILL.md`. |
| Did a PR ship, or why is a rollout stuck? | Use `aigateway-release` for release mechanics. In `aigateway-config/.agents/skills/`, use `find-my-commit` for a PR, `triage-release-failure` for a failed rollout, or `validate-prod-promotion` for health checks before promoting. |

## Visual deep dives

These are local learning references from the snowbox checkout, not evidence of
what is deployed today. If the checkout is unavailable, use the sources above.

| Question | Open |
| --- | --- |
| What happens to a request end to end? | [Request Path](/home/repo/snowbox-kdickerson/visualizations/ai-gateway-request-path.html) |
| How does Envoy get certificates and use them? | [Envoy and SnowIdentity](/home/repo/snowbox-kdickerson/visualizations/ai-gateway-envoy-and-snowidentity.html) |
| How do textproto and templates turn into cluster config? | [Config Repo and Topology](/home/repo/snowbox-kdickerson/visualizations/ai-gateway-config-repo-and-topology.html) |
| How does a merge reach QA and prod? | [Release Flow](/home/repo/snowbox-kdickerson/visualizations/ai-gateway-release-flow.html) |
| What can I run locally, and what fails how? | [Dev Loop and Failure Modes](/home/repo/snowbox-kdickerson/visualizations/ai-gateway-dev-loop-and-failure-modes.html) |
| What do these dashboards and signals mean? | [Production Concepts](/home/repo/snowbox-kdickerson/visualizations/ai-gateway-production-concepts.html) |
| Which telemetry path carries the signal I'm looking for? | [Observability](/home/repo/snowbox-kdickerson/visualizations/ai-gateway-observability.html) |
