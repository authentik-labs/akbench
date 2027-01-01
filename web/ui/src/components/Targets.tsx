import {
    colorFor,
    deltaTone,
    formatDuration,
    readableTextOn,
    formatMetricValue,
    relativeDelta,
    shortTag,
    targetNameOf,
} from "../format";
import { useDarkTheme } from "../theme";
import {
    AuthentikDeployment,
    CompareMetric,
    CompareResponse,
    PARENT_LABEL,
    RangePoint,
    TestCase,
    testCaseDeployments,
} from "../types";
import { Menu } from "./Menu";
import { Badge } from "./Status";

// One row per deployment a TestCase drives ("target"), side by side - the
// core view of a multi-deployment Burn test: same script, same load, so any
// difference between rows is the deployments' own.
import { ReactNode } from "react";
import { Link } from "react-router";

export interface TargetRow {
    /**
     * Position in the TestCase's own deployment list - also the series
     * index every chart of that TestCase colors this target by.
     */
    index: number;
    deploymentName: string;
    /** The k6 `target` tag this deployment's metrics carry. */
    target: string;
    deployment?: AuthentikDeployment;
    /** From TestCase status.deployments - undefined until first reconciled. */
    ready?: boolean;
    burnWorkload?: string;
    values: Record<string, number>;
}

/**
 * buildTargetRows joins a TestCase's deployments with their compare rows
 * (matched on the k6 `target` tag) and their own reconcile status, in the
 * TestCase's own deployment order.
 */
export function buildTargetRows(
    testCase: TestCase,
    results: CompareResponse["results"],
    deployments: AuthentikDeployment[],
): TargetRow[] {
    return testCaseDeployments(testCase.spec).map((ref, index) => {
        const deployment = deployments.find((d) => d.metadata.name === ref.name);
        const target = deployment ? targetNameOf(deployment) : ref.name;
        const status = testCase.status?.deployments?.find((d) => d.name === ref.name);
        return {
            index,
            deploymentName: ref.name,
            target,
            deployment,
            // A burn that finished at its time limit has no runner any more,
            // which is not the same as one that is not ready.
            ready: testCase.status?.phase === "Completed" ? undefined : status?.ready,
            burnWorkload: status?.burnWorkloadRef?.name,
            values:
                results.find((r) => r.testid === testCase.metadata.name && r.target === target)
                    ?.values ?? {},
        };
    });
}

/**
 * burnStatus describes where a running Burn test is: waiting until every
 * target and its k6 pod is ready (the operator then starts them all at
 * once - with the rest of its parent's children, if it has one), counting down
 * to that shared start, or how long it has been
 * burning since - so operator restarts don't reset it - or that it ran for
 * its whole time limit and was stopped. Undefined for a Quick or archived
 * test.
 */
export function burnStatus(tc: TestCase, now = Date.now()): string | undefined {
    if (tc.spec.profile !== "Burn" || tc.spec.archived) {
        return undefined;
    }
    // Stopped by the operator at its time limit: no longer waiting to start.
    if (
        tc.status?.conditions?.some(
            (c) => c.type === "Ready" && c.status === "False" && c.reason === "BurnFinished",
        )
    ) {
        return `finished at its time limit of ${tc.spec.burnDuration ?? "8760h"}`;
    }
    const since = (tc.status?.deployments ?? []).flatMap((d) =>
        d.burningSince && !d.burnStoppedAt ? [Date.parse(d.burningSince)] : [],
    );
    if (since.length === 0) {
        const parent = tc.metadata.labels?.[PARENT_LABEL];
        const staged = tc.status?.conditions?.some(
            (c) => c.type === "BurnStaged" && c.status === "True",
        );
        return parent && staged
            ? `waiting for every test case of ${parent} to be ready, to start them together`
            : "waiting for every target to be ready, to start them together";
    }
    const start = Math.min(...since);
    if (start > now) {
        return `starting on all targets in ${formatDuration((start - now) / 1000)}`;
    }
    return `burning for ${formatDuration((now - start) / 1000)}`;
}

/**
 * targetLetter is a short, stable handle for a target (A, B, C...) - the
 * same letter and color on the table and the legend of every chart.
 */
export function targetLetter(index: number): string {
    return index < 26 ? String.fromCharCode(65 + index) : String(index + 1);
}

