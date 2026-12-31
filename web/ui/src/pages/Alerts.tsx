import { api } from "../api";
import { Menu } from "../components/Menu";
import {
    ago,
    Alert as AlertBanner,
    Column,
    Empty,
    Loading,
    Page,
    Section,
    Table,
} from "../components/ui";
import { shellLinkForCluster } from "../shell/links";
import { Alert } from "../types";
import { useResource } from "../useResource";

// One Alertmanager runs per workload cluster, plus the management cluster's
// own one watching their Prometheuses (see internal/api/alerts.go), so this
// page is always an aggregate across all of them.
// No notification channel is configured anywhere yet (a deliberate choice -
// see render.defaultAlertmanagerConfig's own doc comment), so this page is
// currently the only place firing alerts are visible at all.
//
// One table per cluster, since that is what a human investigating an alert is
// about to `kubectl` into, worst severity first. Cluster-scoped alerts (etcd,
// node-level ones) carry no namespace.
import { Link } from "react-router";

const SEVERITY_ORDER = ["critical", "warning", "info"];

function severityRank(a: Alert): number {
    const rank = SEVERITY_ORDER.indexOf(a.labels.severity ?? "");
    return rank === -1 ? SEVERITY_ORDER.length : rank;
}

function severityClass(severity: string | undefined): string {
    switch (severity) {
        case "critical":
            return "err";
        case "warning":
            return "warn";
        default:
            return "neutral";
    }
}

function severityLabel(severity = "unknown"): string {
    return severity.charAt(0).toUpperCase() + severity.slice(1);
}

/** groupByCluster keeps clusters in the order they were first seen, each worst and newest first. */
function groupByCluster(alerts: Alert[]): [string, Alert[]][] {
    const byCluster = new Map<string, Alert[]>();
    for (const a of alerts) {
        byCluster.set(a.cluster, [...(byCluster.get(a.cluster) ?? []), a]);
    }
    return [...byCluster].map(([cluster, items]) => [
        cluster,
        items.sort(
            (a, b) => severityRank(a) - severityRank(b) || b.startsAt.localeCompare(a.startsAt),
        ),
    ]);
}

const columns: Column<Alert>[] = [
    {
        label: "Severity",
        className: "col-short",
        render: (a) => (
            <span className={`badge ${severityClass(a.labels.severity)}`}>
                {severityLabel(a.labels.severity)}
            </span>
        ),
    },
    {
        label: "Alert",
        render: (a) => (
            <>
                <strong>{a.labels.alertname}</strong>
                {a.state === "suppressed" && <span className="muted"> Silenced</span>}
                {a.annotations.summary && <div className="muted">{a.annotations.summary}</div>}
                <details>
                    <summary>Labels</summary>
                    <dl className="summary mono">
                        {Object.entries(a.labels)
                            .sort(([x], [y]) => x.localeCompare(y))
                            .map(([k, v]) => (
                                <div key={k}>
                                    <dt>{k}</dt>
                                    <dd>{v}</dd>
                                </div>
                            ))}
                    </dl>
                </details>
            </>
        ),
    },
    {
        label: "Namespace",
        className: "col-medium",
        render: (a) => a.labels.namespace ?? <span className="muted">Whole cluster</span>,
    },
    {
        label: "Since",
        className: "col-short",
        render: (a) => <span className="nowrap">{ago(a.startsAt)}</span>,
    },
    {
        label: "",
        className: "actions",
        render: (a) => (
            <Menu label={`Actions for ${a.labels.alertname}`}>
                <Link to={shellLinkForCluster(a.cluster, undefined, a.labels.namespace)}>
                    Open shell
                </Link>
            </Menu>
        ),
    },
];

export function AlertsPage() {
    const alerts = useResource(() => api.alerts(), [], 15000);
    const grouped = alerts.data && groupByCluster(alerts.data.items);

    return (
        <Page
            title="Alerts"
            subtitle="Firing on any cluster. Nothing sends notifications yet, so this is the only place to see them."
        >
            <AlertBanner>{alerts.error}</AlertBanner>
            {Object.entries(alerts.data?.unhealthy ?? {}).map(([cluster, reason]) => (
                <AlertBanner key={cluster}>
                    <Link to={`/clusters/${cluster}`}>{cluster}</Link>: {reason}
                </AlertBanner>
            ))}
            {!grouped && !alerts.error && <Loading />}
            {grouped?.length === 0 && <Empty>No alerts firing.</Empty>}
            {grouped?.map(([cluster, items]) => (
                <Section
                    key={cluster}
                    id={`alerts-${cluster}`}
                    title={<Link to={`/clusters/${cluster}`}>{cluster}</Link>}
                >
                    <Table
                        rows={items}
                        rowKey={(a) =>
                            Object.entries(a.labels)
                                .map((l) => l.join("="))
                                .join() + a.startsAt
                        }
                        empty=""
                        columns={columns}
                    />
                </Section>
            ))}
        </Page>
    );
}
