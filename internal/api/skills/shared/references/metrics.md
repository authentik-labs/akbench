# akbench data sources

## Finding things

- `list_test_cases` returns every TestCase with its full spec and is often
  too large for a client to accept. Prefer `get_test_case` when you know
  the name, or `list_test_runs` with `testCase` set. Only list everything when
  you have to discover names.
- A TestCase's name is the k6 `testid`. Its targets are AuthentikDeployments,
  and each deployment's `spec.namespace` is the namespace its authentik,
  Postgres and worker pods run in on the workload cluster. Workload-cluster
  metrics are labeled by that `namespace`, not by testid. Get it from
  `get_deployment`. It often has a shared prefix, e.g. `pr-27278-head-login`
  and `pr-27278-main-login`, so `namespace=~"pr-27278-.*"` covers both
  targets.
- `list_workload_clusters` names the clusters the `grafana_*` tools take as
  `cluster`. The datasource UIDs are fixed: `prometheus`, `loki`, `tempo`,
  `pyroscope`.

## Which Prometheus

- `query_prometheus`, `compare_tests`, `compare_runs`, `get_metric_series`
  read k6 metrics (labels `testid`, `target`) through akbench. If
  `query_prometheus` answers `no Prometheus configured (HTTP 503)`, there is
  no management-cluster Prometheus. Use `grafana_query_prometheus` with the
  deployment's cluster instead: it holds the k6 metrics too.
- Everything authentik, Postgres and Kubernetes emits is only in the workload
  cluster's Prometheus: use `grafana_query_prometheus`.

## Keeping results small

- Never run a bare selector like `{__name__=~"pg_.*"}`. It returns every
  series and blows the result limit. To see what exists, use
  `grafana_list_prometheus_metric_names` with a `regex`, or
  `count by (__name__) ({__name__=~"pg_.*", namespace="<ns>"})`.
- Aggregate with `sum by (...)` and `topk(...)` before looking at raw series.
  For range queries, use a step of about the range divided by 100.

## Useful metrics (workload cluster)

| Question | Metric / query |
|---|---|
| Worker task rate by task | `sum by (namespace, actor_name) (rate(authentik_tasks_total{namespace=~"<ns>"}[10m]))` |
| Worker time per task | `increase(authentik_tasks_duration_milliseconds_sum[1h]) / increase(authentik_tasks_duration_milliseconds_count[1h])` by `actor_name` |
| Task errors / backlog | `authentik_tasks_errors_total`, `authentik_tasks_queued`, `authentik_tasks_in_progress` |
| Database size | `pg_database_size_bytes{namespace=~"<ns>"}` |
| Row churn | `rate(pg_stat_database_tup_inserted{datname="authentik"}[1h])`, same for `tup_deleted` |
| Volume usage | `kubelet_volume_stats_used_bytes` / `kubelet_volume_stats_capacity_bytes` by `persistentvolumeclaim` |
| k6 load | `sum by (target) (rate(k6_http_reqs_total{testid="<id>"}[5m]))`, `k6_iterations_total` |

The Postgres exporter has no per-table stats (`pg_stat_user_tables_*` is
absent). Don't claim a table's size or index usage from metrics. Say it's
inferred.

## Logs (Loki)

- Audit events by action:
  `sum by (action) (count_over_time({namespace="<ns>"} |= "Created Event" | json | __error__="" [1h]))`
- Warnings and errors per logger: `get_log_breakdown` first. Use
  `grafana_query_loki_patterns` or `grafana_query_loki_logs` for detail.

## Burn-test time traps

- Login sessions expire 24h after creation (`SESSION_COOKIE_AGE`). From 24h
  after a burn starts, each login also costs one
  `authentik.outposts.tasks.outpost_session_end` task, and the worker task
  rate roughly doubles. Never compare windows on opposite sides of
  `burn start + 24h`.
- Events are kept 365 days and tasks 30 days by default. A long burn's
  database grows without bound: M2M token requests write one `login` event
  plus one `event_trigger_dispatch` task each.
- Burn TestCases have no TestRuns. Their history is only in Prometheus, from
  `status.deployments[].burningSince` onward.
