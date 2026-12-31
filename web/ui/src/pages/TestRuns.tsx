import { api } from "../api";
import { ActivityLog } from "../components/ActivityLog";
import { Icon } from "../components/Icon";
import { Menu } from "../components/Menu";
import { MetricsGrid } from "../components/MetricsChart";
import { ObjectYaml } from "../components/ObjectYaml";
import { Badge, ConditionList } from "../components/Status";
import { ago, Alert, confirmAndRun, Empty, Page, Section, Table } from "../components/ui";
import { formatDuration, metricsAnchorFromRuns, newestFirst } from "../format";
import { shellLinkForCluster } from "../shell/links";
import { printReport } from "../theme";
import { hardwareDiffers, testCaseDeployments, testRunDeployment } from "../types";
import { useResource } from "../useResource";

// Test runs are created by "Run now" on a Quick test case, never by hand -
// so this is history plus a read-only view.
import { Link, useParams } from "react-router";

export function TestRunsPage() {
    const runs = useResource(() => api.testRuns(), [], 5000, "TestRun");
    const sorted = runs.data && newestFirst(runs.data);
    return (
        <Page title="Test runs">
            <Alert>{runs.error}</Alert>
            <Table
                rows={sorted}
                rowKey={(r) => r.metadata.name}
                empty="No runs yet - start one with Run now on a Quick test case."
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
                        render: (r) => ago(r.status?.startTime),
                    },
                    {
                        label: "Duration",
                        render: (r) =>
                            r.status?.startTime && r.status.completionTime ? (
                                formatDuration(
                                    (Date.parse(r.status.completionTime) -
                                        Date.parse(r.status.startTime)) /
                                        1000,
                                )
                            ) : (
                                <span className="muted">In progress</span>
                            ),
                    },
                    {
                        label: "",
                        className: "actions",
                        render: (r) => (
                            <Menu label={`Actions for ${r.metadata.name}`}>
                                <button
                                    className="danger"
                                    onClick={() =>
                                        void confirmAndRun(
                                            {
                                                title: "Delete test run",
                                                message: `Delete test run "${r.metadata.name}"?`,
                                                confirmLabel: "Delete",
                                                danger: true,
                                            },
                                            () => api.deleteTestRun(r.metadata.name),
                                            runs.reload,
                                            `Deleted ${r.metadata.name}`,
                                        )
                                    }
                                >
                                    Delete
                                </button>
                            </Menu>
                        ),
                    },
                ]}
            />
        </Page>
    );
}

const SIBLING_WINDOW_MS = 10000;

