package controller

import (
	"strings"
	"testing"
	"time"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	benchv1alpha1 "github.com/authentik-labs/akbench/api/v1alpha1"
)

func TestNextSlot(t *testing.T) {
	berlin, _ := time.LoadLocation("Europe/Berlin")
	for _, tc := range []struct{ at, want string }{
		{"2026-12-14T10:00:00+01:00", "2026-12-14T22:00:00+01:00"},
		{"2026-12-14T22:00:00+01:00", "2026-12-15T22:00:00+01:00"},
		{"2026-12-14T23:30:00+01:00", "2026-12-15T22:00:00+01:00"},
	} {
		at, _ := time.Parse(time.RFC3339, tc.at)
		if got := nextSlot(at, "22:00", berlin).Format(time.RFC3339); got != tc.want {
			t.Errorf("nextSlot(%s) = %s, want %s", tc.at, got, tc.want)
		}
	}
}

func TestNightlyReport(t *testing.T) {
	night := func(day int, reqs, p95 string) benchv1alpha1.NightlyRun {
		return benchv1alpha1.NightlyRun{
			TestCase:    "nightly",
			ScheduledAt: metav1.Date(2026, 12, day, 22, 0, 0, 0, time.UTC),
			Results: []benchv1alpha1.NightlyResult{{
				Template:  "mixed-usage",
				Values:    map[string]string{"http_reqs": reqs, "http_req_duration_p95": p95},
				Resources: []benchv1alpha1.NightlyResourceUsage{{Component: "server", Values: map[string]string{"cpu_avg": "1.5", "memory_max": "1073741824"}}},
			}},
		}
	}
	release := night(1, "100", "0.1")
	release.Release = "2026.12.0"
	earlier := []benchv1alpha1.NightlyRun{
		release,
		night(9, "120", "0.08"),  // last week, Wednesday
		night(14, "110", "0.09"), // this week, Monday
	}
	run := night(15, "100", "0.1")
	run.Commit = "0123456789abcdef"
	nb := &benchv1alpha1.NightlyBenchmark{Name: "nightly"}
	nb.Spec.Branch = "main"
	nb.Spec.Duration.Duration = 8 * time.Hour

	got := nightlyReport(nb, run, earlier, time.UTC, reportMetrics())
	for _, want := range []string{
		"main @ `0123456`",
		"vs prev",
		"vs 2026.12.0",
		"8h burn",
		"CPU avg (server)                   1.50        +0.0%",
		"Memory max (server)              1024Mi        +0.0%",
		"HTTP requests/s                   100.0        -9.1%        -9.1%       -16.7%        +0.0%",
		":red_circle: mixed-usage HTTP requests/s: -9.1% vs prev, -9.1% vs this wk, -16.7% vs last wk\n",
		":red_circle: mixed-usage Request duration p95: +11.1% vs prev, +11.1% vs this wk, +25.0% vs last wk\n",
	} {
		if !strings.Contains(got, want) {
			t.Errorf("report missing %q:\n%s", want, got)
		}
	}
}
