package controller

import (
	"fmt"
	"math"
	"slices"
	"strconv"
	"strings"

	benchv1alpha1 "github.com/authentik-labs/akbench/api/v1alpha1"
	"github.com/authentik-labs/akbench/internal/api"
)

// What a report flags as a regression or an improvement: a change against
// a flagging baseline (the recent nights' median or the release) larger
// than both the metric's night-to-night noise and its unit's absolute
// floor. The previous night is shown for context but never flags: one
// night against another is mostly noise.
const (
	// nightlyMinChange is the smallest relative change flagged, however
	// steady a metric has been.
	nightlyMinChange = 0.05
	// nightlySpreads is how many robust standard deviations (1.4826 *
	// MAD) of the recent nights a change must exceed.
	nightlySpreads = 3.0
	// nightlyWindow is how many recent nights the median and the noise
	// come from.
	nightlyWindow = 7
	// nightlyMinNights is how many recent nights a median needs.
	nightlyMinNights = 3
)

// nightlyAbsFloor is, per unit, the smallest absolute change flagged, so
// that e.g. failed requests going from 0.01% to 0.02% isn't a +100%
// regression.
var nightlyAbsFloor = map[string]float64{
	unitSeconds: 0.005,    // 5ms
	unitRatio:   0.001,    // 0.1 percentage points
	unitCores:   0.05,     // 0.05 cores
	unitBytes:   32 << 20, // 32Mi
}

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
	flags  bool // whether a change against it is flagged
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
// the previous night, the median of the recent nights and the newest
// release run. earlier is the history before run, oldest first. It only
// lists the metrics that changed beyond noise; the BenchmarkResult has the
// rest. problem is whether the run errored or regressed.
func nightlyReport(nb *benchv1alpha1.NightlyBenchmark, run benchv1alpha1.NightlyRun, earlier []benchv1alpha1.NightlyRun, metrics []reportMetric) (msg slackMessage, problem bool) {
	build, buildPlain := run.Release, run.Release
	if build == "" {
		build = fmt.Sprintf("%s @ `%.7s`", nb.Spec.Branch, run.Commit)
		buildPlain = fmt.Sprintf("%s @ %.7s", nb.Spec.Branch, run.Commit)
	}
	header := slackText{Type: "plain_text", Text: truncate(fmt.Sprintf("%s: %s", nb.Name, buildPlain), slackMaxHeaderText)}
	fallback := fmt.Sprintf("*%s*: %s (`%s`)", nb.Name, build, run.TestCase)

	baselines, noise := nightlyBaselines(earlier)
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
			}, true
		}
	}

	rows := nightlyReportRows(run, baselines, noise, metrics)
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
		verdict += "\nNo metric moved beyond its night-to-night noise."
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
	return slackMessage{Text: fallback, Attachments: []slackAttachment{{Color: color, Blocks: blocks}}}, regressions > 0 || run.Error != ""
}

// nightlyReportRows compares each of run's metrics with each baseline.
// noise is each template's and metric's relative night-to-night spread.
func nightlyReportRows(run benchv1alpha1.NightlyRun, baselines []nightlyBaseline, noise map[string]map[string]float64, metrics []reportMetric) []nightlyReportRow {
	var rows []nightlyReportRow
	for _, result := range run.Results {
		values := flatValues(result)
		for _, m := range metrics {
			v, ok := values[m.Key]
			if !ok {
				continue
			}
			threshold := max(nightlyMinChange, nightlySpreads*noise[result.Template][m.Key])
			row := nightlyReportRow{template: result.Template, metric: m, value: v}
			for _, base := range baselines {
				prev, ok := base.values[result.Template][m.Key]
				if !ok || prev == 0 {
					row.deltas = append(row.deltas, "`-` "+base.label)
					continue
				}
				change := (v - prev) / prev
				row.deltas = append(row.deltas, fmt.Sprintf("`%+.1f%%` %s", change*100, base.label))
				if !base.flags || math.Abs(v-prev) <= nightlyAbsFloor[m.Unit] {
					continue
				}
				regression := change
				if m.Better == "higher" {
					regression = -change
				}
				switch {
				case regression > threshold:
					row.worse = append(row.worse, base.label)
				case regression < -threshold:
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

// nightlyBaselines are the columns a run is compared against: the
// previous night, the median of the last nightlyWindow nights and the
// newest release. noise is each template's and metric's relative robust
// standard deviation across those nights, absent with fewer than
// nightlyMinNights of them.
func nightlyBaselines(earlier []benchv1alpha1.NightlyRun) (baselines []nightlyBaseline, noise map[string]map[string]float64) {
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
	noise = map[string]map[string]float64{}
	if len(nights) > 0 {
		baselines = append(baselines, nightlyBaseline{label: "prev", values: valuesOf(nights[len(nights)-1])})
	}
	if recent := nights[max(0, len(nights)-nightlyWindow):]; len(recent) >= nightlyMinNights {
		samples := map[string]map[string][]float64{}
		for _, n := range recent {
			for tmpl, vals := range valuesOf(n) {
				if samples[tmpl] == nil {
					samples[tmpl] = map[string][]float64{}
				}
				for key, v := range vals {
					samples[tmpl][key] = append(samples[tmpl][key], v)
				}
			}
		}
		medians := map[string]map[string]float64{}
		for tmpl, keys := range samples {
			medians[tmpl], noise[tmpl] = map[string]float64{}, map[string]float64{}
			for key, vs := range keys {
				if len(vs) < nightlyMinNights {
					continue
				}
				med := median(vs)
				medians[tmpl][key] = med
				if med != 0 {
					dev := make([]float64, len(vs))
					for i, v := range vs {
						dev[i] = math.Abs(v - med)
					}
					noise[tmpl][key] = 1.4826 * median(dev) / math.Abs(med)
				}
			}
		}
		baselines = append(baselines, nightlyBaseline{label: fmt.Sprintf("%d-night median", len(recent)), values: medians, flags: true})
	}
	if release != nil {
		baselines = append(baselines, nightlyBaseline{label: release.Release, values: valuesOf(*release), flags: true})
	}
	return baselines, noise
}

// valuesOf is each of run's templates' flatValues.
func valuesOf(run benchv1alpha1.NightlyRun) map[string]map[string]float64 {
	out := map[string]map[string]float64{}
	for _, result := range run.Results {
		out[result.Template] = flatValues(result)
	}
	return out
}

func median(vs []float64) float64 {
	s := slices.Clone(vs)
	slices.Sort(s)
	if n := len(s); n%2 == 1 {
		return s[n/2]
	} else {
		return (s[n/2-1] + s[n/2]) / 2
	}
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
