---
name: akbench-compare
description: Compare authentik performance between builds, PRs, deployments or test runs in authentik-bench, and say whether a change made things faster or slower and why. Use when asked whether a PR or version regressed or improved, to compare head vs main, or before vs after.
---

# Compare performance

Read `references/metrics.md` before writing any PromQL.

## 1. Find what to compare

- PR or build comparisons are usually one TestCase driving two targets
  (head and main), or a parent TestCase whose `status.children` each drive
  one deployment per variant. Use `get_test_case` on the name you were
  given. Avoid `list_test_cases` unless you have to discover names.
- Quick TestCases: `list_test_runs` with `testCase`, then pick runs that
  succeeded. Burn TestCases have no runs. Compare over a time window instead.

## 2. Headline numbers

- **Individual runs** (before/after, or the same test on two builds):
  `compare_runs` with the baseline first. Each run is summarized over its
  own window and target, and the result renders as a delta table plus an
  overlay chart.
- **Targets of one test, or several tests at once**: `compare_tests`. For a
  burn, set `window` to a span where both targets ran steady (30m–1h). Set
  `time` to compare a past window. Add `cost: true` for CPU seconds per
  passed transaction. That's only meaningful while this test is the
  deployment's only load.
- Check `errors` in the result, and the failed-request and checks ratios,
  before trusting throughput. A faster build that fails more requests isn't
  faster.

## 3. Is the difference real?

- Look at the shape with `get_metric_series` (k6) and `get_resource_usage`
  (CPU/memory per target), not only the summary. Ramp-up, a restart or one
  bad minute can move a 5m summary.
- Compare over equal windows on the same side of known shifts. For burns,
  that means not across `burn start + 24h` (see the reference).
- Treat differences under ~5% on throughput or p95 as noise unless they
  hold over several windows or runs.

## 4. Explain it

For the metric that differs, find where the time or CPU goes on each target:

- `get_trace_breakdown`: which stage or endpoint got slower.
- `get_profile_breakdown` (`component: server`, then `worker`): which
  functions use more CPU.
- `get_log_breakdown`: new warnings or errors.
- Worker differences: task rate and time by `actor_name` (reference).

Map hot functions or spans to the code the change touched when the repo is
available.

## 5. Report

Lead with the verdict: faster, slower or no measurable change, by how much,
and on which metric. Then give the evidence: the table, the window used, and
the cause if found. List what you couldn't measure. Don't let one sample
stand as evidence. Never create, change or run anything in akbench; the
tools are read-only.
