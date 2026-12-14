// Resolves authentik pull requests and releases to the container images
// authentik's own CI publishes for them, so a PR can be benchmarked against
// its base branch or a release without looking up image tags by hand.
//
// Talks to the public GitHub API straight from the browser (it allows CORS);
// unauthenticated, so it's subject to GitHub's per-IP rate limit - every
// resolved value can also be typed in by hand.

export const AUTHENTIK_REPO = "goauthentik/authentik";

/**
 * Set by the pull-request comparison on its test case (and copied by the
 * operator onto the child test cases and deployments a parent creates) to the PR number.
 */
export const PULL_REQUEST_LABEL = "bench.goauthentik.io/pull-request";

/**
 * Every commit CI builds - pushes to main and same-repo PR branches - is
 * published here as gh-<full commit sha>.
 */
export const DEV_IMAGE = "ghcr.io/goauthentik/dev-server";
/** Released versions, tagged with the bare version (e.g. 2026.6.0). */
export const RELEASE_IMAGE = "ghcr.io/goauthentik/server";

export interface PullRequest {
    number: number;
    title: string;
    url: string;
    state: string;
    headSha: string;
    headRef: string;
    baseSha: string;
    baseRef: string;
    /** False when the PR comes from a fork, whose CI runs never push images. */
    sameRepo: boolean;
}

/**
 * parsePullRequestNumber accepts a bare PR number ("12345", "#12345") or a
 * pull request URL on the authentik repo, returning the number - or
 * undefined for anything else (including another repo's PR URL).
 */
export function parsePullRequestNumber(input: string): number | undefined {
    const value = input.trim();
    const bare = /^#?(\d+)$/.exec(value);
    if (bare) {
        return Number(bare[1]);
    }
    const url =
        /^(?:https?:\/\/)?(?:www\.)?github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)(?:[/?#].*)?$/i.exec(
            value,
        );
    if (url && url[1].toLowerCase() === AUTHENTIK_REPO) {
        return Number(url[2]);
    }
    return undefined;
}

/** devImageTag is the dev-server tag CI publishes for one commit. */
export function devImageTag(sha: string): string {
    return `gh-${sha}`;
}

/**
 * releaseVersion strips authentik's "version/" release tag prefix
 * ("version/2026.6.0" -> "2026.6.0"), the form its image is tagged with.
 */
export function releaseVersion(tagName: string): string {
    return tagName.replace(/^version\//, "");
}

/**
 * k8sNameSegment turns arbitrary text (a version, a branch) into something
 * safe inside a Kubernetes object name.
 */
export function k8sNameSegment(value: string): string {
    return value
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "");
}

/**
 * k8sNameInput slugifies a Kubernetes object name as it is typed: unlike
 * k8sNameSegment it keeps a trailing dash, so "foo-" can become "foo-bar".
 */
export function k8sNameInput(value: string): string {
    return value
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, "-")
        .replace(/^-+/, "");
}

async function github<T>(path: string): Promise<T> {
    const res = await fetch(`https://api.github.com/repos/${AUTHENTIK_REPO}${path}`, {
        headers: { Accept: "application/vnd.github+json" },
    });
    if (res.status === 404) {
        throw new Error("Not found on GitHub");
    }
    if (res.status === 403 || res.status === 429) {
        throw new Error(
            "GitHub API rate limit reached - enter the image tags by hand or try again later",
        );
    }
    if (!res.ok) {
        throw new Error(`GitHub API: ${res.status} ${res.statusText}`);
    }
    return (await res.json()) as T;
}

interface GitHubPull {
    number: number;
    title: string;
    html_url: string;
    state: string;
    merged_at: string | null;
    head: { sha: string; ref: string; repo: { full_name: string } | null };
    base: { sha: string; ref: string };
}

export async function fetchPullRequest(number: number): Promise<PullRequest> {
    const pr = await github<GitHubPull>(`/pulls/${number}`);
    return {
        number: pr.number,
        title: pr.title,
        url: pr.html_url,
        state: pr.merged_at ? "merged" : pr.state,
        headSha: pr.head.sha,
        headRef: pr.head.ref,
        baseSha: pr.base.sha,
        baseRef: pr.base.ref,
        sameRepo: pr.head.repo?.full_name.toLowerCase() === AUTHENTIK_REPO,
    };
}

const pullRequests = new Map<number, Promise<PullRequest>>();

/**
 * cachedPullRequest is fetchPullRequest memoized for the page's lifetime, so a
 * list of objects from the same PR costs one request against the rate limit.
 */
export function cachedPullRequest(number: number): Promise<PullRequest> {
    let pr = pullRequests.get(number);
    if (!pr) {
        pr = fetchPullRequest(number);
        // Don't keep failures (e.g. rate limited): retry on the next render.
        pr.catch(() => pullRequests.delete(number));
        pullRequests.set(number, pr);
    }
    return pr;
}

/** fetchLatestRelease returns the newest release's version, e.g. "2026.6.0". */
export async function fetchLatestRelease(): Promise<string> {
    const release = await github<{ tag_name: string }>("/releases/latest");
    return releaseVersion(release.tag_name);
}

/** fetchReleases returns the newest releases' versions and publish dates, newest first. */
export async function fetchReleases(): Promise<{ version: string; publishedAt: string }[]> {
    const releases =
        await github<{ tag_name: string; published_at: string; prerelease: boolean }[]>(
            "/releases?per_page=50",
        );
    return releases
        .filter((r) => !r.prerelease)
        .map((r) => ({ version: releaseVersion(r.tag_name), publishedAt: r.published_at }));
}

/** fetchBranchHead returns the sha of a branch's newest commit. */
export async function fetchBranchHead(branch: string): Promise<string> {
    const res = await github<{ commit: { sha: string } }>(
        `/branches/${encodeURIComponent(branch)}`,
    );
    return res.commit.sha;
}

/** fetchBranchCommits returns the shas of a branch's newest commits, newest first. */
export async function fetchBranchCommits(branch: string): Promise<string[]> {
    const commits = await github<{ sha: string }[]>(
        `/commits?sha=${encodeURIComponent(branch)}&per_page=10`,
    );
    return commits.map((c) => c.sha);
}

/**
 * fetchLatestDevImageTag returns the dev-server tag of the newest commit on a
 * branch whose image CI has published - the head commit's often isn't yet.
 */
export async function fetchLatestDevImageTag(
    branch: string,
    exists: (tag: string) => Promise<boolean>,
): Promise<string> {
    for (const sha of await fetchBranchCommits(branch)) {
        const tag = devImageTag(sha);
        if (await exists(tag)) {
            return tag;
        }
    }
    throw new Error(`None of ${branch}'s recent commits has a published image`);
}
