package api

import (
	"context"
	_ "embed"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	benchv1alpha1 "github.com/authentik-labs/akbench/api/v1alpha1"
)

// MCP Apps (https://modelcontextprotocol.io/extensions/apps/overview): hosts
// that support the io.modelcontextprotocol/ui extension render the result of
// a tool carrying _meta.ui.resourceUri in a sandboxed iframe loaded from that
// ui:// resource. mcp_chart.html is one self-contained view (inline JS and
// SVG, no external origins, so the host's default CSP suffices) that charts
// compare_tests, compare_runs, get_metric_series and get_resource_usage
// results by parsing the same JSON text the model sees. Hosts without the
// extension ignore the _meta and get the text alone.

const (
	mcpAppExtension = "io.modelcontextprotocol/ui"
	mcpAppMIMEType  = "text/html;profile=mcp-app"
	mcpChartURI     = "ui://authentik-bench/chart"
)

//go:embed mcp_chart.html
var mcpChartHTML string

// mcpChartMeta links a tool's results to the chart view, under both the
// current key and the deprecated flat one older hosts still read (as
// ext-apps' registerAppTool does).
var mcpChartMeta = mcp.Meta{"ui": map[string]any{"resourceUri": mcpChartURI}, "ui/resourceUri": mcpChartURI}

// mcpRunPoints is roughly how many points compare_runs asks for per run.
const mcpRunPoints = 200

func addChartResource(server *mcp.Server) {
	server.AddResource(&mcp.Resource{
		URI:         mcpChartURI,
		Name:        "chart",
		Title:       "authentik-bench chart",
		Description: "Charts and comparison tables for compare_tests, compare_runs and metric time series",
		MIMEType:    mcpAppMIMEType,
	}, func(context.Context, *mcp.ReadResourceRequest) (*mcp.ReadResourceResult, error) {
		return &mcp.ReadResourceResult{Contents: []*mcp.ResourceContents{{
			URI:      mcpChartURI,
			MIMEType: mcpAppMIMEType,
			Text:     mcpChartHTML,
			Meta:     mcp.Meta{"ui": map[string]any{"prefersBorder": true}},
		}}}, nil
	})
}

type mcpCompareRunsInput struct {
	Runs   []string `json:"runs" jsonschema:"TestRun names to compare, the first being the baseline"`
	Metric string   `json:"metric,omitempty" jsonschema:"metric key (see list_metrics) to chart over each run's elapsed time; default http_reqs"`
}

// mcpRunResult is one TestRun's summary and time series in compare_runs.
type mcpRunResult struct {
	Name   string             `json:"name"`
	TestID string             `json:"testid"`
	Target string             `json:"target"`
	Start  int64              `json:"start"`
	End    int64              `json:"end"`
	Values map[string]float64 `json:"values"`
	// Points' time is seconds since Start, so runs line up.
	Points []RangePoint `json:"points"`
	Error  string       `json:"error,omitempty"`
}

type mcpCompareRunsResult struct {
	Metric  CompareMetric   `json:"metric"`
	Metrics []CompareMetric `json:"metrics"`
	Runs    []mcpRunResult  `json:"runs"`
}

// compareRuns summarizes each TestRun over exactly its own window (the
// compare table with window = the run's duration, ending at its completion)
// and charts one metric over its elapsed time, for the run's own target only.
func (s *Server) compareRuns(ctx context.Context, read http.Handler, in mcpCompareRunsInput) (*mcp.CallToolResult, any, error) {
	if len(in.Runs) == 0 {
		return nil, nil, fmt.Errorf("runs is required")
	}
	if in.Metric == "" {
		in.Metric = metricKeyHTTPReqs
	}
	out := mcpCompareRunsResult{Metrics: compareMetrics}
	for _, m := range compareMetrics {
		if m.Key == in.Metric {
			out.Metric = m
		}
	}
	if out.Metric.Key == "" {
		return nil, nil, fmt.Errorf("unknown metric %q, see list_metrics", in.Metric)
	}
	for _, name := range in.Runs {
		res, err := s.compareRun(ctx, read, name, in.Metric)
		if err != nil {
			res.Error = err.Error()
		}
		out.Runs = append(out.Runs, res)
	}
	body, err := json.Marshal(out)
	if err != nil {
		return nil, nil, err
	}
	return mcpText(body), nil, nil
}

func (s *Server) compareRun(ctx context.Context, read http.Handler, name, metric string) (mcpRunResult, error) {
	res := mcpRunResult{Name: name, Values: map[string]float64{}, Points: []RangePoint{}}
	raw, err := mcpGet(ctx, read, "/testruns/"+url.PathEscape(name), nil)
	if err != nil {
		return res, err
	}
	var run benchv1alpha1.TestRun
	if err := json.Unmarshal(raw, &run); err != nil {
		return res, err
	}
	res.TestID = run.Spec.TestCaseRef.Name
	deployment := ""
	if ref := run.Spec.DeploymentRef; ref != nil && ref.Name != "" {
		deployment = ref.Name
	} else if spec := run.Status.ResolvedSpec; spec != nil && len(spec.Deployments()) > 0 {
		deployment = spec.Deployments()[0].Name
	}
	res.Target = s.targetName(ctx, deployment)
	if run.Status.StartTime == nil {
		return res, fmt.Errorf("run has not started")
	}
	start := run.Status.StartTime.Time
	end := time.Now()
	if run.Status.CompletionTime != nil {
		end = run.Status.CompletionTime.Time
	}
	res.Start, res.End = start.Unix(), end.Unix()
	duration := max(res.End-res.Start, 60)
	step := strconv.FormatInt(max(duration/mcpRunPoints, 15), 10) + "s"

	raw, err = mcpGet(ctx, read, "/metrics/compare", url.Values{
		paramTestIDs: {res.TestID},
		"window":     {strconv.FormatInt(duration, 10) + "s"},
		"time":       {strconv.FormatInt(res.End, 10)},
	})
	if err != nil {
		return res, err
	}
	var summary compareResponse
	if err := json.Unmarshal(raw, &summary); err != nil {
		return res, err
	}
	for _, r := range summary.Results {
		if r.Target == res.Target {
			res.Values = r.Values
		}
	}

	raw, err = mcpGet(ctx, read, "/metrics/range", url.Values{
		paramTestIDs: {res.TestID},
		"metric":     {metric},
		paramStart:   {strconv.FormatInt(res.Start, 10)},
		paramEnd:     {strconv.FormatInt(res.End, 10)},
		paramStep:    {step},
	})
	if err != nil {
		return res, err
	}
	var series rangeResponse
	if err := json.Unmarshal(raw, &series); err != nil {
		return res, err
	}
	for _, ser := range series.Series {
		if ser.Target != res.Target {
			continue
		}
		for _, p := range ser.Points {
			res.Points = append(res.Points, RangePoint{Time: p.Time - res.Start, Value: p.Value})
		}
	}
	return res, nil
}
