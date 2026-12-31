import { api } from "../api";
import { Icon } from "../components/Icon";
import { MetricsChart, ResourceCharts } from "../components/MetricsChart";
import { QueryErrors } from "../components/QueryErrors";
import { RestartsWarning } from "../components/Restarts";
import { Alert, Empty, Loading, Page, Section, TimeRangeSelect } from "../components/ui";
import {
    earliestBurnStart,
    formatMetricValue,
    metricsAnchorFromRuns,
    parseTimeRange,
    timeRangeSeconds,
} from "../format";
import { CompareResponse, isParent } from "../types";
import { useResource } from "../useResource";

// Side-by-side comparison of test cases: an instant-query summary table
// (/metrics/compare) and one chart per metric over time (/metrics/range).
// The metric list comes from the backend's response, never a local copy.
import { useMemo } from "react";
import { useSearchParams } from "react-router";

const SUMMARY_WINDOWS = ["1m", "5m", "15m", "1h"];
const DEFAULT_SUMMARY_WINDOW = "5m";
const DEFAULT_RANGE = "15m";

/**
 * resultKey/ResultLabel identify and label one compare row - a (testid,
 * target) pair, since a multi-deployment TestCase now produces more than one
 * row per testid. The label only names the target if the testid
 * has more than one row in this response, same disambiguation the charts use.
 */
function resultKey(r: CompareResponse["results"][number]): string {
    return `${r.testid}::${r.target}`;
}
function ResultLabel({
    result: r,
    results,
}: {
    result: CompareResponse["results"][number];
    results: CompareResponse["results"];
}) {
    return results.filter((other) => other.testid === r.testid).length > 1 ? (
        <>
            <div className="muted">{r.testid}</div>
            {r.target}
        </>
    ) : (
        r.testid
    );
}

/**
 * best is how a metric's best value reads, honouring its direction, so rows
 * that read the same share the win. None when every row reads the same.
 */
function best(
    results: CompareResponse["results"],
    metric: { key: string; unit: string; better: string },
): string | undefined {
    const values = results.map((r) => r.values[metric.key]).filter((v) => v !== undefined);
    if (new Set(values.map((v) => formatMetricValue(v, metric.unit))).size < 2) {
        return undefined;
    }
    return formatMetricValue(
        metric.better === "lower" ? Math.min(...values) : Math.max(...values),
        metric.unit,
    );
}

