import { api, MANAGEMENT_CLUSTER } from "../api";
import { ActivityLog } from "../components/ActivityLog";
import { CodeEditor } from "../components/CodeEditor";
import { Icon } from "../components/Icon";
import { Menu } from "../components/Menu";
import { MetricsGrid, PostgresCharts, WorkerCharts } from "../components/MetricsChart";
import { ObjectYaml } from "../components/ObjectYaml";
import { NodePlacement } from "../components/Placement";
import { PullRequestLink } from "../components/PullRequestLink";
import { Rollout } from "../components/Rollout";
import { ShellCommand, ShellLinks } from "../components/ShellLinks";
import { ConditionList, StatusBadge } from "../components/Status";
import { toast } from "../components/Toast";
import {
    Alert,
    confirmAndRun,
    Empty,
    errorMessage,
    Field,
    Page,
    Section,
    SectionNav,
    Table,
    TimeRangeSelect,
} from "../components/ui";
import {
    createdBy,
    earliestBurnStart,
    parseTimeRange,
    shortTag,
    targetNameOf,
    timeRangeSeconds,
} from "../format";
import {
    DEV_IMAGE,
    fetchLatestDevImageTag,
    k8sNameInput,
    k8sNameSegment,
    PULL_REQUEST_LABEL,
} from "../github";
import { psqlCommand } from "../shell/links";
import {
    AuthentikDeployment,
    AuthentikDeploymentSpec,
    PARENT_LABEL,
    PlacementMode,
    PostgresMode,
    testCaseDeployments,
} from "../types";
import { useResource } from "../useResource";

