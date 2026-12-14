package api

import (
	"net/http"
	"testing"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/types"

	benchv1alpha1 "github.com/authentik-labs/akbench/api/v1alpha1"
)

func TestPutSlackWebhook(t *testing.T) {
	nb := &benchv1alpha1.NightlyBenchmark{}
	nb.Name = "nightly"
	nb.Namespace = testNamespace
	s, c := newServer(t, Config{}, nb)

	rec := do(t, s, http.MethodPut, "/api/v1/nightlybenchmarks/nightly/slack-webhook", map[string]string{"url": "http://169.254.169.254/"})
	requireStatus(t, rec, http.StatusBadRequest)

	rec = do(t, s, http.MethodPut, "/api/v1/nightlybenchmarks/nightly/slack-webhook", map[string]string{"url": "https://hooks.slack.com/services/T/B/x"})
	requireStatus(t, rec, http.StatusNoContent)

	var secret corev1.Secret
	if err := c.Get(t.Context(), types.NamespacedName{Name: "nightly-slack-webhook", Namespace: testNamespace}, &secret); err != nil {
		t.Fatal(err)
	}
	if string(secret.Data["url"]) != "https://hooks.slack.com/services/T/B/x" || len(secret.OwnerReferences) != 1 {
		t.Errorf("secret = %+v", secret)
	}
	if err := c.Get(t.Context(), types.NamespacedName{Name: "nightly", Namespace: testNamespace}, nb); err != nil {
		t.Fatal(err)
	}
	if ref := nb.Spec.SlackWebhookSecretRef; ref == nil || ref.Name != "nightly-slack-webhook" || ref.Key != "url" {
		t.Errorf("slackWebhookSecretRef = %+v", ref)
	}
}
