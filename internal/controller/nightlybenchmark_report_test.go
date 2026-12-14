package controller

import (
	"encoding/json"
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

	msg := nightlyReport(nb, run, earlier, time.UTC, reportMetrics())
	if len(msg.Attachments) != 1 {
		t.Fatalf("got %d attachments, want 1", len(msg.Attachments))
	}
	encode := func(v any) string {
		b, err := json.Marshal(v)
		if err != nil {
			t.Fatal(err)
		}
		return string(b)
	}
	gotSummary := encode(msg.Attachments[0]) + msg.Text
	if c := msg.Attachments[0].Color; c != slackRed {
		t.Errorf("summary color = %s, want %s", c, slackRed)
	}
	for _, want := range []string{
		"*nightly*: main @ `0123456` (`nightly`): :red_circle: 2 regressions",
		`"type":"header","text":{"type":"plain_text","text":"nightly: main @ 0123456"}`,
		"8h burn · vs prev, this wk, last wk, 2026.12.0",
		":red_circle: *2 regressions*",
		":red_circle: *mixed-usage* HTTP requests/s: *100.0* req/s\\n`-9.1%` prev · `-9.1%` this wk · `-16.7%` last wk · `+0.0%` 2026.12.0",
		":red_circle: *mixed-usage* Request duration p95: *100.0ms*\\n`+11.1%` prev · `+11.1%` this wk · `+25.0%` last wk · `+0.0%` 2026.12.0",
	} {
		if !strings.Contains(gotSummary, want) {
			t.Errorf("summary missing %q:\n%s", want, gotSummary)
		}
	}
	// Unchanged metrics are left out.
	for _, unchanged := range []string{"CPU avg (server)", "Memory max (server)"} {
		if strings.Contains(gotSummary, unchanged) {
			t.Errorf("report lists unchanged %q:\n%s", unchanged, gotSummary)
		}
	}
}

func TestNightlyReportNoResults(t *testing.T) {
	nb := &benchv1alpha1.NightlyBenchmark{Name: "nightly"}
	nb.Spec.Branch = "main"
	run := benchv1alpha1.NightlyRun{TestCase: "nightly", Commit: "0123456789", Error: "boom"}
	msg := nightlyReport(nb, run, nil, time.UTC, reportMetrics())
	if len(msg.Attachments) != 1 || msg.Attachments[0].Color != slackRed || !strings.Contains(msg.Text, ":x: boom") {
		t.Errorf("report = %+v", msg)
	}
}
