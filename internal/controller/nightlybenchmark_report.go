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

// Units formatValue and displayValue format specially.
const (
	unitSeconds = "s"
	unitRatio   = "ratio"
	unitCores   = "cores"
	unitBytes   = "bytes"
)

// nightlyBaseline is one column a run is compared against: one value per
// template and metric.
type nightlyBaseline struct {
	label  string
	values map[string]map[string]float64
}

// Slack's colors for the bar down the side of the report's attachment.
const (
	slackGreen  = "#2eb67d"
	slackRed    = "#e01e5a"
	slackYellow = "#ecb22e"
)

// Slack's Block Kit limits the report keeps within.
const (
	slackMaxBlocks     = 50
	slackMaxHeaderText = 150
	slackMaxText       = 3000
)

// slackMessage is an incoming webhook payload: text is the notification
// fallback, the attachment carries the colored report.
type slackMessage struct {
	Text        string            `json:"text"`
	Attachments []slackAttachment `json:"attachments,omitempty"`
}

type slackAttachment struct {
	Color  string       `json:"color"`
	Blocks []slackBlock `json:"blocks"`
}

type slackBlock struct {
	Type     string      `json:"type"`
	Text     *slackText  `json:"text,omitempty"`
	Elements []slackText `json:"elements,omitempty"`
}

type slackText struct {
	Type string `json:"type"`
	Text string `json:"text"`
}

func mrkdwn(s string) slackText { return slackText{Type: "mrkdwn", Text: s} }

func slackSection(s string) slackBlock {
	t := mrkdwn(truncate(s, slackMaxText))
	return slackBlock{Type: "section", Text: &t}
}

func slackContext(s string) slackBlock {
	return slackBlock{Type: "context", Elements: []slackText{mrkdwn(truncate(s, slackMaxText))}}
}

func truncate(s string, n int) string {
	if r := []rune(s); len(r) > n {
		return string(r[:n-1]) + "…"
	}
	return s
}

// nightlyReportRow is one metric of one template, compared with each
// baseline.
type nightlyReportRow struct {
	template string
	metric   reportMetric
	value    float64
	deltas   []string // one per baseline, formatted for Slack
	worse    []string // the baselines it regressed against, beyond noise
	improved bool     // whether it improved on a baseline beyond noise
}

func (row nightlyReportRow) changed() bool { return len(row.worse) > 0 || row.improved }

func (row nightlyReportRow) marker() string {
	switch {
	case len(row.worse) > 0:
		return ":red_circle: "
	case row.improved:
		return ":large_green_circle: "
	}
	return ""
}

