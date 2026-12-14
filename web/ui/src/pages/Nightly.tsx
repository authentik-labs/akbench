import { api } from "../api";
import { rangeChartOptions, useAvailableMetrics, useChartTheme } from "../components/MetricsChart";
import { Alert, Empty, formatTimestamp, Loading, Page, Section, Table } from "../components/ui";
import { colorFor, formatMetricValue, shortTag } from "../format";
import { fetchReleases } from "../github";
import { NightlyBenchmark, NightlyRun } from "../types";
import { useResource } from "../useResource";

// Every NightlyBenchmark's finished runs over time (its BenchmarkResults,
// kept by the operator after Prometheus has long dropped the raw samples),
// with a line for each authentik release.
import {
    Chart as ChartJS,
    Legend,
    LinearScale,
    LineElement,
    PointElement,
    Tooltip,
    type ChartDataset,
    type Plugin,
} from "chart.js";
import { useMemo, useState } from "react";
import { Line } from "react-chartjs-2";
import { Link } from "react-router";

ChartJS.register(LinearScale, PointElement, LineElement, Legend, Tooltip);

const DEFAULT_METRIC = "http_req_duration_p95";

type Release = { version: string; publishedAt: string };

/** releaseLines draws a labelled vertical line at each release's publish date. */
function releaseLines(releases: Release[], color: string): Plugin<"line"> {
    return {
        id: "releaseLines",
        afterDatasetsDraw: (chart) => {
            const { ctx, chartArea, scales } = chart;
            ctx.save();
            ctx.strokeStyle = color;
            ctx.fillStyle = color;
            ctx.setLineDash([4, 4]);
            ctx.font = "11px sans-serif";
            for (const r of releases) {
                const x = scales.x.getPixelForValue(Date.parse(r.publishedAt) / 1000);
                if (x < chartArea.left || x > chartArea.right) {
                    continue;
                }
                ctx.beginPath();
                ctx.moveTo(x, chartArea.top);
                ctx.lineTo(x, chartArea.bottom);
                ctx.stroke();
                ctx.fillText(r.version, x + 3, chartArea.top + 10);
            }
            ctx.restore();
        },
    };
}

const at = (run: NightlyRun) => Date.parse(run.scheduledAt) / 1000;

const templatesOf = (history: NightlyRun[]) => [
    ...new Set(history.flatMap((r) => r.results?.map((x) => x.template) ?? [])),
];

const COMPONENTS = ["total", "server", "worker", "postgres"];
const RESOURCES = [
    { key: "cpu", label: "CPU", unit: "cores" },
    { key: "memory", label: "Memory", unit: "bytes" },
];

/**
 * Metric is what the chart and table show: one k6 summary value, or one
 * component's CPU or memory, shown as its min, avg and max.
 */
interface Metric {
    value: string;
    label: string;
    unit: string;
    resource?: { component: string; key: string };
}

type Stat = { min?: number; avg?: number; max?: number };

function statOf(run: NightlyRun, template: string, metric: Metric): Stat {
    const result = run.results?.find((x) => x.template === template);
    const num = (v: string | undefined) => (v === undefined ? undefined : Number(v));
    if (!metric.resource) {
        return { avg: num(result?.values?.[metric.value]) };
    }
    const { component, key } = metric.resource;
    const values = result?.resources?.find((u) => u.component === component)?.values;
    return {
        min: num(values?.[`${key}_min`]),
        avg: num(values?.[`${key}_avg`]),
        max: num(values?.[`${key}_max`]),
    };
}

function HistoryChart({
    history,
    metric,
    releases,
}: {
    history: NightlyRun[];
    metric: Metric;
    releases: Release[];
}) {
    const theme = useChartTheme();
    const templates = templatesOf(history);
    const datasets = templates.flatMap((template, i) => {
        const points = (runs: NightlyRun[], stat: keyof Stat) =>
            runs.flatMap((r) => {
                const v = statOf(r, template, metric)[stat];
                return v === undefined ? [] : [{ x: at(r), y: v }];
            });
        const nights = history.filter((r) => !r.release);
        const color = colorFor(i, theme.dark);
        const sets: ChartDataset<"line", { x: number; y: number }[]>[] = [
            {
                label: template,
                data: points(nights, "avg"),
                borderColor: color,
                backgroundColor: color,
            },
            {
                label: `${template} (release runs)`,
                data: points(
                    history.filter((r) => r.release),
                    "avg",
                ),
                borderColor: color,
                backgroundColor: color,
                showLine: false,
                pointStyle: "rectRot",
                pointRadius: 6,
            },
        ];
        if (metric.resource) {
            for (const stat of ["min", "max"] as const) {
                sets.push({
                    label: `${template} ${stat}`,
                    data: points(nights, stat),
                    borderColor: color,
                    backgroundColor: color,
                    borderDash: [3, 3],
                    borderWidth: 1,
                    pointRadius: 0,
                });
            }
        }
        return sets;
    });
    const window = history.length
        ? { start: at(history[0]), end: at(history[history.length - 1]) }
        : undefined;
    const options = rangeChartOptions(metric.unit, templates.length > 0, theme, window);
    options.elements = {
        point: { radius: 3, hoverRadius: 5 },
        line: { tension: 0, borderWidth: 2 },
    };
    const plugins = useMemo(() => [releaseLines(releases, theme.muted)], [releases, theme.muted]);
    return (
        <div style={{ height: 320 }}>
            <Line data={{ datasets }} options={options} plugins={plugins} />
        </div>
    );
}

