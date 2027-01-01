import { api } from "../api";
import { CodeEditor } from "../components/CodeEditor";
import { Icon } from "../components/Icon";
import { LogBreakdownSection } from "../components/LogBreakdown";
import { MarketingReport } from "../components/MarketingReport";
import { Menu } from "../components/Menu";
import {
    MetricsGrid,
    PostgresCharts,
    ResourceCharts,
    SharedLegend,
    TrendTable,
    WorkerCharts,
} from "../components/MetricsChart";
import { ObjectYaml } from "../components/ObjectYaml";
import { ProfileBreakdownSection } from "../components/ProfileBreakdown";
import { PullRequestLink } from "../components/PullRequestLink";
import { QueryErrors } from "../components/QueryErrors";
import { RestartsWarning } from "../components/Restarts";
import { Rollout } from "../components/Rollout";
import { Badge, ConditionList, StatusBadge } from "../components/Status";
import {
    buildTargetRows,
    burnStatus,
    TARGET_DETAIL_METRICS,
    TARGET_HEADLINE_METRICS,
    TargetKey,
    TargetTable,
} from "../components/Targets";
import { toast } from "../components/Toast";
import { TraceBreakdownSection } from "../components/TraceBreakdown";
import {
    Alert,
    confirmAndRun,
    Empty,
    errorMessage,
    Field,
    formatTimestamp,
    Loading,
    Page,
    Section,
    SectionNav,
    Table,
    TimeRangeSelect,
    Wizard,
    WizardStep,
} from "../components/ui";
import {
    archivedBurnWindow,
    createdBy,
    earliestBurnStart,
    formatDuration,
    metricsAnchorFromRuns,
    parseTimeRange,
    shortTag,
    SINCE_START,
    timeRangeSeconds,
    newestFirst,
} from "../format";
import { k8sNameInput, PULL_REQUEST_LABEL } from "../github";
import { shellLinkForCluster } from "../shell/links";
import {
    isParent,
    nestChildren,
    PARENT_LABEL,
    TestCase,
    TestCaseSpec,
    TestProfile,
    testCaseBaseline,
    testCaseDeployments,
    testRunDeployment,
} from "../types";
import { useResource } from "../useResource";
import { ComparisonForm, ConfigComparisonForm } from "./PullRequestComparison";
import { ParentFields, parentDeployments, TestCaseParentView } from "./TestCaseParent";

import { useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";

/**
 * deploymentsCheckbox offers to also delete the deployments only tc drives -
 * deleting one another test case drives would pull it out from under that
 * test case too. A parent's own are the ones it created for its children.
 * own is empty (and checkbox undefined) when there are none.
 */
function deploymentsCheckbox(tc: TestCase, all: TestCase[]) {
    const drives = isParent(tc)
        ? parentDeployments(tc)
        : testCaseDeployments(tc.spec).map((d) => d.name);
    const usedElsewhere = new Set(
        all
            .filter(
                (other) =>
                    other.metadata.name !== tc.metadata.name &&
                    other.metadata.labels?.[PARENT_LABEL] !== tc.metadata.name,
            )
            .flatMap((other) => testCaseDeployments(other.spec).map((d) => d.name)),
    );
    const own = drives.filter((d) => !usedElsewhere.has(d));
    const shared = drives.length - own.length;
    const checkbox =
        own.length > 0
            ? {
                  label:
                      `Also delete its ${own.length === 1 ? "deployment" : `${own.length} deployments`} (${own.join(", ")})` +
                      (shared > 0 ? ` - ${shared} shared with other test cases stay` : ""),
              }
            : undefined;
    return { own, checkbox };
}

async function setArchived(tc: TestCase, archived: boolean, reload: () => void) {
    const name = tc.metadata.name;
    // Unarchiving never offers it; a failed lookup just skips the offer.
    const { own, checkbox } = archived
        ? deploymentsCheckbox(tc, await api.testCases().catch(() => []))
        : { own: [], checkbox: undefined };
    return confirmAndRun(
        {
            title: archived ? "Archive test case" : "Unarchive test case",
            message: archived
                ? `Archive test case "${name}"? It stops running but stays listed with its past runs.`
                : `Unarchive test case "${name}"?${tc.spec.profile === "Burn" ? " Its burn starts again." : ""}`,
            confirmLabel: archived ? "Archive" : "Unarchive",
            checkbox,
        },
        async (withDeployments) => {
            await api.updateTestCase(name, { spec: { ...tc.spec, archived } });
            if (withDeployments) {
                await Promise.all(own.map((d) => api.deleteDeployment(d)));
            }
        },
        reload,
        archived ? `Archived ${name}` : `Unarchived ${name}`,
    );
}

export function TestCasesPage() {
    const [archived, setShowArchived] = useState(false);
    const testCases = useResource(() => api.testCases(), [], 5000, "TestCase");

    function deleteTestCase(tc: TestCase) {
        const name = tc.metadata.name;
        const { own, checkbox } = deploymentsCheckbox(tc, testCases.data ?? []);
        return confirmAndRun(
            {
                title: "Delete test case",
                message: `Delete test case "${name}"?`,
                confirmLabel: "Delete",
                danger: true,
                checkbox,
            },
            async (withDeployments) => {
                await api.deleteTestCase(name);
                if (withDeployments) {
                    await Promise.all(own.map((d) => api.deleteDeployment(d)));
                }
            },
            testCases.reload,
            `Deleted ${name}`,
        );
    }

    async function runNow(name: string) {
        try {
            const runs = await api.runTestCase(name);
            toast.success(
                runs.length > 1
                    ? `Started ${runs.length} test runs (one per deployment)`
                    : `Started test run ${runs[0]?.metadata.name ?? ""}`,
            );
        } catch (err) {
            toast.error(errorMessage(err));
        }
    }

    function table(rows: TestCase[] | undefined, empty: string, archived = false) {
        const nested = rows && nestChildren(rows);
        return (
            <Table
                rows={nested}
                rowKey={({ tc }) => tc.metadata.name}
                empty={empty}
                columns={[
                    {
                        label: "Name",
                        render: ({ tc, depth }) => (
                            <span className="row nowrap" style={{ paddingLeft: depth * 24 }}>
                                <Link className="name" to={`/testcases/${tc.metadata.name}`}>
                                    {tc.metadata.name}
                                </Link>
                                {tc.metadata.labels?.[PULL_REQUEST_LABEL] && (
                                    <PullRequestLink labels={tc.metadata.labels} />
                                )}
                            </span>
                        ),
                    },
                    // An archived test case's deployments are usually deleted.
                    ...(archived
                        ? []
                        : [
                              {
                                  label: "Targets",
                                  render: ({ tc }: { tc: TestCase }) =>
                                      isParent(tc) ? (
                                          <span className="muted">
                                              {(tc.spec.variants ?? [])
                                                  .map((v) => v.name)
                                                  .join(" vs ")}
                                          </span>
                                      ) : (
                                          <span className="nowrap">
                                              {testCaseDeployments(tc.spec).map((ref, i) => (
                                                  <span key={ref.name}>
                                                      {i > 0 && ", "}
                                                      <Link to={`/deployments/${ref.name}`}>
                                                          {ref.name}
                                                      </Link>
                                                  </span>
                                              ))}
                                          </span>
                                      ),
                              },
                          ]),
                    {
                        label: "Template",
                        render: ({ tc }) =>
                            isParent(tc) ? (
                                (tc.spec.templates ?? []).join(", ")
                            ) : tc.spec.inline !== undefined ? (
                                <em>inline</em>
                            ) : (
                                (tc.spec.template ?? "-")
                            ),
                    },
                    {
                        label: "Load",
                        render: ({ tc }) => (
                            <span className="nowrap">
                                {tc.spec.profile} · {tc.spec.vus} VUs
                            </span>
                        ),
                    },
                    {
                        label: "Created by",
                        render: ({ tc }) =>
                            tc.metadata.labels?.[PARENT_LABEL] ? (
                                <span className="muted nowrap">
                                    {tc.metadata.labels[PARENT_LABEL]}
                                </span>
                            ) : (
                                createdBy(tc.metadata)
                            ),
                    },
                    {
                        label: "Status",
                        render: ({ tc }) => (
                            <StatusBadge
                                kind="testcase"
                                name={tc.metadata.name}
                                namespace={tc.metadata.namespace}
                                phase={tc.status?.phase}
                                conditions={tc.status?.conditions}
                            />
                        ),
                    },
                    {
                        label: "",
                        className: "actions",
                        render: ({ tc }) => (
                            <span className="row nowrap end">
                                {tc.spec.profile === "Quick" &&
                                    !tc.spec.archived &&
                                    !isParent(tc) && (
                                        <button
                                            className="small"
                                            onClick={() => void runNow(tc.metadata.name)}
                                        >
                                            <Icon name="play" />
                                            Run
                                        </button>
                                    )}
                                <Menu label={`Actions for ${tc.metadata.name}`}>
                                    <Link to={`/testcases/${tc.metadata.name}/edit`}>Edit</Link>
                                    <button
                                        onClick={() =>
                                            void setArchived(
                                                tc,
                                                !tc.spec.archived,
                                                testCases.reload,
                                            )
                                        }
                                    >
                                        {tc.spec.archived ? "Unarchive" : "Archive"}
                                    </button>
                                    {tc.spec.archived && (
                                        <>
                                            <hr />
                                            <button
                                                className="danger"
                                                onClick={() => void deleteTestCase(tc)}
                                            >
                                                Delete
                                            </button>
                                        </>
                                    )}
                                </Menu>
                            </span>
                        ),
                    },
                ]}
            />
        );
    }

    return (
        <Page
            title="Test cases"
            actions={
                <>
                    <Link className="button primary" to="/testcases/new">
                        <Icon name="add" />
                        New test case
                    </Link>
                </>
            }
        >
            <Alert>{testCases.error}</Alert>
            <div className="tabs" role="group" aria-label="Show">
                {([false, true] as const).map((a) => (
                    <button
                        key={String(a)}
                        type="button"
                        className={archived === a ? "on" : undefined}
                        aria-pressed={archived === a}
                        onClick={() => setShowArchived(a)}
                    >
                        {a ? "Archived" : "Active"}
                        <span className="count">
                            {testCases.data?.filter((tc) => Boolean(tc.spec.archived) === a).length}
                        </span>
                    </button>
                ))}
            </div>
            {table(
                testCases.data &&
                    (archived ? newestFirst : (x: TestCase[]) => x)(
                        testCases.data.filter((tc) => Boolean(tc.spec.archived) === archived),
                    ),
                archived ? "No archived test cases." : "No active test cases.",
                archived,
            )}
        </Page>
    );
}

const INLINE_TEMPLATE = "__inline__";

const PROFILES: { value: TestProfile; title: string; description: string }[] = [
    {
        value: "Burn",
        title: "Burn",
        description:
            "Keeps every target under steady load until you stop it, starting all of them at the same moment once each is ready. Change a deployment while it runs and watch the difference live.",
    },
    {
        value: "Quick",
        title: "Quick",
        description:
            "A bounded number of logins per virtual user, started with Run now - one test run per target.",
    },
];

function emptySpec(): TestCaseSpec {
    return {
        deploymentRefs: [],
        template: "login",
        profile: "Burn",
        vus: 8,
        iterations: 1000,
        flow: "default-authentication-flow",
        quickDuration: "150s",
        burnDuration: "8760h",
        traceSampleRate: "0.01",
    };
}

function TestCaseForm({ existing, kindStep }: { existing?: TestCase; kindStep?: WizardStep }) {
    const navigate = useNavigate();
    const deployments = useResource(() => api.deployments(), [], 0);
    const templates = useResource(() => api.testCaseTemplates(), [], 0);
    const [name, setName] = useState(existing?.metadata.name ?? "");
    const [spec, setSpec] = useState<TestCaseSpec>(existing?.spec ?? emptySpec());
    const [error, setError] = useState<string>();
    const [saving, setSaving] = useState(false);
    // A parent is only created by the comparison pages, but edited here.
    const parent = existing !== undefined && isParent(existing);

    const patch = (changes: Partial<TestCaseSpec>) =>
        setSpec((current) => ({ ...current, ...changes }));

    const selectedDeployments = testCaseDeployments(spec).map((r) => r.name);
    function toggleDeployment(deploymentName: string) {
        const next = selectedDeployments.includes(deploymentName)
            ? selectedDeployments.filter((n) => n !== deploymentName)
            : [...selectedDeployments, deploymentName];
        // Always write deploymentRefs going forward and drop the deprecated
        // singular field, even if it's what this TestCase was loaded with -
        // any edit through this form migrates it cleanly.
        patch({
            deploymentRefs: next.map((n) => ({ name: n })),
            deploymentRef: undefined,
            baselineRef:
                spec.baselineRef && next.includes(spec.baselineRef.name)
                    ? spec.baselineRef
                    : undefined,
        });
    }
    const baselineChoice = testCaseBaseline(spec);

    // scriptConfigMapRef (bring-your-own ConfigMap) is a power-user escape
    // hatch deliberately not offered here - it survives a save untouched.
    const scriptChoice = spec.inline !== undefined ? INLINE_TEMPLATE : (spec.template ?? "login");

    async function save() {
        setSaving(true);
        setError(undefined);
        try {
            const savedName = existing?.metadata.name ?? name;
            if (existing) {
                await api.updateTestCase(savedName, { spec });
                toast.success(`Saved ${savedName}`);
            } else {
                await api.createTestCase({ metadata: { name }, spec });
                toast.success(`Created ${savedName}`);
            }
            navigate(`/testcases/${savedName}`);
        } catch (err) {
            setError(errorMessage(err));
            setSaving(false);
        }
    }

    const steps: WizardStep[] = [
        ...(kindStep ? [kindStep] : []),
        {
            label: "Targets",
            validate: () =>
                !parent && selectedDeployments.length === 0
                    ? "Select at least one deployment to drive"
                    : undefined,
            body: (
                <div className="fields">
                    <Field label="Name" help="Also the k6 testid every metric is split on">
                        <input
                            required
                            value={name}
                            disabled={Boolean(existing)}
                            onChange={(e) => setName(k8sNameInput(e.target.value))}
                        />
                    </Field>
                    {!parent && (
                        <div className="field wide">
                            <span id="targets-label">Target deployments</span>
                            <div className="checklist" role="group" aria-labelledby="targets-label">
                                {(deployments.data ?? []).map((d) => (
                                    <label key={d.metadata.name}>
                                        <input
                                            type="checkbox"
                                            checked={selectedDeployments.includes(d.metadata.name)}
                                            onChange={() => toggleDeployment(d.metadata.name)}
                                        />
                                        <span className="mono" title={d.metadata.name}>
                                            {d.metadata.name}
                                        </span>
                                        <span className="meta" title={d.spec.authentik?.tag}>
                                            {d.spec.authentik?.tag
                                                ? shortTag(d.spec.authentik.tag)
                                                : "chart default"}
                                        </span>
                                    </label>
                                ))}
                                {deployments.data?.length === 0 && (
                                    <span className="muted">No deployments yet.</span>
                                )}
                            </div>
                            <span className="help">
                                Same script and load against each, tagged with its own k6 target.
                                Pick two or more to compare versions or setups side by side; Run now
                                starts one test run per target.
                            </span>
                        </div>
                    )}
                    {!parent && selectedDeployments.length > 1 && (
                        <Field label="Baseline" help="The target the others are compared against">
                            <select
                                value={baselineChoice}
                                onChange={(e) => patch({ baselineRef: { name: e.target.value } })}
                            >
                                {selectedDeployments.map((n) => (
                                    <option key={n} value={n}>
                                        {n}
                                    </option>
                                ))}
                            </select>
                        </Field>
                    )}
                </div>
            ),
        },
        {
            label: "Script",
            validate: () =>
                parent && !spec.templates?.length ? "Pick at least one template" : undefined,
            body: parent ? (
                <ParentFields spec={spec} patch={patch} />
            ) : (
                <>
                    <div className="fields">
                        <Field
                            label="Template"
                            help={<Link to="/testcasetemplates">Manage test case templates</Link>}
                        >
                            <select
                                value={scriptChoice}
                                onChange={(e) => {
                                    const value = e.target.value;
                                    if (value === INLINE_TEMPLATE) {
                                        patch({
                                            inline: spec.inline ?? "",
                                            template: undefined,
                                        });
                                    } else {
                                        patch({ template: value, inline: undefined });
                                    }
                                }}
                            >
                                {(templates.data ?? []).map((t) => (
                                    <option key={t.metadata.name} value={t.metadata.name}>
                                        {t.metadata.name}
                                        {t.spec.description ? ` - ${t.spec.description}` : ""}
                                    </option>
                                ))}
                                <option value={INLINE_TEMPLATE}>Custom - inline k6 script</option>
                            </select>
                        </Field>
                        <Field label="Flow slug">
                            <input
                                value={spec.flow ?? ""}
                                placeholder="default-authentication-flow"
                                onChange={(e) => patch({ flow: e.target.value })}
                            />
                        </Field>
                    </div>
                    {scriptChoice === INLINE_TEMPLATE && (
                        <>
                            <p className="muted">
                                Inline k6 script (TypeScript), stored on this TestCase.
                            </p>
                            <CodeEditor
                                language="typescript"
                                value={spec.inline ?? ""}
                                onChange={(v) => patch({ inline: v })}
                            />
                        </>
                    )}
                </>
            ),
        },
        {
            label: "Load",
            body: (
                <>
                    <div className="choice-cards" role="radiogroup" aria-label="Profile">
                        {PROFILES.map((p) => (
                            <label className="choice-card" key={p.value}>
                                <input
                                    type="radio"
                                    name="profile"
                                    value={p.value}
                                    checked={spec.profile === p.value}
                                    onChange={() => patch({ profile: p.value })}
                                />
                                <span>
                                    <strong>{p.title}</strong>
                                    <span className="muted">{p.description}</span>
                                </span>
                            </label>
                        ))}
                    </div>
                    <div className="fields">
                        <Field label="Virtual users">
                            <input
                                type="number"
                                min={1}
                                value={spec.vus}
                                onChange={(e) => patch({ vus: Number(e.target.value) })}
                            />
                        </Field>
                        <Field
                            label="Fixed rate (per second)"
                            help="Starts this many iterations per second for the whole time limit, however slow authentik answers; virtual users become the concurrency cap. Empty runs a fixed number of logins per virtual user."
                        >
                            <input
                                type="number"
                                min={1}
                                value={spec.rate ?? ""}
                                onChange={(e) =>
                                    patch({
                                        rate: e.target.value ? Number(e.target.value) : undefined,
                                    })
                                }
                            />
                        </Field>
                        {spec.profile === "Quick" ? (
                            <>
                                <Field label="Logins per virtual user">
                                    <input
                                        type="number"
                                        min={1}
                                        value={spec.iterations ?? 1000}
                                        onChange={(e) =>
                                            patch({ iterations: Number(e.target.value) })
                                        }
                                    />
                                </Field>
                                <Field
                                    label="Time limit"
                                    help="Caps a run that cannot finish its logins"
                                >
                                    <input
                                        value={spec.quickDuration ?? ""}
                                        placeholder="150s"
                                        onChange={(e) => patch({ quickDuration: e.target.value })}
                                    />
                                </Field>
                            </>
                        ) : (
                            <Field
                                label="Time limit"
                                help="The load stops after this long under load"
                            >
                                <input
                                    value={spec.burnDuration ?? ""}
                                    placeholder="8760h"
                                    onChange={(e) => patch({ burnDuration: e.target.value })}
                                />
                            </Field>
                        )}
                    </div>
                </>
            ),
        },
        {
            label: existing ? "Options" : "Review",
            body: (
                <>
                    <div className="fields">
                        <Field label="Trace sample rate">
                            <input
                                value={spec.traceSampleRate ?? ""}
                                placeholder="0.01"
                                onChange={(e) => patch({ traceSampleRate: e.target.value })}
                            />
                        </Field>
                        <Field
                            label="Seed"
                            help="Fixes randomized scripts' sequence; defaults to a hash of the name"
                        >
                            <input
                                type="number"
                                min={0}
                                max={4294967295}
                                value={spec.seed ?? ""}
                                placeholder="auto"
                                onChange={(e) =>
                                    patch({
                                        seed:
                                            e.target.value === ""
                                                ? undefined
                                                : Number(e.target.value),
                                    })
                                }
                            />
                        </Field>
                    </div>
                    {!existing && (
                        <dl className="summary">
                            <dt>Name</dt>
                            <dd className="mono">{name || "-"}</dd>
                            <dt>Targets</dt>
                            <dd className="mono">
                                {selectedDeployments.join(", ") || "-"}
                                {selectedDeployments.length > 1 && ` (baseline ${baselineChoice})`}
                            </dd>
                            <dt>Script</dt>
                            <dd className="mono">
                                {scriptChoice === INLINE_TEMPLATE
                                    ? "inline k6 script"
                                    : scriptChoice}
                                {spec.flow && ` · ${spec.flow}`}
                            </dd>
                            <dt>Load</dt>
                            <dd>
                                {spec.profile} · {spec.vus} virtual users
                                {spec.rate
                                    ? ` · ${spec.rate}/s for ${spec.profile === "Quick" ? spec.quickDuration || "150s" : spec.burnDuration || "8760h"}`
                                    : spec.profile === "Quick"
                                      ? ` · ${spec.iterations ?? 1000} logins each, up to ${spec.quickDuration || "150s"}`
                                      : ` · up to ${spec.burnDuration || "8760h"}`}
                            </dd>
                        </dl>
                    )}
                </>
            ),
        },
    ];
    return (
        <Page title={existing ? `Edit ${existing.metadata.name}` : "New test case"}>
            <Wizard
                steps={steps}
                editing={Boolean(existing)}
                saving={saving}
                submitLabel={existing ? "Save changes" : "Create test case"}
                error={error}
                onSubmit={() => void save()}
            />
        </Page>
    );
}

type CreateKind = "deployments" | "pr" | "branch" | "config";

const KINDS: { value: CreateKind; title: string; description: string }[] = [
    {
        value: "deployments",
        title: "Existing deployments",
        description: "Load one or more deployments you already have.",
    },
    {
        value: "pr",
        title: "Compare a pull request",
        description: "A PR build against its base branch or a release.",
    },
    {
        value: "branch",
        title: "Compare a branch",
        description: "A branch build, such as main, against a stable release.",
    },
    {
        value: "config",
        title: "Compare a config option",
        description: "One build under different settings.",
    },
];

export function TestCaseCreatePage({ initialKind = "deployments" }: { initialKind?: CreateKind }) {
    const [kind, setKind] = useState(initialKind);
    const kindStep: WizardStep = {
        label: "Kind",
        question: "What do you want to test?",
        body: (
            <div className="choice-cards" role="radiogroup" aria-label="Kind">
                {KINDS.map((k) => (
                    <label className="choice-card" key={k.value}>
                        <input
                            type="radio"
                            name="kind"
                            checked={kind === k.value}
                            onChange={() => setKind(k.value)}
                        />
                        <span>
                            <strong>{k.title}</strong>
                            <span className="muted">{k.description}</span>
                        </span>
                    </label>
                ))}
            </div>
        ),
    };
    if (kind === "config") {
        return <ConfigComparisonForm kindStep={kindStep} />;
    }
    return kind === "deployments" ? (
        <TestCaseForm kindStep={kindStep} />
    ) : (
        <ComparisonForm key={kind} mode={kind} kindStep={kindStep} />
    );
}

export const PullRequestCreatePage = () => <TestCaseCreatePage initialKind="pr" />;
export const BranchCreatePage = () => <TestCaseCreatePage initialKind="branch" />;

export function TestCaseEditPage() {
    const { name = "" } = useParams();
    const existing = useResource(() => api.testCase(name), [name], 0);
    if (existing.error) {
        return (
            <Page title="Edit test case">
                <Alert>{existing.error}</Alert>
            </Page>
        );
    }
    return existing.data ? <TestCaseForm key={name} existing={existing.data} /> : null;
}

// Until a burn has started there's no start to range from.
const FALLBACK_TIMELINE_RANGE = "6h";

const SECTIONS = [
    { id: "targets", label: "Overview" },
    { id: "tracing", label: "Tracing" },
    { id: "profiling", label: "Profiling" },
    { id: "logs", label: "Logs" },
    { id: "worker", label: "Worker" },
    { id: "postgres", label: "Postgres" },
    { id: "resources", label: "Resources" },
    { id: "status", label: "Status" },
];
const ROLLING_OUT_SECTIONS = [SECTIONS.at(-1)!, ...SECTIONS.slice(0, -1)];

export function TestCaseViewPage() {
    const { name = "" } = useParams();
    const testCase = useResource(() => api.testCase(name), [name], 10000, "TestCase");
    return testCase.data && isParent(testCase.data) ? (
        <TestCaseParentView testCase={testCase} />
    ) : (
        <TestCaseLeafView testCase={testCase} />
    );
}

function TestCaseLeafView({ testCase }: { testCase: ReturnType<typeof useResource<TestCase>> }) {
    const { name = "" } = useParams();
    const deployments = useResource(() => api.deployments(), [], 30000, "AuthentikDeployment");
    const runs = useResource(() => api.testRuns(name), [name], 10000, "TestRun");
    const tc = testCase.data;
    const profile = tc?.spec.profile;

    // The time range lives in the URL, so a view can be shared exactly as
    // configured; the baseline is stored on the TestCase itself.
    const [params, setParams] = useSearchParams();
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
    // An archived burn's charts end when it stopped (plus a minute for k6's
    // last remote-write push) and never reach back before it started.
    const archivedWindow = tc && profile === "Burn" ? archivedBurnWindow(tc) : undefined;
    const burnStart = archivedWindow
        ? archivedWindow.start
        : tc
          ? earliestBurnStart([tc])
          : undefined;
    const burnEnd = archivedWindow ? Math.floor(archivedWindow.end) + 60 : undefined;
    const defaultTimelineRange = burnStart !== undefined ? SINCE_START : FALLBACK_TIMELINE_RANGE;
    const timelineRangeValue = parseTimeRange(params.get("range"), defaultTimelineRange, burnStart);
    let timelineRange = timeRangeSeconds(timelineRangeValue, burnStart, burnEnd);
    if (burnStart !== undefined && burnEnd !== undefined) {
        timelineRange = Math.min(timelineRange, timeRangeSeconds(SINCE_START, burnStart, burnEnd));
    }

    const sortedRuns = [...(runs.data ?? [])].sort((a, b) =>
        (b.metadata.creationTimestamp ?? "").localeCompare(a.metadata.creationTimestamp ?? ""),
    );
    // Burn runs continuously, so "now" is right for it; a Quick test's data
    // ends with its latest completed run.
    const anchor = profile === "Quick" ? metricsAnchorFromRuns(runs.data ?? []) : undefined;
    const metricsEnd = profile === "Quick" ? anchor?.endSeconds : burnEnd;
    const summaryWindow = profile === "Quick" ? "5m" : `${timelineRange}s`;
    const summary = useResource(
        () =>
            profile
                ? api.compare([name], summaryWindow, metricsEnd, true)
                : Promise.resolve(undefined),
        [name, profile, summaryWindow, metricsEnd],
        15000,
    );
    const rows = tc ? buildTargetRows(tc, summary.data?.results ?? [], deployments.data ?? []) : [];
    // Until the test case and every deployment it drives are Ready, the
    // status section (what each is waiting on) moves above everything else.
    const targetDeployments = rows.flatMap((r) => (r.deployment ? [r.deployment] : []));
    const rollingOut =
        !!tc &&
        !tc.spec.archived &&
        // Completed is where a burn ends, not a rollout in progress.
        ((tc.status?.phase !== "Ready" && tc.status?.phase !== "Completed") ||
            targetDeployments.some((d) => d.status?.phase !== "Ready"));
    // pendingBaseline shows a picked baseline (a deployment name) right away,
    // until the reloaded TestCase carries it.
    const [pendingBaseline, setPendingBaseline] = useState<string>();
    const storedBaseline = tc ? testCaseBaseline(tc.spec) : undefined;
    if (pendingBaseline !== undefined && tc?.spec.baselineRef?.name === pendingBaseline) {
        setPendingBaseline(undefined);
    }
    const baselineDeployment = pendingBaseline ?? storedBaseline;
    const baseline = (rows.find((r) => r.deploymentName === baselineDeployment) ?? rows[0])?.target;

    async function saveBaseline(target: string) {
        const row = rows.find((r) => r.target === target);
        if (!tc || !row || row.deploymentName === baselineDeployment) {
            return;
        }
        setPendingBaseline(row.deploymentName);
        try {
            await api.updateTestCase(name, {
                spec: { ...tc.spec, baselineRef: { name: row.deploymentName } },
            });
            testCase.reload();
        } catch (err) {
            setPendingBaseline(undefined);
            toast.error(errorMessage(err));
        }
    }
    const burn = tc && profile === "Burn" ? burnStatus(tc) : undefined;
    const burnedFor =
        archivedWindow?.start !== undefined
            ? formatDuration(archivedWindow.end - archivedWindow.start)
            : undefined;

    const [reportOpen, setReportOpen] = useState(false);
    const [busy, setBusy] = useState(false);
    const [actionError, setActionError] = useState<string>();

    async function runNow() {
        setBusy(true);
        setActionError(undefined);
        try {
            const started = await api.runTestCase(name);
            toast.success(
                started.length > 1
                    ? `Started ${started.length} test runs, one per target`
                    : "Started test run",
            );
            runs.reload();
        } catch (err) {
            setActionError(errorMessage(err));
        } finally {
            setBusy(false);
        }
    }

    function switchToQuick() {
        if (!tc) {
            return;
        }
        void confirmAndRun(
            {
                title: "Switch to Quick",
                message: `Stop the burn on all ${rows.length} target(s) by switching "${name}" to Quick?`,
                confirmLabel: "Switch",
            },
            () => api.updateTestCase(name, { spec: { ...tc.spec, profile: "Quick" } }),
            testCase.reload,
            `Switched ${name} to Quick`,
        );
    }

    const statusSection = (
        <Section
            id="status"
            title="Status"
            description="Conditions, each target's rollout, recent events and the full object."
        >
            {tc && (
                <>
                    <ConditionList conditions={tc.status?.conditions} />
                    <Rollout deployments={targetDeployments} testCase={tc} />
                </>
            )}
            <ObjectYaml object={tc} />
        </Section>
    );

    return (
        <Page
            title={name}
            status={
                tc && (
                    <StatusBadge
                        kind="testcase"
                        name={name}
                        namespace={tc.metadata.namespace}
                        phase={tc.status?.phase}
                        conditions={tc.status?.conditions}
                    />
                )
            }
            subtitle={
                tc && (
                    <>
                        {tc.spec.profile} · {rows.length} {rows.length === 1 ? "target" : "targets"}{" "}
                        · {tc.spec.vus} VUs
                        {rows.length > 1 ? " each" : ""} ·{" "}
                        {tc.spec.inline !== undefined
                            ? "inline script"
                            : `template ${tc.spec.template ?? "login"}`}
                        {burn && ` · ${burn}`}
                        {burnedFor && ` · burned for ${burnedFor}`}
                        {tc.metadata.labels?.[PARENT_LABEL] && (
                            <>
                                {" · part of "}
                                <Link to={`/testcases/${tc.metadata.labels[PARENT_LABEL]}`}>
                                    {tc.metadata.labels[PARENT_LABEL]}
                                </Link>
                            </>
                        )}
                        {tc.metadata.labels?.[PULL_REQUEST_LABEL] && (
                            <>
                                {" · "}
                                <PullRequestLink labels={tc.metadata.labels} full />
                            </>
                        )}
                    </>
                )
            }
            actions={
                <>
                    {profile === "Quick" && !tc?.spec.archived && (
                        <button className="primary" disabled={busy} onClick={() => void runNow()}>
                            {busy ? "Starting…" : "Run now"}
                        </button>
                    )}
                    {tc && <button onClick={() => setReportOpen(true)}>Report</button>}
                    <Link className="button" to={`/testcases/${name}/edit`}>
                        Edit
                    </Link>
                    {profile === "Burn" && !tc?.spec.archived && (
                        <button onClick={switchToQuick}>Stop burn</button>
                    )}
                    {tc && (
                        <Menu label="More actions">
                            <button
                                onClick={() =>
                                    void setArchived(tc, !tc.spec.archived, testCase.reload)
                                }
                            >
                                {tc.spec.archived ? "Unarchive" : "Archive"}
                            </button>
                        </Menu>
                    )}
                </>
            }
        >
            <Alert>{testCase.error ?? actionError ?? summary.error}</Alert>
            <SectionNav
                sections={rollingOut ? ROLLING_OUT_SECTIONS : SECTIONS}
                end={
                    <>
                        {rows.length > 1 &&
                            rows.map((r) => (
                                <span className="legend-key" key={r.target}>
                                    <TargetKey index={r.index} />
                                    {r.deploymentName}
                                </span>
                            ))}
                        {profile === "Burn" && (
                            <TimeRangeSelect
                                value={timelineRangeValue}
                                sinceStartLabel={
                                    burnStart !== undefined ? "Since burn start" : undefined
                                }
                                onChange={(v) =>
                                    updateParams({
                                        range: v === defaultTimelineRange ? undefined : v,
                                    })
                                }
                            />
                        )}
                    </>
                }
            />
            {rollingOut && statusSection}

            <SharedLegend.Provider value={rows.length > 1}>
                <QueryErrors errors={summary.data?.errors} />
                <RestartsWarning testids={[name]} period={summaryWindow} endSeconds={metricsEnd} />
                <Section
                    id="targets"
                    hideTitle={profile !== "Quick"}
                    title="Overview"
                    loading={summary.loading && summary.data !== undefined}
                    description={
                        profile === "Quick"
                            ? anchor
                                ? `The last 5 minutes of the latest completed run (${new Date(anchor.endSeconds * 1000).toLocaleString()}).`
                                : "Shows once a run has completed."
                            : undefined
                    }
                >
                    {!tc ? (
                        !testCase.error && <Loading />
                    ) : rows.length === 0 ? (
                        <Empty>
                            This test case has no target deployments - edit it to pick at least one.
                        </Empty>
                    ) : (
                        <>
                            <TargetTable
                                rows={rows}
                                metrics={summary.data?.metrics ?? []}
                                metricKeys={TARGET_HEADLINE_METRICS}
                                loading={summary.loading && !summary.data}
                                baseline={baseline}
                                onBaseline={(target) => void saveBaseline(target)}
                                actions={(row) => {
                                    const cluster =
                                        tc?.spec.runnerClusterRef?.name ??
                                        row.deployment?.spec.clusterRef?.name;
                                    return (
                                        row.burnWorkload &&
                                        tc?.metadata.namespace && (
                                            <Link
                                                to={shellLinkForCluster(
                                                    cluster,
                                                    `kubectl logs -n ${tc.metadata.namespace} deploy/${row.burnWorkload} -f --tail=200`,
                                                    tc.metadata.namespace,
                                                )}
                                            >
                                                Open k6 logs in shell
                                            </Link>
                                        )
                                    );
                                }}
                            />
                            <details>
                                <summary>CPU per transaction and errors</summary>
                                <TargetTable
                                    rows={rows}
                                    metrics={summary.data?.metrics ?? []}
                                    metricKeys={TARGET_DETAIL_METRICS}
                                    loading={summary.loading && !summary.data}
                                    baseline={baseline}
                                    compact
                                />
                            </details>
                        </>
                    )}

                    {profile === "Quick" && (
                        <>
                            <h3>Runs</h3>
                            <Table
                                rows={runs.data && sortedRuns.slice(0, 10)}
                                rowKey={(r) => r.metadata.name}
                                empty="No runs yet."
                                columns={[
                                    {
                                        label: "Run",
                                        render: (r) => (
                                            <Link to={`/testruns/${r.metadata.name}`}>
                                                {r.metadata.name}
                                            </Link>
                                        ),
                                    },
                                    {
                                        label: "Target",
                                        render: (r) =>
                                            testRunDeployment(r) ?? (
                                                <span className="muted">-</span>
                                            ),
                                    },
                                    {
                                        label: "Phase",
                                        render: (r) => (
                                            <Badge value={r.status?.phase ?? "Pending"} />
                                        ),
                                    },
                                    {
                                        label: "Started",
                                        render: (r) =>
                                            formatTimestamp(
                                                r.status?.startTime ?? r.metadata.creationTimestamp,
                                            ),
                                    },
                                    {
                                        label: "Completed",
                                        render: (r) => formatTimestamp(r.status?.completionTime),
                                    },
                                ]}
                            />
                        </>
                    )}

                    {profile === "Quick" && !anchor && (runs.data?.length ?? 0) > 0 && (
                        <Alert kind="info">
                            Latest run is still in progress - metrics will show once it completes.
                        </Alert>
                    )}
                    {profile === "Burn" && (
                        <TrendTable
                            testids={[name]}
                            endSeconds={metricsEnd}
                            rangeSeconds={timelineRange}
                        />
                    )}
                    <MetricsGrid
                        testids={[name]}
                        endSeconds={metricsEnd}
                        rangeSeconds={profile === "Quick" ? anchor?.rangeSeconds : timelineRange}
                    />
                </Section>

                {tc && <TraceBreakdownSection testid={name} rows={rows} baseline={baseline} />}
                {tc && <ProfileBreakdownSection testid={name} rows={rows} baseline={baseline} />}
                {tc && <LogBreakdownSection testid={name} rows={rows} baseline={baseline} />}

                <Section id="worker" title="Worker">
                    <WorkerCharts
                        deployments={rows.map((r) => r.deploymentName)}
                        baseline={rows.find((r) => r.target === baseline)?.deploymentName}
                        endSeconds={metricsEnd}
                        rangeSeconds={profile === "Quick" ? anchor?.rangeSeconds : timelineRange}
                    />
                </Section>

                <Section
                    id="postgres"
                    title="Postgres"
                    description="External databases aren't monitored."
                >
                    <PostgresCharts
                        deployments={rows
                            .filter(
                                (r) =>
                                    r.deployment && r.deployment.spec.postgres.mode !== "External",
                            )
                            .map((r) => r.deploymentName)}
                        endSeconds={metricsEnd}
                        rangeSeconds={profile === "Quick" ? anchor?.rangeSeconds : timelineRange}
                    />
                </Section>

                <Section id="resources" title="Resources">
                    <ResourceCharts
                        testids={[name]}
                        baseline={baseline}
                        endSeconds={metricsEnd}
                        rangeSeconds={profile === "Quick" ? anchor?.rangeSeconds : timelineRange}
                    />
                </Section>
            </SharedLegend.Provider>
            {!rollingOut && statusSection}
            {reportOpen && tc && (
                <MarketingReport
                    name={name}
                    subtitle={`${rows.map((r) => r.target).join(" vs ")} · ${tc.spec.vus} VUs${rows.length > 1 ? " each" : ""}`}
                    sources={[{ testid: name, label: name, rows }]}
                    names={rows.map((r) => r.target)}
                    baseline={Math.max(
                        0,
                        rows.findIndex((r) => r.target === baseline),
                    )}
                    endSeconds={metricsEnd}
                    rangeSeconds={profile === "Quick" ? anchor?.rangeSeconds : timelineRange}
                    onClose={() => setReportOpen(false)}
                />
            )}
        </Page>
    );
}
