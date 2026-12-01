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
import { Badge } from "./Status";

// One row per deployment a TestCase drives ("target"), side by side - the
// core view of a multi-deployment Burn test: same script, same load, so any
// difference between rows is the deployments' own.
import { Fragment, ReactNode } from "react";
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
            ready: status?.ready,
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
 * burning since - so operator restarts don't reset it. Undefined for a
 * Quick or archived test.
 */
export function burnStatus(tc: TestCase, now = Date.now()): string | undefined {
    if (tc.spec.profile !== "Burn" || tc.spec.archived) {
        return undefined;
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
export const TARGET_METRIC_GROUPS: { label: string; keys: string[] }[] = [
    { label: "Throughput", keys: ["iterations", "http_reqs"] },
    { label: "Latency", keys: ["iteration_duration_p95", "http_req_duration_p99"] },
    {
        label: "CPU per transaction",
        keys: [
            "server_cpu_per_iteration",
            "worker_cpu_per_iteration",
            "postgres_cpu_per_iteration",
        ],
    },
    { label: "Errors", keys: ["http_req_failed", "iteration_failed"] },
];
export const TARGET_METRICS = TARGET_METRIC_GROUPS.flatMap((g) => g.keys);

export function TargetTable({
    rows,
    metrics,
    metricKeys = TARGET_METRICS,
    baseline,
    onBaseline,
    sparklines,
    actions,
    loading,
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
}) {
    const columns = metricKeys
        .map((key) => metrics.find((m) => m.key === key))
        .filter((m): m is CompareMetric => m !== undefined);
    const placeholders = loading && columns.length === 0 ? metricKeys.length : 0;
    const showDelta = onBaseline !== undefined && rows.length > 1;
    const baseRow = rows.find((r) => r.target === baseline) ?? rows[0];
    const dark = useDarkTheme();

    return (
        <div className="table-scroll">
            <table className="table">
                <thead>
                    <tr>
                        <th>Target</th>
                        <th>authentik</th>
                        {columns.map((m) => (
                            <th key={m.key} className="num">
                                {m.label}
                            </th>
                        ))}
                        {placeholders > 0 && <th colSpan={placeholders}>Metrics</th>}
                        {sparklines && <th>p95 trend</th>}
                        <th>Runner</th>
                        {(actions || showDelta) && <th />}
                    </tr>
                </thead>
                <tbody>
                    {rows.map((row) => (
                        <tr
                            key={row.deploymentName}
                            className={row.ready === false ? "attention" : undefined}
                        >
                            <td>
                                <span className="row" style={{ flexWrap: "nowrap" }}>
                                    <TargetKey index={row.index} />
                                    <Link to={`/deployments/${row.deploymentName}`}>
                                        {row.deploymentName}
                                    </Link>
                                </span>
                            </td>
                            <td className="mono" title={row.deployment?.spec.authentik?.tag}>
                                {row.deployment?.spec.authentik?.tag ? (
                                    shortTag(row.deployment.spec.authentik.tag)
                                ) : (
                                    <span className="muted">chart default</span>
                                )}
                            </td>
                            {columns.map((m) => (
                                <td key={m.key} className="mono num">
                                    {formatMetricValue(row.values[m.key], m.unit)}
                                    {showDelta && row !== baseRow && (
                                        <div style={{ fontSize: 12 }}>
                                            <Delta
                                                value={relativeDelta(
                                                    row.values[m.key],
                                                    baseRow.values[m.key],
                                                )}
                                                better={m.better}
                                            />
                                        </div>
                                    )}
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
                            <td>
                                {row.ready === undefined ? (
                                    <span className="muted">-</span>
                                ) : (
                                    <Badge value={row.ready ? "Ready" : "Not ready"} />
                                )}
                            </td>
                            {(actions || showDelta) && (
                                <td className="actions">
                                    <span
                                        className="row"
                                        style={{ justifyContent: "flex-end", flexWrap: "nowrap" }}
                                    >
                                        {showDelta &&
                                            (row === baseRow ? (
                                                <span className="muted">baseline</span>
                                            ) : (
                                                <button
                                                    type="button"
                                                    className="small"
                                                    onClick={() => onBaseline?.(row.target)}
                                                >
                                                    Use as baseline
                                                </button>
                                            ))}
                                        {actions?.(row)}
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
 * TargetMatrix compares targets with one column per target and one row per
 * metric, grouped by kind. It's the transpose of TargetTable: a test case
 * has a handful of targets but a growing list of metrics, so this grows
 * downwards instead of sideways. A target's identity, status, baseline
 * choice and actions live in its column's header and footer.
 */
export function TargetMatrix({
    rows,
    metrics,
    groups = TARGET_METRIC_GROUPS,
    baseline,
    onBaseline,
    actions,
    loading,
}: {
    rows: TargetRow[];
    metrics: CompareMetric[];
    groups?: { label: string; keys: string[] }[];
    /** Target the per-metric Δ is relative to; Δs only show with onBaseline. */
    baseline?: string;
    onBaseline?: (target: string) => void;
    actions?: (row: TargetRow) => ReactNode;
    loading?: boolean;
}) {
    const showDelta = onBaseline !== undefined && rows.length > 1;
    const baseRow = rows.find((r) => r.target === baseline) ?? rows[0];
    const shown = groups
        .map((g) => ({
            label: g.label,
            metrics: g.keys
                .map((key) => metrics.find((m) => m.key === key))
                .filter((m): m is CompareMetric => m !== undefined),
        }))
        .filter((g) => g.metrics.length > 0);
    const hasFooter = showDelta || actions !== undefined;

    return (
        <div className="table-scroll">
            <table className="table target-matrix">
                <thead>
                    <tr>
                        <th scope="col">Metric</th>
                        {rows.map((row) => (
                            <th
                                key={row.deploymentName}
                                scope="col"
                                className={row.ready === false ? "num attention" : "num"}
                            >
                                <span className="target-head">
                                    <span className="row" style={{ flexWrap: "nowrap" }}>
                                        <TargetKey index={row.index} />
                                        <Link to={`/deployments/${row.deploymentName}`}>
                                            {row.deploymentName}
                                        </Link>
                                    </span>
                                    <span
                                        className="mono"
                                        title={row.deployment?.spec.authentik?.tag}
                                    >
                                        {row.deployment?.spec.authentik?.tag
                                            ? shortTag(row.deployment.spec.authentik.tag)
                                            : "chart default"}
                                    </span>
                                    {row.ready !== undefined && (
                                        <Badge value={row.ready ? "Ready" : "Not ready"} />
                                    )}
                                </span>
                            </th>
                        ))}
                    </tr>
                </thead>
                <tbody>
                    {loading && shown.length === 0 && (
                        <tr>
                            <td colSpan={rows.length + 1} aria-busy="true">
                                <span className="skeleton-bar" />
                            </td>
                        </tr>
                    )}
                    {shown.map((g) => (
                        <Fragment key={g.label}>
                            <tr className="metric-group">
                                <td colSpan={rows.length + 1}>{g.label}</td>
                            </tr>
                            {g.metrics.map((m) => (
                                <tr key={m.key}>
                                    <th scope="row">
                                        {m.label}
                                        <div className="muted">{m.better} is better</div>
                                    </th>
                                    {rows.map((row) => (
                                        <td key={row.deploymentName} className="mono num">
                                            {formatMetricValue(row.values[m.key], m.unit)}
                                            {showDelta && row !== baseRow && (
                                                <div style={{ fontSize: 12 }}>
                                                    <Delta
                                                        value={relativeDelta(
                                                            row.values[m.key],
                                                            baseRow.values[m.key],
                                                        )}
                                                        better={m.better}
                                                    />
                                                </div>
                                            )}
                                        </td>
                                    ))}
                                </tr>
                            ))}
                        </Fragment>
                    ))}
                    {hasFooter && (
                        <tr>
                            <td />
                            {rows.map((row) => (
                                <td key={row.deploymentName} className="actions">
                                    <span
                                        className="row"
                                        style={{ justifyContent: "flex-end", flexWrap: "nowrap" }}
                                    >
                                        {showDelta &&
                                            (row === baseRow ? (
                                                <span className="muted">baseline</span>
                                            ) : (
                                                <button
                                                    type="button"
                                                    className="small"
                                                    onClick={() => onBaseline?.(row.target)}
                                                >
                                                    Use as baseline
                                                </button>
                                            ))}
                                        {actions?.(row)}
                                    </span>
                                </td>
                            ))}
                        </tr>
                    )}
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
    const arrow = value > 0 ? "▲" : value < 0 ? "▼" : "";
    return (
        <span className={tone === "flat" ? "muted" : `delta ${tone}`}>
            {arrow} {Math.abs(value * 100).toFixed(1)}%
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
    height = 28,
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
            <polyline fill="none" stroke={color} strokeWidth={1.6} points={path} />
        </svg>
    );
}
