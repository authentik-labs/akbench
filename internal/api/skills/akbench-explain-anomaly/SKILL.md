---
name: akbench-explain-anomaly
description: Explain a spike, drop or drift in an authentik-bench metric (worker tasks, CPU, latency, throughput, database size) during a test. Use when asked why a graph jumped, why the worker suddenly does more, or why latency crept up during a burn.
---

# Explain an anomaly

Read `references/metrics.md` before writing any PromQL.

## 1. Pin it down

- `get_test_case` for the test's targets and profile. For a burn, find
  `status.deployments[].burningSince`, because the burn's start matters.
- Get each target's `spec.namespace` (`get_deployment`) and its cluster.
- Plot the metric over a range that starts well before the change
  (`get_metric_series`, `get_resource_usage`, or `grafana_query_prometheus`
  with a range query). Write down exactly when it changed and by how much
  (e.g. 2.6/s → 5.3/s at 13:00–13:30 UTC).

## 2. Rule out the obvious

- **Is there a control?** If the test has several targets, check whether
  all of them changed at the same time. If the baseline (main) moved too,
  the code under test isn't the cause.
- **Did the load change?** Compare k6 throughput (`http_reqs`,
  `iterations`) across the jump. If it's flat, the extra work comes from
  inside authentik.
- **Did something restart or redeploy?** Check `get_events` on the
  deployments and `kube_pod_container_status_restarts_total`.

## 3. Break it down

Split the metric by the label that names the work, before and after the
change:

- Worker tasks: `actor_name` (and `queue_name`). Usually one task type
  explains almost all of the delta.
- CPU: `get_profile_breakdown` for server and worker. Compare the top
  functions before and after with a `window` ending on each side.
- Latency: `get_trace_breakdown` for the stage or endpoint that slowed;
  `grafana_query_tempo_metrics` for its trend.
- Database: `pg_database_size_bytes`, insert vs delete rates; Loki event
  counts by `action`.

## 4. Check time-based causes

Line the change up against the burn start. A change exactly 24h after it
points to session expiry (`outpost_session_end`). Changes at fixed
intervals point to scheduled cleanup tasks. If you can read the authentik
source, follow the task or signal back to what triggers it (e.g. a
`pre_delete` handler firing once per expired row) and check that the
mechanism predicts the measured rate.

## 5. Report

State the cause in one sentence, then the evidence: the timing, the control
target, flat load, and the breakdown that accounts for the delta. Then say
what it means for the benchmark, such as which windows aren't comparable,
and give any product improvement it suggests. Name loose ends you didn't
chase.