export function TargetKey({ index }: { index: number }) {
    const color = colorFor(index, useDarkTheme());
    return (
        <span
            className="key"
            style={{ background: color, color: readableTextOn(color) }}
            aria-hidden="true"
        >
            {targetLetter(index)}
        </span>
    );
}

/**
 * The metrics a targets table compares. Not "checks": k6 only reports it as
 * the pass rate since its pod started, so it does not cover the window the
 * rest of the table does. "iteration_failed" is the windowed failure figure.
 * The CPU costs are what a transaction took of the deployment's server,
 * worker and postgres: steadier between runs than the durations beside them.
 */
export const TARGET_HEADLINE_METRICS = [
    "iterations",
    "http_reqs",
    "iteration_duration_p95",
    "http_req_duration_p99",
];
/** Shown apart from the headline ones, so the targets table stays narrow. */
export const TARGET_DETAIL_METRICS = [
    "server_cpu_per_iteration",
    "worker_cpu_per_iteration",
    "postgres_cpu_per_iteration",
    "http_req_failed",
    "iteration_failed",
];
export const TARGET_METRICS = [...TARGET_HEADLINE_METRICS, ...TARGET_DETAIL_METRICS];

const shortLabels: Record<string, string> = {
    http_reqs: "Requests/s",
    iterations: "Transactions/s",
    iteration_duration_p95: "Transaction p95",
    http_req_duration_p99: "Request p99",
    http_req_failed: "Failed requests",
};

/** A failure rate's change in percentage points: a ratio of two tiny ratios misleads. */
function PointsDelta({ value }: { value: number }) {
    const points = value * 100;
    if (!Number.isFinite(points) || Math.abs(points) < 0.05) {
        return null;
    }
    return (
        <span className={`delta ${points > 0 ? "worse" : "better"}`}>
            {points > 0 ? "+" : "−"}
            {Math.abs(points).toFixed(1)} pp
        </span>
    );
}