import { FormEvent, useEffect, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";

export function DeploymentsPage() {
    const deployments = useResource(() => api.deployments(), [], 5000, "AuthentikDeployment");

    return (
        <Page
            title="Deployments"
            actions={
                <Link className="button primary" to="/deployments/new">
                    <Icon name="add" />
                    New deployment
                </Link>
            }
        >
            <Alert>{deployments.error}</Alert>
            <Table
                rows={deployments.data}
                rowKey={(d) => d.metadata.name}
                empty="No deployments yet - create one to deploy an authentik install to benchmark."
                columns={[
                    {
                        label: "Name",
                        render: (d) => (
                            <span className="row">
                                <Link className="name" to={`/deployments/${d.metadata.name}`}>
                                    {d.metadata.name}
                                </Link>
                                {d.metadata.labels?.[PULL_REQUEST_LABEL] && (
                                    <PullRequestLink labels={d.metadata.labels} />
                                )}
                            </span>
                        ),
                    },
                    {
                        label: "Version",
                        render: (d) =>
                            d.spec.authentik?.tag ? (
                                <span className="mono" title={d.spec.authentik.tag}>
                                    {shortTag(d.spec.authentik.tag)}
                                </span>
                            ) : (
                                <span className="muted">Chart default</span>
                            ),
                    },
                    {
                        label: "Cluster",
                        render: (d) => (
                            <span className="nowrap">
                                {d.spec.clusterRef?.name ?? "management"}
                            </span>
                        ),
                    },
                    { label: "Postgres", render: (d) => d.spec.postgres.mode },
                    {
                        label: "Server / worker",
                        render: (d) => `${d.spec.server.replicas} / ${d.spec.worker.replicas}`,
                    },
                    {
                        label: "Created by",
                        render: (d) =>
                            d.metadata.labels?.[PARENT_LABEL] ? (
                                <span className="muted nowrap">
                                    {d.metadata.labels[PARENT_LABEL]}
                                </span>
                            ) : (
                                createdBy(d.metadata)
                            ),
                    },
                    {
                        label: "Status",
                        render: (d) => (
                            <StatusBadge
                                kind="authentikdeployment"
                                name={d.metadata.name}
                                namespace={d.metadata.namespace}
                                phase={d.status?.phase}
                                conditions={d.status?.conditions}
                            />
                        ),
                    },
                    {
                        label: "",
                        className: "actions",
                        render: (d) => (
                            <Menu label={`Actions for ${d.metadata.name}`}>
                                <Link to={`/deployments/${d.metadata.name}/edit`}>Edit</Link>
                                <Link to={duplicateLink(d.metadata.name)}>Duplicate</Link>
                                <button
                                    title="Apply this deployment again now instead of waiting for the next update."
                                    onClick={() =>
                                        void api
                                            .kickDeployment(d.metadata.name)
                                            .then(() =>
                                                toast.success(`Reconciling ${d.metadata.name}`),
                                            )
                                            .catch((err) => toast.error(errorMessage(err)))
                                    }
                                >
                                    Reconcile now
                                </button>
                                <hr />
                                <button
                                    className="danger"
                                    onClick={() =>
                                        void confirmAndRun(
                                            {
                                                title: "Delete deployment",
                                                message: `Delete deployment "${d.metadata.name}"? This tears down its Helm release.`,
                                                confirmLabel: "Delete",
                                                danger: true,
                                            },
                                            () => api.deleteDeployment(d.metadata.name),
                                            deployments.reload,
                                            `Deleted ${d.metadata.name}`,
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

/**
 * emptySpec mirrors the CRD's own defaults, so the form shows what will
 * actually be created rather than blanks the API server fills in invisibly.
 */
export function emptySpec(): AuthentikDeploymentSpec {
    return {
        namespace: "",
        server: { replicas: 1 },
        worker: { replicas: 1 },
        placement: { mode: "Default", topologyKey: "kubernetes.io/hostname" },
        postgres: { mode: "Embedded", embedded: {} },
        chart: { repo: "https://charts.goauthentik.io" },
        authentik: { image: "ghcr.io/goauthentik/server" },
    };
}

/** duplicateLink opens the new deployment form prefilled from `name`. */
function duplicateLink(name: string): string {
    return `/deployments/new?${new URLSearchParams({ from: name })}`;
}

/**
 * duplicateSpec copies a deployment's spec for a new one. The namespace and
 * target name are cleared so they follow the new name instead of colliding
 * with the source's. So is extraValuesRef: the copy gets its own ConfigMap
 * when the form saves the extra values. Kept, saving the copy's extra values
 * would edit the source's, and a copy whose save failed would go on pointing
 * at a ConfigMap the source owns and is deleted with it.
 */
export function duplicateSpec(source: AuthentikDeployment): AuthentikDeploymentSpec {
    const spec = structuredClone(source.spec);
    spec.namespace = "";
    delete spec.targetName;
    delete spec.authentik?.extraValuesRef;
    return spec;
}

/** ExtraValuesLoad tracks fetching the extra values an edit or duplicate starts from. */
export type ExtraValuesLoad =
    | { state: "loading" }
    | { state: "loaded" }
    | { state: "failed"; error: string };

/**
 * extraValuesSaveBlocker says why the form can't be saved yet, or undefined
 * when it can. Saving always writes the extra values field, so saving before
 * the current values arrived - or after fetching them failed - would replace
 * them with a blank field.
 */
export function extraValuesSaveBlocker(load: ExtraValuesLoad): string | undefined {
    switch (load.state) {
        case "loading":
            return "Still loading the extra Helm values.";
        case "failed":
            return `Couldn't load the extra Helm values, so saving would overwrite them: ${load.error}. Reload the page to try again.`;
        default:
            return undefined;
    }
}

function DeploymentForm({
    existing,
    source,
}: {
    existing?: AuthentikDeployment;
    source?: AuthentikDeployment;
}) {
    const navigate = useNavigate();
    const [name, setName] = useState(existing?.metadata.name ?? "");
    // Starts from the fetched spec, so fields this form has no input for are
    // carried through a save untouched.
    const [spec, setSpec] = useState<AuthentikDeploymentSpec>(
        existing?.spec ?? (source ? duplicateSpec(source) : emptySpec()),
    );
    const [extraValuesYAML, setExtraValuesYAML] = useState("");
    const valuesFrom = existing ?? source;
    const [extraValuesLoad, setExtraValuesLoad] = useState<ExtraValuesLoad>(
        valuesFrom ? { state: "loading" } : { state: "loaded" },
    );
    const saveBlocker = extraValuesSaveBlocker(extraValuesLoad);
    const [error, setError] = useState<string>();
    const [saving, setSaving] = useState(false);
    // Once the user edits the namespace directly, the name stops driving it.
    const [namespaceEdited, setNamespaceEdited] = useState(Boolean(existing));

    const patch = (changes: Partial<AuthentikDeploymentSpec>) =>
        setSpec((current) => ({ ...current, ...changes }));

    // Extra values live in a separate ConfigMap: fetched once for an edit or
    // a duplicate. Saving waits for them (see extraValuesSaveBlocker).
    useEffect(() => {
        if (!valuesFrom) {
            return;
        }
        let cancelled = false;
        api.getExtraValues(valuesFrom.metadata.name)
            .then((res) => {
                if (!cancelled) {
                    setExtraValuesYAML(res.valuesYAML);
                    setExtraValuesLoad({ state: "loaded" });
                }
            })
            .catch((err) => {
                if (!cancelled) {
                    setExtraValuesLoad({ state: "failed", error: errorMessage(err) });
                }
            });
        return () => {
            cancelled = true;
        };
    }, [valuesFrom]);

    async function submit(event: FormEvent) {
        event.preventDefault();
        // The submit button is disabled too; this also covers submitting with
        // the Enter key.
        if (saveBlocker) {
            return;
        }
        setSaving(true);
        setError(undefined);
        try {
            const savedName = existing?.metadata.name ?? name;
            if (existing) {
                await api.updateDeployment(savedName, { spec });
                toast.success(`Saved ${savedName}`);
            } else {
                await api.createDeployment({ metadata: { name }, spec });
                toast.success(`Created ${savedName}`);
            }
            await api.setExtraValues(savedName, extraValuesYAML);
            navigate(`/deployments/${savedName}`);
        } catch (err) {
            setError(errorMessage(err));
            setSaving(false);
        }
    }

    return (
        <Page
            title={existing ? `Edit ${existing.metadata.name}` : "New deployment"}
            subtitle={source && `Duplicating ${source.metadata.name}`}
        >
            <form onSubmit={submit}>
                <Alert>{error}</Alert>
                {/* Only the failure: "still loading" is brief and the disabled button says enough. */}
                <Alert>{extraValuesLoad.state === "failed" && saveBlocker}</Alert>

                <fieldset>
                    <legend>Identity</legend>
                    <div className="fields">
                        <Field
                            label="Name"
                            help="A Kubernetes object name: lowercase letters, digits and dashes"
                        >
                            <input
                                required
                                value={name}
                                disabled={Boolean(existing)}
                                onChange={(e) => {
                                    setName(k8sNameInput(e.target.value));
                                    if (!namespaceEdited) {
                                        patch({ namespace: k8sNameSegment(e.target.value) });
                                    }
                                }}
                            />
                        </Field>
                        <Field label="Target name" help="Defaults to the name">
                            <input
                                value={spec.targetName ?? ""}
                                placeholder={name}
                                onChange={(e) =>
                                    patch({ targetName: k8sNameInput(e.target.value) || undefined })
                                }
                            />
                        </Field>
                        <Field label="Namespace on the target cluster">
                            <input
                                required
                                value={spec.namespace}
                                onChange={(e) => {
                                    setNamespaceEdited(true);
                                    patch({ namespace: k8sNameInput(e.target.value) });
                                }}
                            />
                        </Field>
                        <Field label="Cluster">
                            <ClusterSelect
                                value={spec.clusterRef?.name}
                                onChange={(cluster) => patch({ clusterRef: { name: cluster } })}
                            />
                        </Field>
                    </div>
                </fieldset>

                <DeploymentSpecFields
                    spec={spec}
                    patch={patch}
                    extraValuesYAML={extraValuesYAML}
                    onExtraValuesChange={setExtraValuesYAML}
                />

                {existing && <GeneratedHelmValues name={existing.metadata.name} />}

                <div className="form-actions">
                    <button
                        type="submit"
                        className="primary"
                        disabled={saving || Boolean(saveBlocker)}
                    >
                        {saving ? "Saving…" : existing ? "Save changes" : "Create deployment"}
                    </button>
                    <button type="button" onClick={() => navigate(-1)}>
                        Cancel
                    </button>
                </div>
            </form>
        </Page>
    );
}

/**
 * GeneratedHelmValues shows the chart values the operator last applied to the
 * HelmRelease - the form plus extra values, as authentik actually gets them.
 */
function GeneratedHelmValues({ name }: { name: string }) {
    const values = useResource(() => api.getHelmValues(name), [name], 0);
    return (
        <details>
            <summary>Generated Helm values (as last applied)</summary>
            <Alert>{values.error}</Alert>
            <pre className="yaml">{values.data?.valuesYAML || "Not generated yet."}</pre>
        </details>
    );
}

/**
 * ClusterSelect picks the workload cluster a deployment installs onto -
 * never the management cluster, which the CRD rejects.
 */
export function ClusterSelect({
    value,
    onChange,
}: {
    value?: string;
    onChange: (name: string) => void;
}) {
    const clusters = useResource(() => api.clusters(), [], 0);
    return (
        <select required value={value ?? ""} onChange={(e) => onChange(e.target.value)}>
            <option value="" disabled>
                Select a workload cluster
            </option>
            {(clusters.data ?? [])
                .filter((c) => !c.management)
                .map((c) => (
                    <option key={c.name} value={c.name}>
                        {c.name}
                    </option>
                ))}
        </select>
    );
}

/**
 * DeploymentSpecFields is every fieldset of the deployment form after its
 * identity: workloads, observability, placement, Postgres and extra Helm
 * values. Shared with the PR comparison flow, which picks the image itself
 * (showImage=false) and applies one spec to both of its deployments.
 */
export function DeploymentSpecFields({
    spec,
    patch,
    extraValuesYAML,
    onExtraValuesChange,
    showImage = true,
}: {
    spec: AuthentikDeploymentSpec;
    patch: (changes: Partial<AuthentikDeploymentSpec>) => void;
    extraValuesYAML: string;
    onExtraValuesChange: (value: string) => void;
    showImage?: boolean;
}) {
    const authentik = spec.authentik ?? {};
    const errorReporting = authentik.errorReporting ?? {};
    const [resolvingMain, setResolvingMain] = useState(false);

    async function pinCurrentMain() {
        setResolvingMain(true);
        try {
            const tag = await fetchLatestDevImageTag("main", (t) =>
                api.checkImage(DEV_IMAGE.replace(/^ghcr\.io\//, ""), t).then((r) => r.exists),
            );
            patch({ authentik: { ...authentik, image: DEV_IMAGE, tag } });
        } catch (err) {
            toast.error(errorMessage(err));
        } finally {
            setResolvingMain(false);
        }
    }

    return (
        <>
            <fieldset>
                <legend>Workloads</legend>
                <div className="fields">
                    <Field label="Server replicas">
                        <input
                            type="number"
                            min={1}
                            value={spec.server.replicas}
                            onChange={(e) =>
                                patch({
                                    server: { ...spec.server, replicas: Number(e.target.value) },
                                })
                            }
                        />
                    </Field>
                    <Field label="Worker replicas">
                        <input
                            type="number"
                            min={1}
                            value={spec.worker.replicas}
                            onChange={(e) =>
                                patch({
                                    worker: { ...spec.worker, replicas: Number(e.target.value) },
                                })
                            }
                        />
                    </Field>
                    {showImage && (
                        <>
                            <Field label="authentik image">
                                <input
                                    value={authentik.image ?? ""}
                                    placeholder="ghcr.io/goauthentik/server"
                                    onChange={(e) =>
                                        patch({
                                            authentik: {
                                                ...authentik,
                                                image: e.target.value || undefined,
                                            },
                                        })
                                    }
                                />
                            </Field>
                            <Field
                                label="authentik image tag"
                                help={
                                    <>
                                        Defaults to the chart&apos;s own.{" "}
                                        <button
                                            type="button"
                                            className="small"
                                            disabled={resolvingMain}
                                            onClick={() => void pinCurrentMain()}
                                        >
                                            {resolvingMain ? "Looking up…" : "Use current main"}
                                        </button>
                                    </>
                                }
                            >
                                <input
                                    value={authentik.tag ?? ""}
                                    placeholder="2026.6.0"
                                    onChange={(e) =>
                                        patch({
                                            authentik: {
                                                ...authentik,
                                                tag: e.target.value || undefined,
                                            },
                                        })
                                    }
                                />
                            </Field>
                        </>
                    )}
                    <Field label="Chart version" help="Defaults to latest">
                        <input
                            value={spec.chart?.version ?? ""}
                            onChange={(e) =>
                                patch({
                                    chart: { ...spec.chart, version: e.target.value || undefined },
                                })
                            }
                        />
                    </Field>
                </div>
            </fieldset>

            <fieldset>
                <legend>Observability</legend>
                <div className="fields">
                    <Field label="Pyroscope host" help="Defaults to this cluster's own Pyroscope">
                        <input
                            value={authentik.pyroscopeHost ?? ""}
                            placeholder="http://pyroscope.bench-system.svc.cluster.local:4040"
                            onChange={(e) =>
                                patch({
                                    authentik: {
                                        ...authentik,
                                        pyroscopeHost: e.target.value || undefined,
                                    },
                                })
                            }
                        />
                    </Field>
                    <label className="check">
                        <input
                            type="checkbox"
                            checked={errorReporting.enabled ?? true}
                            onChange={(e) =>
                                patch({
                                    authentik: {
                                        ...authentik,
                                        errorReporting: {
                                            ...errorReporting,
                                            enabled: e.target.checked,
                                        },
                                    },
                                })
                            }
                        />
                        Send traces (error reporting / OTLP)
                    </label>
                    {errorReporting.enabled !== false && (
                        <Field label="Tracing endpoint" help="Defaults to this cluster's own Tempo">
                            <input
                                value={errorReporting.tracingEndpoint ?? ""}
                                placeholder="http://tempo.bench-system.svc.cluster.local:4318"
                                onChange={(e) =>
                                    patch({
                                        authentik: {
                                            ...authentik,
                                            errorReporting: {
                                                ...errorReporting,
                                                tracingEndpoint: e.target.value || undefined,
                                            },
                                        },
                                    })
                                }
                            />
                        </Field>
                    )}
                </div>
            </fieldset>

            <fieldset>
                <legend>Placement</legend>
                <div className="fields">
                    <Field label="Mode">
                        <select
                            value={spec.placement?.mode ?? "Dedicated"}
                            onChange={(e) =>
                                patch({
                                    placement: {
                                        ...spec.placement,
                                        mode: e.target.value as PlacementMode,
                                    },
                                })
                            }
                        >
                            <option value="Default">Default - pods may share nodes</option>
                            <option value="Dedicated">Dedicated - one pod per node</option>
                            <option value="Packed">Packed - all pods on the same node</option>
                        </select>
                    </Field>
                    {spec.placement?.mode === "Dedicated" && (
                        <Field label="Anti-affinity topology key">
                            <input
                                value={spec.placement?.topologyKey ?? ""}
                                placeholder="kubernetes.io/hostname"
                                onChange={(e) =>
                                    patch({
                                        placement: {
                                            ...spec.placement,
                                            topologyKey: e.target.value,
                                        },
                                    })
                                }
                            />
                        </Field>
                    )}
                    <Field label="Node selector" help="Comma-separated key=value">
                        <input
                            defaultValue={Object.entries(spec.placement?.nodeSelector ?? {})
                                .map(([k, v]) => `${k}=${v}`)
                                .join(",")}
                            placeholder="disktype=ssd"
                            onChange={(e) => {
                                const nodeSelector: Record<string, string> = {};
                                for (const pair of e.target.value.split(",")) {
                                    const [k, v] = pair.split("=").map((s) => s.trim());
                                    if (k) {
                                        nodeSelector[k] = v ?? "";
                                    }
                                }
                                patch({ placement: { ...spec.placement, nodeSelector } });
                            }}
                        />
                    </Field>
                </div>
                <div className="muted">
                    Tolerations aren&apos;t a form field (a structured list) - set them with{" "}
                    <code>kubectl edit</code> in the shell.
                </div>
            </fieldset>

            <fieldset>
                <legend>Postgres</legend>
                <div className="fields">
                    <Field label="Mode">
                        <select
                            value={spec.postgres.mode}
                            onChange={(e) => {
                                const mode = e.target.value as PostgresMode;
                                patch({
                                    postgres: {
                                        mode,
                                        embedded:
                                            mode === "Embedded"
                                                ? (spec.postgres.embedded ?? {})
                                                : undefined,
                                        cnpg:
                                            mode === "CNPG"
                                                ? (spec.postgres.cnpg ?? { instances: 3 })
                                                : undefined,
                                        external:
                                            mode === "External"
                                                ? (spec.postgres.external ?? {
                                                      secretRef: { name: "" },
                                                      sslMode: "require",
                                                  })
                                                : undefined,
                                    },
                                });
                            }}
                        >
                            <option value="Embedded">
                                Embedded - the chart&apos;s bundled subchart
                            </option>
                            <option value="CNPG">CloudNativePG - HA cluster</option>
                            <option value="External">External - an instance you manage</option>
                        </select>
                    </Field>
                    {spec.postgres.mode === "Embedded" && (
                        <Field label="Storage size">
                            <input
                                value={spec.postgres.embedded?.storageSize ?? ""}
                                placeholder="8Gi"
                                onChange={(e) =>
                                    patch({
                                        postgres: {
                                            ...spec.postgres,
                                            embedded: {
                                                ...spec.postgres.embedded,
                                                storageSize: e.target.value || undefined,
                                            },
                                        },
                                    })
                                }
                            />
                        </Field>
                    )}
                    {spec.postgres.mode === "Embedded" && (
                        <Field
                            label="Max storage size"
                            help="Grows the volume by half once it is 80% full, up to this size."
                        >
                            <input
                                value={spec.postgres.embedded?.maxStorageSize ?? ""}
                                placeholder="12Gi"
                                onChange={(e) =>
                                    patch({
                                        postgres: {
                                            ...spec.postgres,
                                            embedded: {
                                                ...spec.postgres.embedded,
                                                maxStorageSize: e.target.value || undefined,
                                            },
                                        },
                                    })
                                }
                            />
                        </Field>
                    )}
                    {spec.postgres.mode === "Embedded" && (
                        <label className="check">
                            <input
                                type="checkbox"
                                checked={spec.postgres.embedded?.tls ?? false}
                                onChange={(e) =>
                                    patch({
                                        postgres: {
                                            ...spec.postgres,
                                            embedded: {
                                                ...spec.postgres.embedded,
                                                tls: e.target.checked || undefined,
                                            },
                                        },
                                    })
                                }
                            />
                            TLS (self-signed, sslmode=require)
                        </label>
                    )}
                    {spec.postgres.mode === "CNPG" && (
                        <>
                            <Field label="Instances">
                                <input
                                    type="number"
                                    min={1}
                                    value={spec.postgres.cnpg?.instances ?? 3}
                                    onChange={(e) =>
                                        patch({
                                            postgres: {
                                                ...spec.postgres,
                                                cnpg: {
                                                    ...spec.postgres.cnpg,
                                                    instances: Number(e.target.value),
                                                },
                                            },
                                        })
                                    }
                                />
                            </Field>
                            <Field label="Storage size">
                                <input
                                    value={spec.postgres.cnpg?.storageSize ?? ""}
                                    placeholder="10Gi"
                                    onChange={(e) =>
                                        patch({
                                            postgres: {
                                                ...spec.postgres,
                                                cnpg: {
                                                    ...spec.postgres.cnpg,
                                                    storageSize: e.target.value || undefined,
                                                },
                                            },
                                        })
                                    }
                                />
                            </Field>
                            <Field
                                label="Max storage size"
                                help="Grows the volume by half once it is 80% full, up to this size."
                            >
                                <input
                                    value={spec.postgres.cnpg?.maxStorageSize ?? ""}
                                    placeholder="12Gi"
                                    onChange={(e) =>
                                        patch({
                                            postgres: {
                                                ...spec.postgres,
                                                cnpg: {
                                                    ...spec.postgres.cnpg,
                                                    maxStorageSize: e.target.value || undefined,
                                                },
                                            },
                                        })
                                    }
                                />
                            </Field>
                        </>
                    )}
                    {spec.postgres.mode === "External" && (
                        <>
                            <Field label="Connection secret name">
                                <input
                                    required
                                    value={spec.postgres.external?.secretRef.name ?? ""}
                                    onChange={(e) =>
                                        patch({
                                            postgres: {
                                                ...spec.postgres,
                                                external: {
                                                    ...spec.postgres.external,
                                                    secretRef: { name: e.target.value },
                                                },
                                            },
                                        })
                                    }
                                />
                            </Field>
                            <Field label="SSL mode">
                                <select
                                    value={spec.postgres.external?.sslMode ?? "require"}
                                    onChange={(e) =>
                                        patch({
                                            postgres: {
                                                ...spec.postgres,
                                                external: {
                                                    secretRef: spec.postgres.external
                                                        ?.secretRef ?? { name: "" },
                                                    sslMode: e.target.value,
                                                },
                                            },
                                        })
                                    }
                                >
                                    {["disable", "require", "verify-ca", "verify-full"].map((m) => (
                                        <option key={m} value={m}>
                                            {m}
                                        </option>
                                    ))}
                                </select>
                            </Field>
                        </>
                    )}
                </div>
            </fieldset>

            <fieldset>
                <legend>Advanced: extra Helm values</legend>
                <p className="muted">
                    Raw values.yaml for the authentik chart, deep-merged over everything above last
                    - the escape hatch for settings this form doesn&apos;t expose. For example:{" "}
                    <code>authentik.geoip.enabled: true</code>
                </p>
                <CodeEditor
                    language="yaml"
                    value={extraValuesYAML}
                    onChange={onExtraValuesChange}
                />
            </fieldset>
        </>
    );
}

export function DeploymentCreatePage() {
    const [params] = useSearchParams();
    const from = params.get("from");
    if (!from) {
        return <DeploymentForm />;
    }
    return <DeploymentDuplicate from={from} />;
}

function DeploymentDuplicate({ from }: { from: string }) {
    const source = useResource(() => api.deployment(from), [from], 0);
    if (source.error) {
        return (
            <Page title="New deployment">
                <Alert>{source.error}</Alert>
            </Page>
        );
    }
    return source.data ? <DeploymentForm key={from} source={source.data} /> : null;
}

export function DeploymentEditPage() {
    const { name = "" } = useParams();
    const existing = useResource(() => api.deployment(name), [name], 0);
    if (existing.error) {
        return (
            <Page title="Edit deployment">
                <Alert>{existing.error}</Alert>
            </Page>
        );
    }
    return existing.data ? <DeploymentForm key={name} existing={existing.data} /> : null;
}

const DEFAULT_METRICS_RANGE = "15m";

const VIEW_SECTIONS = [
    { id: "status", label: "Status" },
    { id: "placement", label: "Placement" },
    { id: "worker", label: "Worker" },
    { id: "postgres", label: "Postgres" },
    { id: "tests", label: "Tests" },
];
// An external database isn't monitored, so it has no charts.
const VIEW_SECTIONS_EXTERNAL_DB = VIEW_SECTIONS.filter((s) => s.id !== "postgres");

/** shellCommands are the kubectl shortcuts for a deployment's own pods. */
function shellCommands(name: string, d: AuthentikDeployment): ShellCommand[] {
    const ns = d.spec.namespace;
    return [
        { label: "Pods", command: `kubectl get pods -n ${ns} -o wide` },
        {
            label: "Server logs",
            command: `kubectl logs -n ${ns} -l app.kubernetes.io/instance=${name},app.kubernetes.io/component=server --prefix -f --tail=200`,
        },
        {
            label: "Worker logs",
            command: `kubectl logs -n ${ns} deploy/${name}-authentik-worker -f --tail=200`,
        },
        { label: "Events", command: `kubectl get events -n ${ns} --sort-by=.lastTimestamp` },
        ...(d.spec.postgres.mode === "Embedded"
            ? [
                  {
                      label: "Postgres",
                      command: `kubectl describe statefulset -n ${ns} ${name}-postgresql`,
                  },
              ]
            : []),
        {
            label: "psql",
            command: psqlCommand(name, ns ?? "", d.spec),
            title: "A psql session on this deployment's database",
        },
    ];
}

/**
 * The deployment's view: its status, shell hand-offs for its pods on
 * whichever cluster it runs on, and metrics for every TestCase pointed at it.
 */
export function DeploymentViewPage() {
    const { name = "" } = useParams();
    const deployment = useResource(
        () => api.deployment(name),
        [name],
        10000,
        "AuthentikDeployment",
    );
    const testCases = useResource(() => api.testCases(), [], 15000, "TestCase");
    const relevant = (testCases.data ?? []).filter((tc) =>
        testCaseDeployments(tc.spec).some((ref) => ref.name === name),
    );
    const testids = relevant.map((tc) => tc.metadata.name);
    const burnStart = earliestBurnStart(relevant, name);
    const [params, setParams] = useSearchParams();
    const range = parseTimeRange(params.get("range"), DEFAULT_METRICS_RANGE, burnStart);
    const setRange = (value: string) => {
        const next = new URLSearchParams(params);
        if (value === DEFAULT_METRICS_RANGE) {
            next.delete("range");
        } else {
            next.set("range", value);
        }
        setParams(next, { replace: true });
    };

    const d = deployment.data;
    const resetting = !!d?.metadata.annotations?.["bench.goauthentik.io/reset-requested-at"];
    const cluster = d?.spec.clusterRef?.name;
    const ns = d?.spec.namespace;
    const tag = d?.spec.authentik?.tag;
    const monitored = d !== undefined && d.spec.postgres.mode !== "External";
    const rangeSeconds = timeRangeSeconds(range, burnStart);

    return (
        <Page
            title={name}
            status={
                d && (
                    <StatusBadge
                        kind="authentikdeployment"
                        name={name}
                        namespace={d.metadata.namespace}
                        phase={d.status?.phase}
                        conditions={d.status?.conditions}
                    />
                )
            }
            subtitle={
                d && (
                    <>
                        <span title={tag}>{tag ? shortTag(tag) : "Chart default version"}</span> on{" "}
                        <Link to={`/clusters/${cluster ?? MANAGEMENT_CLUSTER}`}>
                            {cluster ?? MANAGEMENT_CLUSTER}
                        </Link>{" "}
                        · namespace {ns}
                        {d.metadata.labels?.[PULL_REQUEST_LABEL] && (
                            <>
                                {" · "}
                                <PullRequestLink labels={d.metadata.labels} full />
                            </>
                        )}
                    </>
                )
            }
            actions={
                d && (
                    <>
                        <Link className="button" to={`/deployments/${name}/edit`}>
                            Edit
                        </Link>
                        <Menu label={`More actions for ${name}`}>
                            <Link to={duplicateLink(name)}>Duplicate</Link>
                            <button
                                title="Apply this deployment again now instead of waiting for the next update."
                                onClick={() =>
                                    void api
                                        .kickDeployment(name)
                                        .then(() => {
                                            deployment.reload();
                                            toast.success(`Reconciling ${name}`);
                                        })
                                        .catch((err) => toast.error(errorMessage(err)))
                                }
                            >
                                Reconcile now
                            </button>
                            {monitored && (
                                <>
                                    <hr />
                                    <button
                                        className="danger"
                                        disabled={resetting}
                                        title="Uninstall authentik, delete its database volumes and reinstall from an empty database, re-applying the fixtures and test-client blueprints."
                                        onClick={() =>
                                            void confirmAndRun(
                                                {
                                                    title: "Reset deployment",
                                                    message: `Reset deployment "${name}"? This uninstalls authentik, permanently deletes its database and reinstalls it from scratch with the seed blueprints.`,
                                                    confirmLabel: "Reset",
                                                    danger: true,
                                                },
                                                () => api.resetDeployment(name),
                                                deployment.reload,
                                                `Resetting ${name}`,
                                            )
                                        }
                                    >
                                        {resetting ? "Resetting…" : "Reset"}
                                    </button>
                                </>
                            )}
                        </Menu>
                    </>
                )
            }
        >
            <Alert>{deployment.error}</Alert>
            {d && (
                <>
                    <SectionNav
                        sections={monitored ? VIEW_SECTIONS : VIEW_SECTIONS_EXTERNAL_DB}
                        end={
                            <TimeRangeSelect
                                value={range}
                                sinceStartLabel={
                                    burnStart !== undefined ? "Since burn start" : undefined
                                }
                                onChange={setRange}
                            />
                        }
                    />

                    <Section id="status" title="Status">
                        <ShellLinks
                            cluster={cluster}
                            namespace={ns}
                            commands={shellCommands(name, d)}
                        />
                        <ConditionList conditions={d.status?.conditions} />
                        {d.status?.serviceEndpoint && (
                            <p className="muted">
                                Service <code>{d.status.serviceEndpoint}</code>
                            </p>
                        )}
                        <Rollout deployments={[d]} />
                        <ActivityLog path="deployments" name={name} />
                    </Section>

                    <Section id="placement" title="Node placement">
                        <NodePlacement deployment={name} />
                    </Section>

                    <Section id="worker" title="Worker">
                        <WorkerCharts deployments={[name]} rangeSeconds={rangeSeconds} />
                    </Section>

                    {monitored && (
                        <Section id="postgres" title="Postgres">
                            <PostgresCharts deployments={[name]} rangeSeconds={rangeSeconds} />
                        </Section>
                    )}

                    <Section id="tests" title="Tests">
                        {testids.length === 0 ? (
                            <Empty>No test cases use this deployment yet.</Empty>
                        ) : (
                            // Test cases can drive other deployments too (e.g. a PR
                            // comparison): chart only this deployment's own target.
                            <MetricsGrid
                                testids={testids}
                                targets={[targetNameOf(d)]}
                                rangeSeconds={rangeSeconds}
                            />
                        )}
                    </Section>

                    <ObjectYaml object={d} />
                </>
            )}
        </Page>
    );
}
