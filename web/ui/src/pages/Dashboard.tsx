import { api } from "../api";
import { Icon } from "../components/Icon";
import { MatrixGrid } from "../components/Matrix";
import { NodePlacement } from "../components/Placement";
import { PullRequestLink } from "../components/PullRequestLink";
import { QueryErrors } from "../components/QueryErrors";
import { Badge } from "../components/Status";
import { buildTargetRows, burnStatus, TargetTable } from "../components/Targets";
import { ago, Alert, Empty, Loading, Page, Stat, Table } from "../components/ui";
import { formatMetricValue } from "../format";
import { PULL_REQUEST_LABEL } from "../github";
import {
    isParent,
    PARENT_LABEL,
    RangePoint,
    TestCase,
    testCaseBaseline,
    testRunDeployment,
} from "../types";
import { useResource } from "../useResource";

import { Link } from "react-router";

// Burn tests lead: they're what keeps deployments under load right now.
// The dashboard shows their live state per target; a test case's own page
// has the full charts.
const BURN_SUMMARY_METRICS = ["iterations", "iteration_duration_p95", "http_req_failed"];
const TREND_METRIC = "iteration_duration_p95";
const TREND_RANGE_SECONDS = 6 * 3600;
const DAY_MS = 86400 * 1000;
const sentence = (text?: string) => text && text[0].toUpperCase() + text.slice(1);
const baselineTarget = (tc: TestCase, rows: ReturnType<typeof buildTargetRows>) =>
    rows.find((r) => r.deploymentName === testCaseBaseline(tc.spec))?.target;

