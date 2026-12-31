import { api } from "./api";
import { useAuth } from "./auth";
import { Icon, IconName } from "./components/Icon";
import { buildLabel } from "./format";
import { APP_TITLE, useDocumentTitle } from "./title";
import { useResource } from "./useResource";

import { lazy, Suspense, useState } from "react";
import { NavLink, Outlet, useLocation } from "react-router";

// The terminal (ghostty-web and its WebAssembly) only loads once the shell is first opened.
const ShellWorkspace = lazy(async () => ({
    default: (await import("./shell/ShellWorkspace")).ShellWorkspace,
}));

// Grouped by what you're doing with it: running load tests, then reading
// their results, then the setup behind them - templates and the
// infrastructure tests run on, set up once and rarely touched. One-off
// actions (comparing a PR or branch) are buttons on the pages they belong to,
// not destinations of their own.
type NavSection = {
    label?: string;
    items: { to: string; icon: IconName; label: string; end?: boolean }[];
};

const navSections: NavSection[] = [
    { items: [{ to: "/", icon: "home", label: "Dashboard", end: true }] },
    {
        label: "Testing",
        items: [
            { to: "/deployments", icon: "cube", label: "Deployments" },
            { to: "/testcases", icon: "chemistry", label: "Test cases" },
            { to: "/testruns", icon: "play", label: "Test runs" },
        ],
    },
    {
        label: "Analysis",
        items: [
            { to: "/compare", icon: "compare", label: "Compare" },
            { to: "/nightly", icon: "asleep", label: "Nightly" },
            { to: "/alerts", icon: "notification", label: "Alerts" },
            { to: "/grafana", icon: "chart--line", label: "Grafana" },
        ],
    },
    {
        label: "Setup",
        items: [
            { to: "/testcasetemplates", icon: "template", label: "Templates" },
            { to: "/clusters", icon: "kubernetes", label: "Clusters" },
            { to: "/infrastructure", icon: "cloud", label: "Providers" },
            { to: "/shell", icon: "terminal", label: "Shell" },
        ],
    },
];

const REPO_URL = "https://github.com/authentik-labs/akbench";

/**
 * BuildBadge identifies the running build, so a screenshot or bug report
 * always says which one it came from. Links to the commit when known.
 */
function BuildBadge() {
    const build = useResource(() => api.version(), [], 0);
    const info = build.data;
    if (!info) {
        return null;
    }
    const title = [
        info.commit && `Commit ${info.commit}`,
        info.goVersion && `Built with ${info.goVersion}`,
    ]
        .filter(Boolean)
        .join("\n");
    return info.commit ? (
        <a
            className="build-badge"
            href={`${REPO_URL}/commit/${info.commit}`}
            target="_blank"
            rel="noreferrer"
            title={title}
        >
            {buildLabel(info)}
        </a>
    ) : (
        <span className="build-badge" title={title || undefined}>
            {buildLabel(info)}
        </span>
    );
}

function NavSectionLinks({ section, onNavigate }: { section: NavSection; onNavigate: () => void }) {
    const alerts = useResource(() => api.alerts(), [], 30000);
    const firing = (alerts.data?.items ?? []).filter((a) => a.state === "active").length;
    return (
        <div>
            {section.label && <div className="nav-section-label">{section.label}</div>}
            {section.items.map((item) => (
                <NavLink
                    key={item.to}
                    to={item.to}
                    end={item.end}
                    className="nav-link"
                    onClick={onNavigate}
                >
                    <Icon name={item.icon} />
                    {item.label}
                    {item.to === "/alerts" && firing > 0 && (
                        <span className="nav-count">{firing}</span>
                    )}
                </NavLink>
            ))}
        </div>
    );
}

export function Layout() {
    const { identity, logout } = useAuth();
    const location = useLocation();
    useDocumentTitle();
    const onShell = location.pathname === "/shell";
    // The shell workspace mounts on first visit and then stays mounted (just
    // hidden), so its sessions survive navigating elsewhere in the app.
    const [shellMounted, setShellMounted] = useState(onShell);
    // Only matters on narrow screens, where the sidebar is an off-canvas drawer.
    const [navOpen, setNavOpen] = useState(false);
    const closeNav = () => setNavOpen(false);
    if (onShell && !shellMounted) {
        setShellMounted(true);
    }

    return (
        <div className="app">
            <header className="mobile-bar">
                <button
                    className="icon-button"
                    aria-label="Toggle navigation"
                    aria-expanded={navOpen}
                    onClick={() => setNavOpen(!navOpen)}
                >
                    <Icon name="menu" />
                </button>
                <img src="/favicon.svg" alt="" />
                {APP_TITLE}
            </header>
            {navOpen && <div className="nav-backdrop" onClick={closeNav} />}
            <nav className={navOpen ? "sidebar open" : "sidebar"}>
                <div className="brand">
                    <img src="/favicon.svg" alt="" />
                    {APP_TITLE}
                </div>
                {navSections.map((section, i) => (
                    <NavSectionLinks
                        key={section.label ?? i}
                        section={section}
                        onNavigate={closeNav}
                    />
                ))}
                <div className="sidebar-foot">
                    <div>
                        {identity && <div>{identity}</div>}
                        <BuildBadge />
                    </div>
                    <button
                        className="icon-button"
                        aria-label="Sign out"
                        title="Sign out"
                        onClick={() => void logout()}
                    >
                        <Icon name="logout" />
                    </button>
                </div>
            </nav>
            <main className={onShell ? "main full" : "main"}>
                {!onShell && <Outlet />}
                {shellMounted && (
                    <Suspense fallback={null}>
                        <ShellWorkspace visible={onShell} />
                    </Suspense>
                )}
            </main>
        </div>
    );
}