export function TestRunViewPage() {
    const { name = "" } = useParams();
    const run = useResource(() => api.testRun(name), [name], 5000, "TestRun");
    const testCaseName = run.data?.spec.testCaseRef.name;
    const testCase = useResource(
        () => (testCaseName ? api.testCase(testCaseName) : Promise.resolve(undefined)),
        [testCaseName],
        0,
        "TestCase",
    );
    // The run's own record of its target (testRunDeployment), falling back to
    // the live TestCase's first deployment for a run that hasn't started yet.
    const deploymentName =
        (run.data && testRunDeployment(run.data)) ??
        (testCase.data ? testCaseDeployments(testCase.data.spec)[0]?.name : undefined);
    const deployment = useResource(
        () => (deploymentName ? api.deployment(deploymentName) : Promise.resolve(undefined)),
        [deploymentName],
        0,
        "AuthentikDeployment",
    );
    const cluster =
        testCase.data?.spec.runnerClusterRef?.name ?? deployment.data?.spec.clusterRef?.name;
    const namespace = testCase.data?.metadata.namespace;
    const jobName = run.data?.status?.jobRef?.name;
    // Metrics scoped to exactly this run's own window.
    const anchor = run.data ? metricsAnchorFromRuns([run.data]) : undefined;
    const status = run.data?.status;
    // "Run now" on a multi-deployment TestCase starts one TestRun per target
    // in the same request - siblings are that test case's runs created within
    // a few seconds of this one.
    const testCaseRuns = useResource(
        () => (testCaseName ? api.testRuns(testCaseName) : Promise.resolve([])),
        [testCaseName],
        10000,
        "TestRun",
    );
    const created = Date.parse(run.data?.metadata.creationTimestamp ?? "");
    const batch = (testCaseRuns.data ?? [])
        .filter(
            (r) =>
                Math.abs(Date.parse(r.metadata.creationTimestamp ?? "") - created) <=
                SIBLING_WINDOW_MS,
        )
        .sort((a, b) =>
            (a.spec.deploymentRef?.name ?? "").localeCompare(b.spec.deploymentRef?.name ?? ""),
        );

    const duration =
        status?.startTime && status.completionTime
            ? (Date.parse(status.completionTime) - Date.parse(status.startTime)) / 1000
            : undefined;
    // Why a failed run failed is the one thing to know about it.
    const failure =
        status?.phase === "Failed"
            ? status.conditions?.find((c) => c.status === "False" && c.message)?.message
            : undefined;

    return (
        <Page
            title={name}
            status={run.data && <Badge value={status?.phase ?? "Pending"} />}
            subtitle={
                testCaseName && (
                    <>
                        Run of <Link to={`/testcases/${testCaseName}`}>{testCaseName}</Link>
                        {deploymentName && (
                            <>
                                {" "}
                                against{" "}
                                <Link to={`/deployments/${deploymentName}`}>{deploymentName}</Link>
                            </>
                        )}
                        {status?.startTime && <> · started {ago(status.startTime)}</>}
                        {duration !== undefined && ` · took ${formatDuration(duration)}`}
                    </>
                )
            }
            actions={
                <>
                    {jobName && namespace && (
                        <Link
                            className="button"
                            to={shellLinkForCluster(
                                cluster,
                                `kubectl logs -n ${namespace} job/${jobName} --tail=500`,
                                namespace,
                            )}
                        >
                            <Icon name="terminal" />
                            k6 logs
                        </Link>
                    )}
                    {anchor && <button onClick={printReport}>Report (PDF)</button>}
                </>
            }
        >
            <Alert>{run.error}</Alert>
            <Alert>{failure}</Alert>
            {batch.length > 1 && (
                <nav className="chips" aria-label="Runs started together">
                    <span className="muted">Started together</span>
                    {batch.map((r) => (
                        <Link
                            key={r.metadata.name}
                            className={r.metadata.name === name ? "chip current" : "chip"}
                            aria-current={r.metadata.name === name ? "page" : undefined}
                            to={`/testruns/${r.metadata.name}`}
                        >
                            {r.spec.deploymentRef?.name ?? r.metadata.name}
                            <Badge value={r.status?.phase ?? "Pending"} />
                        </Link>
                    ))}
                    <Link className="push" to={`/testcases/${testCaseName}`}>
                        Compare targets
                    </Link>
                </nav>
            )}
            {hardwareDiffers(batch) && (
                <Alert kind="info">
                    These runs' pods ran on different CPUs, so differences between targets may come
                    from the hardware. Pin the benchmark pools with an Incus target on the workload
                    cluster.
                </Alert>
            )}
            <Section id="metrics" title="Metrics">
                {!anchor || !testCaseName ? (
                    <Empty>Metrics show once the run completes.</Empty>
                ) : (
                    <MetricsGrid
                        testids={[testCaseName]}
                        endSeconds={anchor.endSeconds}
                        rangeSeconds={anchor.rangeSeconds}
                    />
                )}
            </Section>
            {status?.hardware && status.hardware.length > 0 && (
                <Section id="hardware" title="Hardware">
                    <Table
                        rows={status.hardware}
                        rowKey={(h) => `${h.role}/${h.node}`}
                        empty="No hardware recorded."
                        columns={[
                            { label: "Role", render: (h) => h.role },
                            {
                                label: "Node",
                                render: (h) => <span className="mono">{h.node}</span>,
                            },
                            {
                                label: "Incus host",
                                render: (h) => h.host || <span className="muted">-</span>,
                            },
                            {
                                label: "CPU",
                                render: (h) => h.cpuModel || <span className="muted">-</span>,
                            },
                        ]}
                    />
                </Section>
            )}
            {run.data && (
                <Section id="status" title="Status">
                    <ConditionList conditions={status?.conditions} />
                    <ActivityLog path="testruns" name={name} />
                    <ObjectYaml object={run.data} />
                </Section>
            )}
        </Page>
    );
}