export function TargetTable({
    rows,
    metrics,
    metricKeys = TARGET_METRICS,
    baseline,
    onBaseline,
    sparklines,
    actions,
    loading,
    compact,
    dashboard,
}: {
    rows: TargetRow[];
    metrics: CompareMetric[];
    /** loading shows placeholder metric cells until metrics first arrive. */
    loading?: boolean;
    metricKeys?: string[];
    /** Target the per-metric Δ is relative to; Δs only show with onBaseline. */
    baseline?: string;
    onBaseline?: (target: string) => void;
    /** p95 trend per target, keyed by target. */
    sparklines?: Map<string, RangePoint[]>;
    actions?: (row: TargetRow) => ReactNode;
    /**
     * compact leaves out everything but the target and its metrics, for a
     * second table under a full one. Δs still show against baseline.
     */
    compact?: boolean;
    dashboard?: boolean;
}) {
    const columns = metricKeys
        .map((key) => metrics.find((m) => m.key === key))
        .filter((m): m is CompareMetric => m !== undefined);
    const placeholders = loading && columns.length === 0 ? metricKeys.length : 0;
    const showDelta =
        (onBaseline !== undefined || compact === true || dashboard === true) && rows.length > 1;
    const showActions = !compact && !dashboard && (actions !== undefined || showDelta);
    const baseRow = rows.find((r) => r.target === baseline) ?? rows[0];
    const dark = useDarkTheme();

    return (
        <div className="table-scroll">
            <table className={dashboard ? "table targets-table" : "table"}>
                {dashboard && (
                    <colgroup>
                        <col className="col-target" />
                        <col className="col-version" />
                        <col />
                        <col />
                        <col />
                        <col className="col-trend" />
                    </colgroup>
                )}
                <thead>
                    <tr>
                        <th>Target</th>
                        {!compact && <th>Version</th>}
                        {columns.map((m) => (
                            <th key={m.key} className="num">
                                {shortLabels[m.key] ?? m.label}
                            </th>
                        ))}
                        {placeholders > 0 && <th colSpan={placeholders}>Metrics</th>}
                        {sparklines && <th>Last 6 h</th>}

                        {showActions && <th />}
                    </tr>
                </thead>
                <tbody>
                    {rows.map((row) => (
                        <tr
                            key={row.deploymentName}
                            className={row.ready === false ? "attention" : undefined}
                        >
                            <td>
                                <span className="row nowrap">
                                    <TargetKey index={row.index} />
                                    <Link
                                        className="name"
                                        to={`/deployments/${row.deploymentName}`}
                                    >
                                        {row.deploymentName}
                                    </Link>
                                    {showDelta && row === baseRow && (
                                        <span className="muted">Baseline</span>
                                    )}
                                    {row.ready === false && <Badge value="Not ready" />}
                                </span>
                            </td>
                            {!compact && (
                                <td className="mono" title={row.deployment?.spec.authentik?.tag}>
                                    {row.deployment?.spec.authentik?.tag ? (
                                        shortTag(row.deployment.spec.authentik.tag)
                                    ) : (
                                        <span className="muted">chart default</span>
                                    )}
                                </td>
                            )}
                            {columns.map((m) => (
                                <td key={m.key} className="num">
                                    <span className="num-cell">
                                        {showDelta && (
                                            <span>
                                                {row !== baseRow &&
                                                    (m.unit === "ratio" ? (
                                                        <PointsDelta
                                                            value={
                                                                row.values[m.key] -
                                                                baseRow.values[m.key]
                                                            }
                                                        />
                                                    ) : (
                                                        <Delta
                                                            value={relativeDelta(
                                                                row.values[m.key],
                                                                baseRow.values[m.key],
                                                            )}
                                                            better={m.better}
                                                        />
                                                    ))}
                                            </span>
                                        )}
                                        <span>{formatMetricValue(row.values[m.key], m.unit)}</span>
                                    </span>
                                </td>
                            ))}
                            {Array.from({ length: placeholders }, (_, i) => (
                                <td key={i} aria-busy="true">
                                    <span className="skeleton-bar" />
                                </td>
                            ))}
                            {sparklines && (
                                <td>
                                    <Sparkline
                                        points={sparklines.get(row.target) ?? []}
                                        color={colorFor(row.index, dark)}
                                    />
                                </td>
                            )}
                            {showActions && (
                                <td className="actions">
                                    <span className="row nowrap end">
                                        <Menu label={`Actions for ${row.deploymentName}`}>
                                            {showDelta && row !== baseRow && (
                                                <button
                                                    type="button"
                                                    onClick={() => onBaseline?.(row.target)}
                                                >
                                                    Use as baseline
                                                </button>
                                            )}
                                            {actions?.(row)}
                                        </Menu>
                                    </span>
                                </td>
                            )}
                        </tr>
                    ))}
                </tbody>
            </table>
        </div>
    );
}

/**
 * Delta renders a relative change, colored by whether it's an improvement
 * for a metric where `better` is the good direction.
 */
export function Delta({
    value,
    better,
}: {
    value: number | undefined;
    better: "higher" | "lower";
}) {
    if (value === undefined) {
        return <span className="muted">-</span>;
    }
    const tone = deltaTone(value, better);
    const sign = value > 0 ? "+" : value < 0 ? "−" : "";
    return (
        <span className={tone === "flat" ? "muted" : `delta ${tone}`}>
            {sign}
            {Math.abs(value * 100).toFixed(1)}%
        </span>
    );
}

/**
 * Sparkline is a tiny unlabeled trend line - the shape only, scaled from
 * zero to the series' own maximum.
 */
export function Sparkline({
    points,
    color,
    width = 120,
    height = 24,
}: {
    points: RangePoint[];
    color: string;
    width?: number;
    height?: number;
}) {
    if (points.length < 2) {
        return <span className="muted">-</span>;
    }
    const first = points[0].time;
    const span = points[points.length - 1].time - first || 1;
    const max = Math.max(...points.map((p) => p.value)) || 1;
    const path = points
        .map(
            (p) =>
                `${(((p.time - first) / span) * width).toFixed(1)},${(height - 2 - (p.value / max) * (height - 4)).toFixed(1)}`,
        )
        .join(" ");
    return (
        <svg
            width={width}
            height={height}
            viewBox={`0 0 ${width} ${height}`}
            aria-hidden="true"
            className="sparkline"
        >
            <polyline fill="none" stroke={color} strokeWidth={1.5} points={path} />
        </svg>
    );
}
