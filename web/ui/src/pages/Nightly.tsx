import { api } from "../api";
import { Icon } from "../components/Icon";
import { Menu } from "../components/Menu";
import { rangeChartOptions, useAvailableMetrics, useChartTheme } from "../components/MetricsChart";
import { Badge } from "../components/Status";
import { toast } from "../components/Toast";
import {
    ago,
    Alert,
    confirmAndRun,
    Empty,
    errorMessage,
    Field,
    Loading,
    Page,
    Section,
    Table,
    Wizard,
    WizardStep,
} from "../components/ui";
import { colorFor, formatMetricValue, shortTag } from "../format";
import { fetchLatestRelease, fetchReleases, k8sNameInput, k8sNameSegment } from "../github";
import { AuthentikDeploymentSpec, NightlyBenchmark, NightlyRun } from "../types";
import { useResource } from "../useResource";
import { ClusterSelect, DeploymentSpecFields, emptySpec } from "./Deployments";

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
import { FormEvent, useMemo, useState } from "react";
import { Line } from "react-chartjs-2";
import { Link, useNavigate } from "react-router";

ChartJS.register(LinearScale, PointElement, LineElement, Legend, Tooltip);

const DEFAULT_METRIC = "http_req_duration_p95";

// api/v1alpha1/nightlybenchmark_types.go's annotations.
const RUN_NOW = "bench.goauthentik.io/run-now";
const RUN_RELEASE = "bench.goauthentik.io/run-release";

// Helm's release name limit; a deployment's name is its release name.
const MAX_DEPLOYMENT_NAME_LENGTH = 53;

/** annotate asks the operator to start a run by setting one of its annotations. */
async function annotate(name: string, key: string, value: string) {
    const nb = await api.nightlyBenchmark(name);
    await api.updateNightlyBenchmark(name, {
        metadata: { annotations: { ...nb.metadata.annotations, [key]: value } },
        spec: nb.spec,
    });
}

/** requested is whether a run outside the schedule is waiting to start. */
function requested(nb: NightlyBenchmark): boolean {
    const pending = nb.metadata.annotations ?? {};
    return RUN_NOW in pending || RUN_RELEASE in pending;
}

function runNow(nb: NightlyBenchmark) {
    return confirmAndRun(
        {
            message: `Start a run of ${nb.spec.branch ?? "main"}'s newest build now, outside the schedule? It runs for ${nb.spec.duration ?? "8h"} and, like any other, posts its report only if it regresses or fails.`,
            confirmLabel: "Run now",
        },
        () => annotate(nb.metadata.name, RUN_NOW, ""),
        undefined,
        "Run requested",
    );
}

/**
 * ReleaseForm runs a release through the same test: the baseline the reports
 * compare against.
 */
