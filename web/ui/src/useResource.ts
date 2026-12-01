import { useResourceEvents } from "./events";

import { useCallback, useEffect, useRef, useState } from "react";

/**
 * useResource polls a fetcher on an interval. Everything here reflects
 * cluster state a controller changes behind the user's back, so a page that
 * fetched once would be wrong within seconds of any action. Polling pauses
 * while the tab is hidden and catches up as soon as it's visible again.
 *
 * watchKind additionally reloads the instant a matching live-update event
 * arrives (events.ts/internal/api/events.go) - e.g. 'TestCase' reloads as
 * soon as any TestCase changes, not just on the next poll tick. Polling
 * keeps running regardless, as a fallback for when the WebSocket feed is
 * reconnecting.
 */
export function useResource<T>(
    fetcher: () => Promise<T>,
    deps: unknown[] = [],
    intervalMs = 5000,
    watchKind = "",
): { data: T | undefined; error: string | undefined; reload: () => void; loading: boolean } {
    const [data, setData] = useState<T>();
    const [error, setError] = useState<string>();
    const [loading, setLoading] = useState(true);
    // Guards against a slow response for old deps landing after a newer one.
    const generation = useRef(0);
    // Latest fetcher, so load stays stable and only `key` restarts polling.
    const fetcherRef = useRef(fetcher);
    useEffect(() => {
        fetcherRef.current = fetcher;
    });
    // deps are primitives; a string key gives the effect a fixed-size dep list.
    const key = JSON.stringify(deps);
    // Reset loading during render when deps change, rather than in the effect.
    const [loadingKey, setLoadingKey] = useState(key);
    if (key !== loadingKey) {
        setLoadingKey(key);
        setLoading(true);
    }

    const load = useCallback(async () => {
        const mine = ++generation.current;
        try {
            const result = await fetcherRef.current();
            if (mine === generation.current) {
                setData(result);
                setError(undefined);
            }
        } catch (err) {
            if (mine === generation.current) {
                setError(err instanceof Error ? err.message : String(err));
            }
        } finally {
            if (mine === generation.current) {
                setLoading(false);
            }
        }
    }, []);

    useEffect(() => {
        void load();
        if (intervalMs <= 0) {
            return;
        }
        const id = setInterval(() => {
            if (document.visibilityState === "visible") {
                void load();
            }
        }, intervalMs);
        const onVisible = () => {
            if (document.visibilityState === "visible") {
                void load();
            }
        };
        document.addEventListener("visibilitychange", onVisible);
        return () => {
            clearInterval(id);
            document.removeEventListener("visibilitychange", onVisible);
        };
    }, [load, key, intervalMs]);

    useResourceEvents(watchKind, () => void load());

    return { data, error, loading, reload: () => void load() };
}