// nightlyReport is the Slack report for a finished run, comparing it with
// the previous night, the best of this and last week's nights (per metric)
// and the newest release run. earlier is the history before run. It only
// lists the metrics that changed beyond noise; the BenchmarkResult has the
// rest.
func nightlyReport(nb *benchv1alpha1.NightlyBenchmark, run benchv1alpha1.NightlyRun, earlier []benchv1alpha1.NightlyRun, loc *time.Location, metrics []reportMetric) slackMessage {
	build, buildPlain := run.Release, run.Release
	if build == "" {
		build = fmt.Sprintf("%s @ `%.7s`", nb.Spec.Branch, run.Commit)
		buildPlain = fmt.Sprintf("%s @ %.7s", nb.Spec.Branch, run.Commit)
	}
	header := slackText{Type: "plain_text", Text: truncate(fmt.Sprintf("%s: %s", nb.Name, buildPlain), slackMaxHeaderText)}
	fallback := fmt.Sprintf("*%s*: %s (`%s`)", nb.Name, build, run.TestCase)

	better := map[string]string{}
	for _, m := range metrics {
		better[m.Key] = m.Better
	}
	baselines := nightlyBaselines(run, earlier, loc, better)
	about := fmt.Sprintf("`%s` · %gh burn", run.TestCase, nb.Spec.Duration.Hours())
	if len(baselines) > 0 && len(run.Results) > 0 {
		labels := make([]string, len(baselines))
		for i, base := range baselines {
			labels[i] = base.label
		}
		about += " · vs " + strings.Join(labels, ", ")
	}
	blocks := []slackBlock{{Type: "header", Text: &header}, slackContext(about)}
	if run.Error != "" {
		blocks = append(blocks, slackSection(":x: "+run.Error))
		if len(run.Results) == 0 {
			return slackMessage{
				Text:        fallback + ": :x: " + run.Error,
				Attachments: []slackAttachment{{Color: slackRed, Blocks: blocks}},
			}
		}
	}

	rows := nightlyReportRows(run, baselines, metrics)
	var regressions, improvements int
	var changed []string
	for _, row := range rows {
		if !row.changed() {
			continue
		}
		if len(row.worse) > 0 {
			regressions++
		} else {
			improvements++
		}
		changed = append(changed, fmt.Sprintf("%s*%s* %s: %s\n%s",
			row.marker(), row.template, row.metric.Label, displayValue(row.value, row.metric.Unit), strings.Join(row.deltas, " · ")))
	}

	color := slackGreen
	verdict := ":large_green_circle: *No regressions*"
	switch {
	case regressions > 0:
		color = slackRed
		verdict = fmt.Sprintf(":red_circle: *%s*", plural(regressions, "regression"))
	case run.Error != "":
		color = slackYellow
	}
	if improvements > 0 {
		verdict += fmt.Sprintf(" · :large_green_circle: *%s*", plural(improvements, "improvement"))
	}
	if len(changed) == 0 {
		verdict += fmt.Sprintf("\nNo metric moved more than %g%%.", nightlyNoise*100)
	}
	blocks = append(blocks, slackSection(verdict))
	for i, line := range changed {
		// One block is left for the note on what doesn't fit.
		if len(blocks) >= slackMaxBlocks-1 {
			blocks = append(blocks, slackContext(fmt.Sprintf("%d more changes not shown", len(changed)-i)))
			break
		}
		blocks = append(blocks, slackSection(line))
	}

	switch {
	case regressions > 0:
		fallback += ": :red_circle: " + plural(regressions, "regression")
	default:
		fallback += ": :large_green_circle: no regressions"
	}
	return slackMessage{Text: fallback, Attachments: []slackAttachment{{Color: color, Blocks: blocks}}}
}

// nightlyReportRows compares each of run's metrics with each baseline.
func nightlyReportRows(run benchv1alpha1.NightlyRun, baselines []nightlyBaseline, metrics []reportMetric) []nightlyReportRow {
	var rows []nightlyReportRow
	for _, result := range run.Results {
		values := flatValues(result)
		for _, m := range metrics {
			v, ok := values[m.Key]
			if !ok {
				continue
			}
			row := nightlyReportRow{template: result.Template, metric: m, value: v}
			for _, base := range baselines {
				prev, ok := base.values[result.Template][m.Key]
				if !ok || prev == 0 {
					row.deltas = append(row.deltas, "`-` "+base.label)
					continue
				}
				change := (v - prev) / prev
				row.deltas = append(row.deltas, fmt.Sprintf("`%+.1f%%` %s", change*100, base.label))
				regression := change
				if m.Better == "higher" {
					regression = -change
				}
				switch {
				case regression > nightlyNoise:
					row.worse = append(row.worse, base.label)
				case regression < -nightlyNoise:
					row.improved = true
				}
			}
			rows = append(rows, row)
		}
	}
	return rows
}

func plural(n int, word string) string {
	if n == 1 {
		return "1 " + word
	}
	return fmt.Sprintf("%d %ss", n, word)
}

// nightlyBaselines are the columns run is compared against: the previous
// night, the best of this and last week's nights and the newest release.
func nightlyBaselines(run benchv1alpha1.NightlyRun, earlier []benchv1alpha1.NightlyRun, loc *time.Location, better map[string]string) []nightlyBaseline {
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
	return baselines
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
			reportMetric{"cpu_avg/" + c, "CPU avg (" + c + ")", unitCores, "lower"},
			reportMetric{"memory_max/" + c, "Memory max (" + c + ")", unitBytes, "lower"})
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
	case unitSeconds:
		return fmt.Sprintf("%.1fms", v*1000)
	case unitRatio:
		return fmt.Sprintf("%.2f%%", v*100)
	case unitCores:
		return fmt.Sprintf("%.2f", v)
	case unitBytes:
		return fmt.Sprintf("%.0fMi", v/(1<<20))
	default:
		return strconv.FormatFloat(v, 'f', 1, 64)
	}
}

// displayValue is formatValue in bold, with the unit formatValue leaves off.
func displayValue(v float64, unit string) string {
	s := "*" + formatValue(v, unit) + "*"
	switch unit {
	case unitSeconds, unitRatio, unitBytes, "":
		return s
	default:
		return s + " " + unit
	}
}
