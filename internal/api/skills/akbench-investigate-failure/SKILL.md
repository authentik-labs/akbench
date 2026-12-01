---
name: akbench-investigate-failure
description: Find out why an authentik-bench test run failed, a deployment is stuck or unhealthy, or a burn test stopped, and propose fixes. Use for failed TestRuns, deployments stuck Reconciling, Postgres disk full, firing alerts, or "why did this test break".
---

# Investigate a failure

Read `references/metrics.md` before writing any PromQL.

## 1. Establish the state

- `get_test_run` (Quick) or `get_test_case` (Burn): phase, conditions,
  start and completion times, and the k6 summary.
- Find the target deployments and `get_deployment` each. Conditions tell you
  which layer is broken: `PostgresReady`, `HelmReleaseReady`,
  `BlueprintApplied`, `DeploymentReady`, `PostgresStorageExhausted`
  (reasons `AtMaxStorageSize`, `PostgresStorageFull`, `GrowFailed`,
  `HardLimit`).
- `get_events` for the run, the test case and every deployment. Events
  carry the first error and when it happened. `list_alerts` shows what is
  firing now and which clusters' alerting can't be trusted.

## 2. Follow the first failure, not the last

A stuck deployment usually has a chain of failures, e.g. disk full →
fixtures blueprint Job hits its backoff limit → deployment stuck
Reconciling → burn can't restart. Order the events by time and explain the
earliest one.

## 3. Common causes and how to confirm them

| Symptom | Confirm with |
|---|---|
| Postgres disk full / at max size | `pg_database_size_bytes` over days for growth rate; `tup_inserted` vs `tup_deleted`; Loki event counts by action to find what writes |
| Pods crash or restart | `kube_pod_container_status_restarts_total`, OOM in `kube_pod_container_status_last_terminated_reason`; `grafana_query_loki_logs` for the pod's last lines |
| k6 errors or failed checks | `compare_tests` failed-request and checks ratios; `get_log_breakdown` for authentik errors in the same window |
| Run never started | the run's and test case's events; the deployment's conditions; runner placement in `list_workload_clusters` |

For growth problems, measure the rate (GB/day) and project when a limit is
reached for every deployment with the same pattern, not only the one that
broke.

## 4. Propose fixes

Give options with trade-offs, ordered by how directly they remove the
cause:

1. A fix in akbench's rendering or config (name the file if you can see the
   repo, e.g. env vars in `internal/render/helmrelease.go`).
2. A product fix in authentik, if the bench exposed real product behavior
   that a customer would also hit.
3. Recovery for what's already broken. Changing retention doesn't free rows
   already written, and Postgres can't vacuum a full disk, so recreating the
   deployment is often simplest.

Say which option you recommend and what you'd need to know first, such as
free space on the storage pool. The tools are read-only: don't claim to
have changed anything, and ask before suggesting someone else do it.