export function ComparePage() {
    // A parent has no metrics of its own - its children do.
    const testCases = useResource(
        () => api.testCases().then((all) => all.filter((tc) => !isParent(tc))),
        [],
        0,
    );
    const testRuns = useResource(() => api.testRuns(), [], 15000);
    // The whole comparison - which tests, the summary window, the chart range -
    // lives in the URL, so it can be shared/bookmarked exactly as configured
    // rather than just the test selection.
    const [params, setParams] = useSearchParams();
    const selected = useMemo(
        () => (params.get("tests") ?? "").split(",").filter(Boolean),
        [params],
    );
    const summaryWindowParam = params.get("window");
    const summaryWindow =
        summaryWindowParam && SUMMARY_WINDOWS.includes(summaryWindowParam)
            ? summaryWindowParam
            : DEFAULT_SUMMARY_WINDOW;

    /**
     * updateParams patches only the given keys, preserving the rest of the
     * query string - setSearchParams itself replaces the whole thing, so
     * toggling a test must not silently reset the window/range a user already
     * picked (and vice versa).
     */
    function updateParams(patch: Record<string, string | undefined>) {
        const next = new URLSearchParams(params);
        for (const [key, value] of Object.entries(patch)) {
            if (value === undefined) {
                next.delete(key);
            } else {
                next.set(key, value);
            }
        }
        setParams(next, { replace: true });
    }

    const allQuick =
        selected.length > 0 &&
        selected.every(
            (id) => testCases.data?.find((tc) => tc.metadata.name === id)?.spec.profile === "Quick",
        );
    // A Quick test's data ends when its run does; anchoring at "now" would
    // show nothing minutes later. A mixed selection keeps "now", which is
    // right for the Burn test(s) in it.
    const anchor = allQuick
        ? metricsAnchorFromRuns(
              (testRuns.data ?? []).filter((r) => selected.includes(r.spec.testCaseRef.name)),
          )
        : undefined;
    // "Since test start" begins at the earliest of the selected Burn tests'
    // start and each selected Quick test's latest run.
    const testStart = useMemo(() => {
        const chosen = (testCases.data ?? []).filter((tc) => selected.includes(tc.metadata.name));
        const starts = chosen
            .filter((tc) => tc.spec.profile === "Quick")
            .flatMap((tc) => {
                const runStarts = (testRuns.data ?? [])
                    .filter(
                        (r) => r.spec.testCaseRef.name === tc.metadata.name && r.status?.startTime,
                    )
                    .map((r) => Date.parse(r.status!.startTime!) / 1000);
                return runStarts.length ? [Math.max(...runStarts)] : [];
            });
        const burnStart = earliestBurnStart(chosen.filter((tc) => tc.spec.profile === "Burn"));
        if (burnStart !== undefined) {
            starts.push(burnStart);
        }
        return starts.length ? Math.min(...starts) : undefined;
    }, [testCases.data, testRuns.data, selected]);
    const range = parseTimeRange(params.get("range"), DEFAULT_RANGE, testStart);
    const rangeSeconds = timeRangeSeconds(range, testStart, anchor?.endSeconds);

    const comparison = useResource(
        () =>
            selected.length
                ? api.compare(selected, summaryWindow, anchor?.endSeconds, true)
                : Promise.resolve(undefined),
        [selected.join(","), summaryWindow, anchor?.endSeconds],
        10000,
    );
    const metrics = comparison.data?.metrics ?? [];
    const results = comparison.data?.results ?? [];

    function toggle(name: string) {
        const next = selected.includes(name)
            ? selected.filter((id) => id !== name)
            : [...selected, name];
        updateParams({ tests: next.length ? next.join(",") : undefined });
    }

    return (
        <Page title="Compare" subtitle="Pick tests to put side by side.">
            <Alert>{comparison.error ?? testCases.error}</Alert>
            <div className="picker" role="group" aria-label="Tests">
                {(testCases.data ?? []).map((tc) => (
                    <label key={tc.metadata.name}>
                        <input
                            type="checkbox"
                            checked={selected.includes(tc.metadata.name)}
                            onChange={() => toggle(tc.metadata.name)}
                        />
                        <span className="truncate">{tc.metadata.name}</span>
                        <span className="muted">{tc.spec.profile}</span>
                    </label>
                ))}
                {testCases.data?.length === 0 && <span className="muted">No test cases yet.</span>}
            </div>
            {anchor && (
                <Alert kind="info">
                    All selected tests are Quick, so this shows their latest completed run (
                    {new Date(anchor.endSeconds * 1000).toLocaleString()}) instead of now.
                </Alert>
            )}

            {selected.length === 0 ? (
                <Empty>Select at least one test.</Empty>
            ) : (
                <>
                    <Section
                        id="summary"
                        title="Summary"
                        loading={comparison.loading && comparison.data !== undefined}
                        actions={
                            <select
                                aria-label="Summary window"
                                value={summaryWindow}
                                onChange={(e) =>
                                    updateParams({
                                        window:
                                            e.target.value === DEFAULT_SUMMARY_WINDOW
                                                ? undefined
                                                : e.target.value,
                                    })
                                }
                            >
                                {SUMMARY_WINDOWS.map((w) => (
                                    <option key={w} value={w}>
                                        Average of last {w}
                                    </option>
                                ))}
                            </select>
                        }
                    >
                        <QueryErrors errors={comparison.data?.errors} />
                        <RestartsWarning
                            testids={selected}
                            period={summaryWindow}
                            endSeconds={anchor?.endSeconds}
                        />
                        {!comparison.data ? (
                            !comparison.error && <Loading />
                        ) : (
                            <div className="table-scroll">
                                <table className="table">
                                    <thead>
                                        <tr>
                                            <th>Metric</th>
                                            {results.map((r) => (
                                                <th key={resultKey(r)} className="num">
                                                    <ResultLabel result={r} results={results} />
                                                </th>
                                            ))}
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {metrics.map((m) => {
                                            const winner = best(results, m);
                                            return (
                                                <tr key={m.key}>
                                                    <td className="nowrap">
                                                        {m.label}{" "}
                                                        <span className="metric-hint muted">
                                                            {m.better} is better
                                                        </span>
                                                    </td>
                                                    {results.map((r) => {
                                                        const text = formatMetricValue(
                                                            r.values[m.key],
                                                            m.unit,
                                                        );
                                                        return (
                                                            <td key={resultKey(r)} className="num">
                                                                {text === winner ? (
                                                                    <strong className="best">
                                                                        <Icon name="checkmark" />
                                                                        <span className="visually-hidden">
                                                                            Best:{" "}
                                                                        </span>
                                                                        {text}
                                                                    </strong>
                                                                ) : (
                                                                    text
                                                                )}
                                                            </td>
                                                        );
                                                    })}
                                                </tr>
                                            );
                                        })}
                                    </tbody>
                                </table>
                            </div>
                        )}
                    </Section>

                    <Section
                        id="timeline"
                        title="Over time"
                        actions={
                            <TimeRangeSelect
                                value={range}
                                sinceStartLabel={
                                    testStart !== undefined ? "Since test start" : undefined
                                }
                                onChange={(v) =>
                                    updateParams({ range: v === DEFAULT_RANGE ? undefined : v })
                                }
                            />
                        }
                    >
                        <div className="grid2">
                            {/* Derived metrics have no time series to chart. */}
                            {metrics
                                .filter((m) => !m.derived)
                                .map((m) => (
                                    <MetricsChart
                                        key={m.key}
                                        metric={m.key}
                                        testids={selected}
                                        rangeSeconds={rangeSeconds}
                                        endSeconds={anchor?.endSeconds}
                                    />
                                ))}
                        </div>
                        <h3>CPU and memory, summed over each target's pods</h3>
                        <ResourceCharts
                            testids={selected}
                            rangeSeconds={rangeSeconds}
                            endSeconds={anchor?.endSeconds}
                        />
                    </Section>
                </>
            )}
        </Page>
    );
}
