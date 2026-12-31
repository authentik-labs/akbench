import { shellLinkForCluster } from "../shell/links";
import { Icon } from "./Icon";

import { Link } from "react-router";

export interface ShellCommand {
    label: string;
    command: string;
    title?: string;
}

/**
 * ShellLinks are an object's kubectl shortcuts: each opens a shell on its
 * cluster with the command typed at the prompt, ready to run.
 */
export function ShellLinks({
    cluster,
    namespace,
    commands,
}: {
    cluster: string | undefined;
    namespace?: string;
    commands: ShellCommand[];
}) {
    return (
        <nav className="shell-links" aria-label="Open in shell">
            <span className="muted">
                <Icon name="terminal" /> Open in shell
            </span>
            {commands.map((c) => (
                <Link
                    key={c.label}
                    title={c.title}
                    to={shellLinkForCluster(cluster, c.command, namespace)}
                >
                    {c.label}
                </Link>
            ))}
        </nav>
    );
}