function ReleaseForm({ nb, onClose }: { nb: NightlyBenchmark; onClose: () => void }) {
    const [version, setVersion] = useState<string>();
    const latest = useResource(() => fetchLatestRelease(), [], 0);
    const release = version ?? latest.data ?? "";

    async function submit(event: FormEvent) {
        event.preventDefault();
        await confirmAndRun(
            {
                message: `Run release ${release} through the same test? Later reports compare against it.`,
                confirmLabel: "Run release",
            },
            () => annotate(nb.metadata.name, RUN_RELEASE, release),
            onClose,
            "Release run requested",
        );
    }

    return (
        <form className="panel row inline-form" onSubmit={(e) => void submit(e)}>
            <label className="row">
                Release
                <input
                    required
                    autoFocus
                    size={12}
                    value={release}
                    placeholder="2026.12.0"
                    onChange={(e) => setVersion(e.target.value.trim())}
                />
            </label>
            <button type="submit" className="primary" disabled={!release}>
                Run release
            </button>
            <button type="button" onClick={onClose}>
                Cancel
            </button>
        </form>
    );
}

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
            ctx.font = `12px ${getComputedStyle(chart.canvas).fontFamily}`;
            for (const r of releases) {
                const x = scales.x.getPixelForValue(Date.parse(r.publishedAt) / 1000);
                if (x < chartArea.left || x > chartArea.right) {
                    continue;
                }
                ctx.beginPath();
                ctx.moveTo(x, chartArea.top);
                ctx.lineTo(x, chartArea.bottom);
                ctx.stroke();
                ctx.fillText(r.version, x + 4, chartArea.top + 12);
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
    // Release runs are diamonds, so the legend has to show the point style.
    if (options.plugins?.legend) {
        options.plugins.legend.labels = { ...options.plugins.legend.labels, usePointStyle: true };
    }
    const plugins = useMemo(() => [releaseLines(releases, theme.muted)], [releases, theme.muted]);
    return (
        <div className="panel">
            <div style={{ height: 320 }}>
                <Line data={{ datasets }} options={options} plugins={plugins} />
            </div>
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
    const [releaseOpen, setReleaseOpen] = useState(false);
    const waiting = requested(nb);

    return (
        <Section
            id={nb.metadata.name}
            title={nb.metadata.name}
            loading={results.loading}
            description={`${nb.spec.branch ?? "main"} at ${nb.spec.startTime ?? "22:00"} ${nb.spec.timeZone ?? "UTC"}, ${nb.spec.duration ?? "8h"} each`}
            actions={
                <>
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
                    {!waiting && (
                        <>
                            <button onClick={() => void runNow(nb)}>Run now</button>
                            <Menu label={`More actions for ${nb.metadata.name}`}>
                                <button onClick={() => setReleaseOpen(true)}>Run a release…</button>
                            </Menu>
                        </>
                    )}
                </>
            }
        >
            <Alert>{results.error}</Alert>
            {waiting && (
                <Alert kind="info">Run requested. It starts once no other run is active.</Alert>
            )}
            {releaseOpen && !waiting && (
                <ReleaseForm nb={nb} onClose={() => setReleaseOpen(false)} />
            )}
            {active && (
                <p className="row">
                    <Badge value="Running" />
                    <Link to={`/testcases/${active.testCase}`}>{active.testCase}</Link>
                    <span className="muted">
                        {active.release ?? shortTag(active.tag)} · started {ago(active.scheduledAt)}
                    </span>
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
                            { label: "Started", render: (r) => ago(r.scheduledAt) },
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
                                className: "num",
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
                            ...(history.slice(-14).some((r) => r.error)
                                ? [
                                      {
                                          label: "Error",
                                          render: (r: NightlyRun) =>
                                              r.error && (
                                                  <span className="error-text">{r.error}</span>
                                              ),
                                      },
                                  ]
                                : []),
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
            subtitle="Each night's burn of the newest build. Dashed lines mark releases."
            actions={
                <Link className="button primary" to="/nightly/new">
                    <Icon name="add" />
                    New nightly benchmark
                </Link>
            }
        >
            {list.error && <Alert>{list.error}</Alert>}
            {!list.data ? (
                <Loading />
            ) : list.data.length === 0 ? (
                <Empty>
                    No nightly benchmarks yet. <Link to="/nightly/new">Create one</Link>.
                </Empty>
            ) : (
                list.data.map((nb) => (
                    <NightlySection key={nb.metadata.name} nb={nb} releases={releases.data ?? []} />
                ))
            )}
        </Page>
    );
}

/** NightlyCreatePage is the form for a new NightlyBenchmark. */
export function NightlyCreatePage() {
    const navigate = useNavigate();
    const templates = useResource(() => api.testCaseTemplates(), [], 0);

    const [name, setName] = useState("nightly");
    const [branch, setBranch] = useState("main");
    const [startTime, setStartTime] = useState("22:00");
    const [timeZone, setTimeZone] = useState(
        () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
    );
    const [duration, setDuration] = useState("8h");

    const [spec, setSpec] = useState<AuthentikDeploymentSpec>(emptySpec());
    const [extraValuesYAML, setExtraValuesYAML] = useState("");
    const patch = (changes: Partial<AuthentikDeploymentSpec>) =>
        setSpec((current) => ({ ...current, ...changes }));

    const [selectedTemplates, setSelectedTemplates] = useState(["mixed-usage"]);
    const toggleTemplate = (t: string) =>
        setSelectedTemplates((current) =>
            current.includes(t) ? current.filter((x) => x !== t) : [...current, t],
        );
    const [vus, setVus] = useState(16);
    const [rate, setRate] = useState("");
    const [seed, setSeed] = useState(1);
    const [flow, setFlow] = useState("default-authentication-flow");

    const [webhook, setWebhook] = useState("");
    const [error, setError] = useState<string>();
    const [saving, setSaving] = useState(false);

    // A night's deployments are <name>-<yyyymmdd>-<branch>-<template>, a
    // release run's <name>-<version>-release-<template>
    // (TestCase.ChildDeploymentName), with a version like 2026-12-10.
    const longestTemplate = Math.max(0, ...selectedTemplates.map((t) => t.length));
    const deploymentNameLength =
        name.length +
        Math.max(8 + k8sNameSegment(branch).length, 10 + "release".length) +
        3 +
        longestTemplate;

    async function submit() {
        setSaving(true);
        setError(undefined);
        try {
            await api.createNightlyBenchmark({
                metadata: { name },
                spec: {
                    startTime,
                    timeZone,
                    duration,
                    branch,
                    testCase: {
                        profile: "Burn",
                        templates: selectedTemplates,
                        vus,
                        rate: rate ? Number(rate) : undefined,
                        seed,
                        flow,
                        deployment: spec,
                        extraValues: extraValuesYAML.trim() ? extraValuesYAML : undefined,
                    },
                },
            });
        } catch (err) {
            setError(errorMessage(err));
            setSaving(false);
            return;
        }
        if (webhook.trim()) {
            try {
                await api.setSlackWebhook(name, webhook.trim());
            } catch (err) {
                // The NightlyBenchmark exists by now; say so rather than
                // leaving the form to be submitted again.
                toast.error(
                    `Created ${name}, but saving the Slack webhook failed: ${errorMessage(err)}`,
                );
                navigate("/nightly");
                return;
            }
        }
        toast.success(`Created nightly benchmark ${name}`);
        navigate("/nightly");
    }

    const steps: WizardStep[] = [
        {
            label: "Schedule",
            validate: () =>
                !name ? "Enter a name" : !branch.trim() ? "Enter a branch" : undefined,
            body: (
                <div className="fields">
                    <Field
                        label="Name"
                        help="Each night's test case and deployments are named after it"
                    >
                        <input
                            required
                            value={name}
                            onChange={(e) => setName(k8sNameInput(e.target.value))}
                        />
                    </Field>
                    <Field
                        label="Branch"
                        help="On goauthentik/authentik; each night runs its newest published build"
                    >
                        <input
                            required
                            value={branch}
                            onChange={(e) => setBranch(e.target.value)}
                        />
                    </Field>
                    <Field label="Start time">
                        <input
                            type="time"
                            required
                            value={startTime}
                            onChange={(e) => setStartTime(e.target.value)}
                        />
                    </Field>
                    <Field label="Time zone" help="IANA name, e.g. Europe/Berlin">
                        <input
                            required
                            value={timeZone}
                            onChange={(e) => setTimeZone(e.target.value)}
                        />
                    </Field>
                    <Field label="Duration" help="How long the load runs each night, e.g. 8h">
                        <input
                            required
                            value={duration}
                            onChange={(e) => setDuration(e.target.value)}
                        />
                    </Field>
                </div>
            ),
        },
        {
            label: "Deployment",
            validate: () =>
                !spec.clusterRef?.name
                    ? "Pick a cluster"
                    : deploymentNameLength > MAX_DEPLOYMENT_NAME_LENGTH
                      ? `Deployment names would be ${deploymentNameLength} characters, over Helm's ${MAX_DEPLOYMENT_NAME_LENGTH} - shorten the name or branch.`
                      : undefined,
            body: (
                <>
                    <p className="muted">
                        Every night gets a fresh deployment with these settings, deleted when the
                        next night starts.
                    </p>
                    <div className="fields">
                        <Field label="Cluster">
                            <ClusterSelect
                                value={spec.clusterRef?.name}
                                onChange={(cluster) => patch({ clusterRef: { name: cluster } })}
                            />
                        </Field>
                    </div>
                    <DeploymentSpecFields
                        spec={spec}
                        patch={patch}
                        extraValuesYAML={extraValuesYAML}
                        onExtraValuesChange={setExtraValuesYAML}
                        showImage={false}
                    />
                </>
            ),
        },
        {
            label: "Load",
            validate: () =>
                selectedTemplates.length === 0 ? "Pick at least one template" : undefined,
            body: (
                <div className="fields">
                    <div className="field wide">
                        <span id="templates-label">Templates</span>
                        <div className="checklist" role="group" aria-labelledby="templates-label">
                            {(templates.data ?? []).map((t) => (
                                <label key={t.metadata.name}>
                                    <input
                                        type="checkbox"
                                        checked={selectedTemplates.includes(t.metadata.name)}
                                        onChange={() => toggleTemplate(t.metadata.name)}
                                    />
                                    <span className="mono">{t.metadata.name}</span>
                                    {t.spec.description && (
                                        <span className="meta">{t.spec.description}</span>
                                    )}
                                </label>
                            ))}
                        </div>
                    </div>
                    <Field label="Virtual users">
                        <input
                            type="number"
                            min={1}
                            value={vus}
                            onChange={(e) => setVus(Number(e.target.value))}
                        />
                    </Field>
                    <Field
                        label="Rate"
                        help="Iterations per second, so every build gets the same load; empty runs the VUs flat out"
                    >
                        <input
                            type="number"
                            min={1}
                            value={rate}
                            onChange={(e) => setRate(e.target.value)}
                        />
                    </Field>
                    <Field label="Seed" help="Fixed, so every night replays the same sequence">
                        <input
                            type="number"
                            min={0}
                            value={seed}
                            onChange={(e) => setSeed(Number(e.target.value))}
                        />
                    </Field>
                    <Field label="Flow slug">
                        <input value={flow} onChange={(e) => setFlow(e.target.value)} />
                    </Field>
                </div>
            ),
        },
        {
            label: "Report",
            validate: () =>
                webhook.trim() && !webhook.trim().startsWith("https://hooks.slack.com/")
                    ? "Enter a Slack incoming webhook URL (https://hooks.slack.com/...)"
                    : undefined,
            body: (
                <>
                    <div className="fields">
                        <Field
                            label="Slack webhook URL"
                            help="Optional. Each morning's report is posted here; stored in a Secret, never shown again"
                        >
                            <input
                                type="password"
                                autoComplete="off"
                                value={webhook}
                                placeholder="https://hooks.slack.com/services/..."
                                onChange={(e) => setWebhook(e.target.value)}
                            />
                        </Field>
                    </div>
                    <p className="muted">
                        Every night at {startTime} ({timeZone}), <code>{name || "…"}</code> burns
                        the newest build of <code>{branch}</code> for {duration} with{" "}
                        {selectedTemplates.join(", ") || "…"}, then compares it with the previous
                        night, this and last week&apos;s best and the latest release run.
                    </p>
                </>
            ),
        },
    ];

    return (
        <Page
            title="New nightly benchmark"
            subtitle="Burn-test a branch's newest build every night."
        >
            <Wizard
                steps={steps}
                saving={saving}
                submitLabel="Create nightly benchmark"
                error={error}
                onSubmit={() => void submit()}
            />
        </Page>
    );
}
