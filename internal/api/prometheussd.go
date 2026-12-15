package api

import (
	"net/http"
	"net/url"

	"sigs.k8s.io/controller-runtime/pkg/client"

	benchv1alpha1 "github.com/authentik-labs/akbench/api/v1alpha1"
)

// sdTargetGroup is one entry of Prometheus' HTTP service discovery format
// (https://prometheus.io/docs/prometheus/latest/http_sd/).
type sdTargetGroup struct {
	Targets []string          `json:"targets"`
	Labels  map[string]string `json:"labels"`
}

// prometheusSD lists every WorkloadCluster's own Prometheus for the
// management cluster's Prometheus to scrape (see the appliance's
// stack.yaml.tmpl).
func (s *Server) prometheusSD(w http.ResponseWriter, r *http.Request) {
	var clusters benchv1alpha1.WorkloadClusterList
	if err := s.client.List(r.Context(), &clusters, client.InNamespace(s.cfg.Namespace)); err != nil {
		writeAPIError(w, r, err)
		return
	}
	groups := []sdTargetGroup{}
	for _, wc := range clusters.Items {
		u, err := url.Parse(wc.Status.PrometheusURL)
		if err != nil || u.Host == "" {
			continue
		}
		groups = append(groups, sdTargetGroup{
			Targets: []string{u.Host},
			Labels:  map[string]string{"cluster": wc.Name},
		})
	}
	writeJSON(w, r, http.StatusOK, groups)
}
