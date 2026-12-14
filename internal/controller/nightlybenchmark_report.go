package controller

import (
	"fmt"
	"math"
	"strconv"
	"strings"
	"time"

	benchv1alpha1 "github.com/authentik-labs/akbench/api/v1alpha1"
	"github.com/authentik-labs/akbench/internal/api"
)

// nightlyNoise is the change a report flags as a regression or an
// improvement.
// ponytail: one fixed threshold for every metric; per-metric thresholds
// (or ones from each metric's night-to-night spread) if it flags noise.
const nightlyNoise = 0.05

// nightlyBaseline is one column a run is compared against: one value per
// template and metric.
type nightlyBaseline struct {
	label  string
	values map[string]map[string]float64
}

// nightlyReport is the Slack message for a finished run, comparing it with
// the previous night, the best of this and last week's nights (per metric)
// and the newest release run. earlier is the history before run.
func nightlyReport(nb *benchv1alpha1.NightlyBenchmark, run benchv1alpha1.NightlyRun, earlier []benchv1alpha1.NightlyRun, loc *time.Location, metrics []reportMetric) string {
	var b strings.Builder
	build := run.Release
	if build == "" {
		build = fmt.Sprintf("%s @ `%.7s`", nb.Spec.Branch, run.Commit)
	}
	fmt.Fprintf(&b, "*%s*: %s (`%s`), %gh burn\n", nb.Name, build, run.TestCase, nb.Spec.Duration.Hours())
	if run.Error != "" {
		fmt.Fprintf(&b, ":x: %s\n", run.Error)
		if len(run.Results) == 0 {
			return b.String()
		}
	}

	better := map[string]string{}
	for _, m := range metrics {
		better[m.Key] = m.Better
	}
	var nights []benchv1alpha1.NightlyRun
	var release *benchv1alpha1.NightlyRun
	for i := range earlier {
		switch {
		case len(earlier[i].Results) == 0:
		case earlier[i].Release != "":
			release = &earlier[i]
		default:
			nights = append(nights, earlier[i])
		}
	}
	year, week := run.ScheduledAt.In(loc).ISOWeek()
	lastYear, lastWeek := run.ScheduledAt.In(loc).AddDate(0, 0, -7).ISOWeek()
	inWeek := func(y, w int) []benchv1alpha1.NightlyRun {
		var out []benchv1alpha1.NightlyRun
		for _, n := range nights {
			if ny, nw := n.ScheduledAt.In(loc).ISOWeek(); ny == y && nw == w {
				out = append(out, n)
			}
		}
		return out
	}
	var baselines []nightlyBaseline
	if len(nights) > 0 {
		baselines = append(baselines, nightlyBaseline{"prev", bestOf(nights[len(nights)-1:], better)})
	}
	baselines = append(baselines,
		nightlyBaseline{"this wk", bestOf(inWeek(year, week), better)},
		nightlyBaseline{"last wk", bestOf(inWeek(lastYear, lastWeek), better)})
	if release != nil {
		baselines = append(baselines, nightlyBaseline{release.Release, bestOf([]benchv1alpha1.NightlyRun{*release}, better)})
	}

	var flagged []string
	for _, result := range run.Results {
		fmt.Fprintf(&b, "*%s*\n```\n%-28s %10s", result.Template, "", "tonight")
		for _, base := range baselines {
			fmt.Fprintf(&b, " %12s", "vs "+base.label)
		}
		b.WriteString("\n")
		values := flatValues(result)
		for _, m := range metrics {
			v, ok := values[m.Key]
			if !ok {
				continue
			}
			fmt.Fprintf(&b, "%-28s %10s", m.Label, formatValue(v, m.Unit))
			var worse []string
			for _, base := range baselines {
				prev, ok := base.values[result.Template][m.Key]
				if !ok || prev == 0 {
					fmt.Fprintf(&b, " %12s", "-")
					continue
				}
				delta := (v - prev) / prev
				fmt.Fprintf(&b, " %+11.1f%%", delta*100)
				if m.Better == "higher" {
					delta = -delta
				}
				if delta > nightlyNoise {
					worse = append(worse, fmt.Sprintf("%+.1f%% vs %s", (v-prev)/prev*100, base.label))
				}
			}
			b.WriteString("\n")
			if len(worse) > 0 {
				flagged = append(flagged, fmt.Sprintf("%s %s: %s", result.Template, m.Label, strings.Join(worse, ", ")))
			}
		}
		b.WriteString("```\n")
	}
	if len(flagged) == 0 {
		b.WriteString(":large_green_circle: no regressions\n")
	}
	for _, f := range flagged {
		fmt.Fprintf(&b, ":red_circle: %s\n", f)
	}
	return b.String()
}

// bestOf is each template's and metric's best value across runs.
func bestOf(runs []benchv1alpha1.NightlyRun, better map[string]string) map[string]map[string]float64 {
	best := map[string]map[string]float64{}
	for _, run := range runs {
		for _, result := range run.Results {
			if best[result.Template] == nil {
				best[result.Template] = map[string]float64{}
			}
			for key, v := range flatValues(result) {
				cur, seen := best[result.Template][key]
				if !seen || (better[key] == "higher") == (v > cur) {
					best[result.Template][key] = v
				}
			}
		}
	}
	return best
}

// reportMetric is one row of the report.
type reportMetric struct {
	Key, Label, Unit, Better string
}

// reportComponents are the components whose resource use the report shows.
var reportComponents = []string{"total", "server", "worker", "postgres"}

// reportMetrics is the compare view's summary, then each component's
// average CPU and peak memory. The BenchmarkResult also has the rest of
// their min/avg/max, which the UI charts.
func reportMetrics() []reportMetric {
	out := make([]reportMetric, 0, len(api.SummaryMetrics())+2*len(reportComponents))
	for _, m := range api.SummaryMetrics() {
		out = append(out, reportMetric{m.Key, m.Label, m.Unit, m.Better})
	}
	for _, c := range reportComponents {
		out = append(out,
			reportMetric{"cpu_avg/" + c, "CPU avg (" + c + ")", "cores", "lower"},
			reportMetric{"memory_max/" + c, "Memory max (" + c + ")", "bytes", "lower"})
	}
	return out
}

// flatValues is a result's k6 values plus its resource values, the latter
// keyed "<value>/<component>".
func flatValues(result benchv1alpha1.NightlyResult) map[string]float64 {
	out := map[string]float64{}
	add := func(key, raw string) {
		if v, err := strconv.ParseFloat(raw, 64); err == nil && !math.IsNaN(v) {
			out[key] = v
		}
	}
	for k, raw := range result.Values {
		add(k, raw)
	}
	for _, usage := range result.Resources {
		for k, raw := range usage.Values {
			add(k+"/"+usage.Component, raw)
		}
	}
	return out
}

func formatValue(v float64, unit string) string {
	switch unit {
	case "s":
		return fmt.Sprintf("%.1fms", v*1000)
	case "ratio":
		return fmt.Sprintf("%.2f%%", v*100)
	case "cores":
		return fmt.Sprintf("%.2f", v)
	case "bytes":
		return fmt.Sprintf("%.0fMi", v/(1<<20))
	default:
		return strconv.FormatFloat(v, 'f', 1, 64)
	}
}