function NightlySection({ nb, releases }: { nb: NightlyBenchmark; releases: Release[] }) {
    const results = useResource(
        () => api.benchmarkResults(nb.metadata.name),
        [nb.metadata.name],
        60000,
        "BenchmarkResult",
    );
    const history = useMemo(
        () => (results.data ?? []).map((r) => r.spec).sort((a, b) => at(a) - at(b)),
        [results.data],
    );
    // The k6 metrics' labels and units come from the apiserver, which needs
    // a TestCase that still exists: the active run's, else the newest.
    const live = nb.status?.active ?? history[history.length - 1];
    const liveTemplate = nb.spec.testCase.templates?.[0];
    const k6 = useAvailableMetrics(
        live && liveTemplate ? [`${live.testCase}-${liveTemplate}`] : [],
    );
    const metrics: Metric[] = [
        ...(k6.length
            ? k6.map((m) => ({ value: m.key, label: m.label, unit: m.unit }))
            : [{ value: DEFAULT_METRIC, label: "Request duration p95", unit: "s" }]),
        ...COMPONENTS.flatMap((component) =>
            RESOURCES.map((r) => ({
                value: `${r.key}/${component}`,
                label: `${r.label} (${component})`,
                unit: r.unit,
                resource: { component, key: r.key },
            })),
        ),
    ];
    const [selected, setSelected] = useState(DEFAULT_METRIC);
    const metric = metrics.find((m) => m.value === selected) ?? metrics[0];
    const active = nb.status?.active;
    const format = (v: number | undefined) => formatMetricValue(v, metric.unit);

    return (
        <Section
            id={nb.metadata.name}
            title={nb.metadata.name}
            loading={results.loading}
            description={`${nb.spec.branch ?? "main"} at ${nb.spec.startTime ?? "22:00"} ${nb.spec.timeZone ?? "UTC"}, ${nb.spec.duration ?? "8h"} each`}
            actions={
                <select
                    aria-label="Metric"
                    value={metric.value}
                    onChange={(e) => setSelected(e.target.value)}
                >
                    {metrics.map((m) => (
                        <option key={m.value} value={m.value}>
                            {m.label}
                        </option>
                    ))}
                </select>
            }
        >
            {results.error && <Alert>{results.error}</Alert>}
            {active && (
                <p>
                    Running <Link to={`/testcases/${active.testCase}`}>{active.testCase}</Link> (
                    {active.release ?? shortTag(active.tag)}) since{" "}
                    {formatTimestamp(active.scheduledAt)}
                </p>
            )}
            {history.length === 0 ? (
                <Empty>No finished runs yet.</Empty>
            ) : (
                <>
                    <HistoryChart history={history} metric={metric} releases={releases} />
                    <Table
                        rows={history.slice(-14).reverse()}
                        rowKey={(r) => r.testCase + r.scheduledAt}
                        empty="No finished runs yet."
                        columns={[
                            { label: "Started", render: (r) => formatTimestamp(r.scheduledAt) },
                            {
                                label: "Build",
                                render: (r) =>
                                    r.release ??
                                    (r.commit ? (
                                        <a
                                            href={`https://github.com/goauthentik/authentik/commit/${r.commit}`}
                                            target="_blank"
                                            rel="noreferrer"
                                        >
                                            {r.commit.slice(0, 7)}
                                        </a>
                                    ) : (
                                        r.tag
                                    )),
                            },
                            ...templatesOf(history).map((template) => ({
                                label: metric.resource
                                    ? `${template}: ${metric.label} min / avg / max`
                                    : `${template}: ${metric.label}`,
                                render: (r: NightlyRun) => {
                                    const stat = statOf(r, template, metric);
                                    return metric.resource
                                        ? `${format(stat.min)} / ${format(stat.avg)} / ${format(stat.max)}`
                                        : format(stat.avg);
                                },
                            })),
                            { label: "Error", render: (r) => r.error ?? "" },
                        ]}
                    />
                </>
            )}
        </Section>
    );
}

export function NightlyPage() {
    const list = useResource(() => api.nightlyBenchmarks(), [], 30000, "NightlyBenchmark");
    // GitHub's unauthenticated rate limit: fetched once, and the charts
    // just go without release lines if it fails.
    const releases = useResource(() => fetchReleases(), [], 0);
    return (
        <Page
            title="Nightly"
            subtitle="Each night's burn of the newest build, over time. Dashed lines are authentik releases."
        >
            {list.error && <Alert>{list.error}</Alert>}
            {!list.data ? (
                <Loading />
            ) : list.data.length === 0 ? (
                <Empty>
                    No NightlyBenchmarks yet - see
                    config/samples/bench_v1alpha1_nightlybenchmark.yaml.
                </Empty>
            ) : (
                list.data.map((nb) => (
                    <NightlySection key={nb.metadata.name} nb={nb} releases={releases.data ?? []} />
                ))
            )}
        </Page>
    );
}
