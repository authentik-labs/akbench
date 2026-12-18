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

func nightlyTestRun(day int, values map[string]string) benchv1alpha1.NightlyRun {
	return benchv1alpha1.NightlyRun{
		TestCase:    "nightly",
		Commit:      "0123456789abcdef",
		ScheduledAt: metav1.Date(2026, 12, day, 22, 0, 0, 0, time.UTC),
		Results: []benchv1alpha1.NightlyResult{{
			Template:  "mixed-usage",
			Values:    values,
			Resources: []benchv1alpha1.NightlyResourceUsage{{Component: "server", Values: map[string]string{"cpu_avg": "1.5", "memory_max": "1073741824"}}},
		}},
	}
}

func nightlyTestReport(t *testing.T, run benchv1alpha1.NightlyRun, earlier []benchv1alpha1.NightlyRun) (slackMessage, string, bool) {
	t.Helper()
	nb := &benchv1alpha1.NightlyBenchmark{Name: "nightly"}
	nb.Spec.Branch = "main"
	nb.Spec.Duration.Duration = 8 * time.Hour
	msg, problem := nightlyReport(nb, run, earlier, reportMetrics())
	if len(msg.Attachments) != 1 {
		t.Fatalf("got %d attachments, want 1", len(msg.Attachments))
	}
	b, err := json.Marshal(msg.Attachments[0])
	if err != nil {
		t.Fatal(err)
	}
	return msg, string(b) + msg.Text, problem
}

func TestNightlyReport(t *testing.T) {
	// http_reqs is steady, p95 swings by ~15% night to night and failed
	// requests stay a fraction of a percent.
	night := func(day int, reqs, p95, failed string) benchv1alpha1.NightlyRun {
		return nightlyTestRun(day, map[string]string{"http_reqs": reqs, "http_req_duration_p95": p95, "http_req_failed": failed})
	}
	release := night(1, "100", "0.1", "0.0001")
	release.Release = "2026.12.0"
	earlier := []benchv1alpha1.NightlyRun{
		release,
		night(10, "101", "0.08", "0.0001"),
		night(11, "99", "0.12", "0.0002"),
		night(12, "100", "0.1", "0.0001"),
		night(13, "102", "0.09", "0.0001"),
		night(14, "98", "0.11", "0.0001"),
	}
	run := night(15, "80", "0.115", "0.0004")

	msg, got, problem := nightlyTestReport(t, run, earlier)
	if !problem {
		t.Error("a regression isn't a problem")
	}
	if c := msg.Attachments[0].Color; c != slackRed {
		t.Errorf("color = %s, want %s", c, slackRed)
	}
	for _, want := range []string{
		"*nightly*: main @ `0123456` (`nightly`): :red_circle: 1 regression",
		`"type":"header","text":{"type":"plain_text","text":"nightly: main @ 0123456"}`,
		"8h burn · vs prev, 5-night median, 2026.12.0",
		":red_circle: *1 regression*",
		":red_circle: *mixed-usage* HTTP requests/s: *80.0* req/s\\n`-18.4%` prev · `-20.0%` 5-night median · `-20.0%` 2026.12.0",
	} {
		if !strings.Contains(got, want) {
			t.Errorf("report missing %q:\n%s", want, got)
		}
	}
	// p95 is within its noise, failed requests within the absolute floor
	// and resources unchanged.
	for _, quiet := range []string{"Request duration p95", "Failed requests", "CPU avg (server)", "Memory max (server)"} {
		if strings.Contains(got, quiet) {
			t.Errorf("report lists %q:\n%s", quiet, got)
		}
	}
}

func TestNightlyReportPrevDoesNotFlag(t *testing.T) {
	earlier := []benchv1alpha1.NightlyRun{nightlyTestRun(14, map[string]string{"http_reqs": "100"})}
	msg, got, problem := nightlyTestReport(t, nightlyTestRun(15, map[string]string{"http_reqs": "80"}), earlier)
	if problem {
		t.Error("a clean night is a problem, so it would be posted")
	}
	if c := msg.Attachments[0].Color; c != slackGreen {
		t.Errorf("color = %s, want %s", c, slackGreen)
	}
	if !strings.Contains(got, "No metric moved beyond its night-to-night noise.") {
		t.Errorf("report flags a change against prev only:\n%s", got)
	}
}

func TestNightlyReportNoResults(t *testing.T) {
	nb := &benchv1alpha1.NightlyBenchmark{Name: "nightly"}
	nb.Spec.Branch = "main"
	run := benchv1alpha1.NightlyRun{TestCase: "nightly", Commit: "0123456789", Error: "boom"}
	msg, problem := nightlyReport(nb, run, nil, reportMetrics())
	if !problem || len(msg.Attachments) != 1 || msg.Attachments[0].Color != slackRed || !strings.Contains(msg.Text, ":x: boom") {
		t.Errorf("report = %+v", msg)
	}
}
