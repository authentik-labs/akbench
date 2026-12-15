package api

import (
	"net/http"
	"testing"

	benchv1alpha1 "github.com/authentik-labs/akbench/api/v1alpha1"
)

func TestPrometheusSDListsReconciledClusters(t *testing.T) {
	ready := &benchv1alpha1.WorkloadCluster{
		Name: "wc1", Namespace: testNamespace,
		Status: benchv1alpha1.WorkloadClusterStatus{PrometheusURL: "http://10.0.0.5:30909"},
	}
	// Not yet reconciled - skipped.
	pending := &benchv1alpha1.WorkloadCluster{Name: "wc2", Namespace: testNamespace}

	s, _ := newServer(t, Config{}, ready, pending)
	rec := do(t, s, http.MethodGet, "/api/v1/prometheus/sd", nil)
	requireStatus(t, rec, http.StatusOK)

	got := decodeBody[[]sdTargetGroup](t, rec)
	if len(got) != 1 || got[0].Targets[0] != "10.0.0.5:30909" || got[0].Labels["cluster"] != "wc1" {
		t.Fatalf("got %+v, want one wc1 target at 10.0.0.5:30909", got)
	}
}