export function DashboardPage() {
    const deployments = useResource(() => api.deployments(), [], 15000);
    const testCases = useResource(() => api.testCases(), [], 15000);
    const runs = useResource(() => api.testRuns(), [], 10000);
    const alerts = useResource(() => api.alerts(), [], 30000);

    // Live burns only: one that finished at its time limit has nothing to poll.
    const burnTests = (testCases.data ?? [])
        .filter(
            (tc) =>
                tc.spec.profile === "Burn" &&
                !tc.spec.archived &&
                !isParent(tc) &&
                tc.status?.phase !== "Completed",
        )
        .sort((a, b) => a.metadata.name.localeCompare(b.metadata.name));
    const burnIDs = burnTests.map((tc) => tc.metadata.name);
    const live = useResource(
        () => (burnIDs.length ? api.compare(burnIDs, "1m") : Promise.resolve(undefined)),
        [burnIDs.join(",")],
        15000,
    );
    const trend = useResource(
        () => {
            if (!burnIDs.length) {
                return Promise.resolve(undefined);
            }
            const end = Math.floor(Date.now() / 1000);
            return api.metricsRange(burnIDs, TREND_METRIC, end - TREND_RANGE_SECONDS, end, "5m");
        },
        [burnIDs.join(",")],
        60000,
    );

    // A parent's children are shown as its grid instead of one group each;
    // a one-template parent's single child keeps its own, fuller group.
    const burnMatrices = (testCases.data ?? [])
        .filter((m) => (m.spec.templates?.length ?? 0) > 1)
        .filter((m) => (m.status?.children ?? []).some((r) => burnIDs.includes(r.testCase)))
        .sort((a, b) => a.metadata.name.localeCompare(b.metadata.name));
    const matrixBurnTests = (m: TestCase) =>
        burnTests.filter((tc) => tc.metadata.labels?.[PARENT_LABEL] === m.metadata.name);
    const trendMetric = live.data?.metrics.find((x) => x.key === TREND_METRIC);

    const groups = burnTests.map((tc) => {
        const sparklines = new Map<string, RangePoint[]>();
        for (const series of trend.data?.series ?? []) {
            if (series.testid === tc.metadata.name) {
                sparklines.set(series.target, series.points ?? []);
            }
        }
        return {
            tc,
            sparklines,
            rows: buildTargetRows(tc, live.data?.results ?? [], deployments.data ?? []),
        };
    });
    const targets = groups.flatMap((g) => g.rows);
    const total = (key: string) => targets.reduce((sum, r) => sum + (r.values[key] ?? 0), 0);
    const worst = (key: string) =>
        targets
            .filter((r) => r.values[key] !== undefined)
            .reduce<(typeof targets)[number] | undefined>(
                (w, r) => (!w || r.values[key] > w.values[key] ? r : w),
                undefined,
            );
    const slowest = worst("http_req_duration_p99");
    const mostFailing = worst("http_req_failed");
    const firing = (alerts.data?.items ?? []).filter((a) => a.state === "active");
    const quickRuns = [...(runs.data ?? [])].sort((a, b) =>
        (b.metadata.creationTimestamp ?? "").localeCompare(a.metadata.creationTimestamp ?? ""),
    );
    const lastDay = quickRuns.filter(
        // Re-evaluated on each poll's re-render, which is as fresh as it needs to be.
        // oxlint-disable-next-line react/purity
        (r) => Date.now() - Date.parse(r.metadata.creationTimestamp ?? "") < DAY_MS,
    );
    const failedLastDay = lastDay.filter((r) => r.status?.phase === "Failed").length;
    const notReady = (deployments.data ?? []).filter(
        (d) => d.status?.phase && d.status.phase !== "Ready",
    );

    return (
        <Page
            title="Dashboard"
            actions={
                <>
                    <Link className="button" to="/compare">
                        Compare
                    </Link>
                    <Link className="button primary" to="/testcases/new">
                        <Icon name="add" />
                        New test case
                    </Link>
                </>
            }
        >
            <Alert>{deployments.error ?? testCases.error ?? runs.error ?? live.error}</Alert>
            <QueryErrors errors={live.data?.errors} />
            {(firing.length > 0 || notReady.length > 0 || failedLastDay > 0) && (
                <ul className="attention-list" aria-label="Needs attention">
                    {[
                        ...new Map(
                            firing.map((a) => [`${a.cluster}/${a.labels.alertname}`, a]),
                        ).values(),
                    ].map((a) => (
                        <li key={`${a.cluster}/${a.labels.alertname}`}>
                            <Icon name="warning--alt" />
                            <span>
                                <strong>{a.labels.alertname}</strong> on {a.cluster}
                                {a.annotations.summary && (
                                    <span className="muted"> · {a.annotations.summary}</span>
                                )}
                            </span>
                            <Link to="/alerts">View alert</Link>
                        </li>
                    ))}
                    {notReady.map((d) => (
                        <li key={d.metadata.name}>
                            <Icon name="warning--alt" />
                            <span>
                                <strong>{d.metadata.name}</strong> is not ready
                                <span className="muted">
                                    {" · "}
                                    {d.status?.conditions?.find((c) => c.type === "Ready")
                                        ?.message ?? d.status?.phase}
                                </span>
                            </span>
                            <Link to={`/deployments/${d.metadata.name}`}>View deployment</Link>
                        </li>
                    ))}
                    {failedLastDay > 0 && (
                        <li>
                            <Icon name="warning--alt" />
                            <span>
                                <strong>
                                    {failedLastDay} of {lastDay.length} quick runs
                                </strong>{" "}
                                failed in the last 24 hours
                            </span>
                            <Link to="/testruns">View runs</Link>
                        </li>
                    )}
                </ul>
            )}
            <div className="stats">
                <Stat
                    value={live.data ? formatMetricValue(total("http_reqs"), "req/s") : "-"}
                    label="Requests/s"
                    hint={`Across ${targets.length} targets`}
                />
                <Stat
                    value={live.data ? formatMetricValue(total("iterations"), "tx/s") : "-"}
                    label="Transactions/s"
                    hint="Last minute"
                />
                <Stat
                    value={formatMetricValue(slowest?.values.http_req_duration_p99, "s")}
                    label="Slowest request p99"
                    hint={slowest?.deploymentName}
                />
                <Stat
                    value={formatMetricValue(mostFailing?.values.http_req_failed, "ratio")}
                    label="Highest failure rate"
                    hint={mostFailing?.deploymentName}
                />
            </div>

            <div className="section-head">
                <div>
                    <h2>Burn tests</h2>
                </div>
                <Link to="/testcases">All test cases</Link>
            </div>
            {!testCases.data && !testCases.error ? (
                <Loading />
            ) : testCases.data && burnTests.length === 0 ? (
                <Empty>
                    No burn tests running. A Burn test keeps deployments under steady load until you
                    stop it - <Link to="/testcases/new">create one</Link>.
                </Empty>
            ) : (
                groups
                    .filter(({ tc }) => !burnMatrices.some((m) => matrixBurnTests(m).includes(tc)))
                    .map(({ tc, rows, sparklines }) => {
                        const burn = burnStatus(tc);
                        const degraded = rows.filter((r) => r.ready === false).length;
                        return (
                            <div className="group" key={tc.metadata.name}>
                                <div className="group-head">
                                    <span className="row">
                                        <Link
                                            className="title"
                                            to={`/testcases/${tc.metadata.name}`}
                                        >
                                            {tc.metadata.name}
                                        </Link>
                                        {tc.metadata.labels?.[PULL_REQUEST_LABEL] && (
                                            <PullRequestLink labels={tc.metadata.labels} />
                                        )}
                                    </span>
                                    <span className="row muted">
                                        {tc.spec.vus} VUs each
                                        {degraded > 0 ? (
                                            <Badge value="Not ready" />
                                        ) : (
                                            <Badge value="Ready" label={sentence(burn)} />
                                        )}
                                    </span>
                                </div>
                                <TargetTable
                                    rows={rows}
                                    metrics={live.data?.metrics ?? []}
                                    metricKeys={BURN_SUMMARY_METRICS}
                                    loading={live.loading && !live.data}
                                    sparklines={sparklines}
                                    dashboard
                                    baseline={baselineTarget(tc, rows)}
                                />
                            </div>
                        );
                    })
            )}

            {burnMatrices.map((m) => {
                const burn = matrixBurnTests(m)
                    .map((tc) => burnStatus(tc))
                    .find((d) => d !== undefined);
                return (
                    <div className="group" key={m.metadata.name}>
                        <div className="group-head">
                            <span className="row">
                                <Link className="title" to={`/testcases/${m.metadata.name}`}>
                                    {m.metadata.name}
                                </Link>
                                {m.metadata.labels?.[PULL_REQUEST_LABEL] && (
                                    <PullRequestLink labels={m.metadata.labels} />
                                )}
                            </span>
                            <span className="row muted">
                                {m.spec.vus} VUs each
                                <Badge
                                    value={m.status?.phase ?? "Pending"}
                                    label={sentence(burn)}
                                />
                            </span>
                        </div>
                        <MatrixGrid
                            parent={m}
                            results={live.data?.results ?? []}
                            metric={trendMetric}
                            metricKey={TREND_METRIC}
                        />
                    </div>
                );
            })}

            <div className="section-head">
                <h2>Recent quick runs</h2>
                <Link to="/testruns">All runs</Link>
            </div>
            <Table
                rows={runs.data && quickRuns.slice(0, 5)}
                rowKey={(r) => r.metadata.name}
                empty="No quick runs yet."
                columns={[
                    {
                        label: "Run",
                        render: (r) => (
                            <Link className="name" to={`/testruns/${r.metadata.name}`}>
                                {r.metadata.name}
                            </Link>
                        ),
                    },
                    {
                        label: "Test case",
                        render: (r) => (
                            <Link to={`/testcases/${r.spec.testCaseRef.name}`}>
                                {r.spec.testCaseRef.name}
                            </Link>
                        ),
                    },
                    {
                        label: "Target",
                        render: (r) => testRunDeployment(r) ?? <span className="muted">-</span>,
                    },
                    {
                        label: "Phase",
                        render: (r) => <Badge value={r.status?.phase ?? "Pending"} />,
                    },
                    {
                        label: "Started",
                        render: (r) => ago(r.status?.startTime ?? r.metadata.creationTimestamp),
                    },
                ]}
            />
            <div className="section-head">
                <h2>Node placement</h2>
            </div>
            <NodePlacement />
        </Page>
    );
}
