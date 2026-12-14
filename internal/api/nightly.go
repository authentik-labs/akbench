package api

import (
	"encoding/json"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/util/retry"
	"sigs.k8s.io/controller-runtime/pkg/controller/controllerutil"

	benchv1alpha1 "github.com/authentik-labs/akbench/api/v1alpha1"
)

// slackWebhookPrefix is the only kind of URL putSlackWebhook stores: the
// operator POSTs every report to it, so anything else would turn a
// NightlyBenchmark into a way to make it call arbitrary addresses.
const slackWebhookPrefix = "https://hooks.slack.com/"

// slackWebhookKey is the Secret key putSlackWebhook stores the URL under.
const slackWebhookKey = "url"

// putSlackWebhook answers PUT /nightlybenchmarks/{name}/slack-webhook with
// {"url": "..."}: stores the URL in a Secret the NightlyBenchmark owns,
// <name>-slack-webhook, and points spec.slackWebhookSecretRef at it, so the
// UI can set it up without kubectl. Write-only: the URL is a credential.
func (s *Server) putSlackWebhook(w http.ResponseWriter, r *http.Request) {
	var body struct {
		URL string `json:"url"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxBodyBytes)).Decode(&body); err != nil {
		writeError(w, r, http.StatusBadRequest, "invalid body: "+err.Error())
		return
	}
	url := strings.TrimSpace(body.URL)
	if !strings.HasPrefix(url, slackWebhookPrefix) {
		writeError(w, r, http.StatusBadRequest, "url must be a Slack incoming webhook ("+slackWebhookPrefix+"...)")
		return
	}

	key := types.NamespacedName{Name: chi.URLParam(r, "name"), Namespace: s.cfg.Namespace}
	var nb benchv1alpha1.NightlyBenchmark
	if err := s.client.Get(r.Context(), key, &nb); err != nil {
		writeAPIError(w, r, err)
		return
	}
	secret := &corev1.Secret{Name: nb.Name + "-slack-webhook", Namespace: nb.Namespace}
	if _, err := controllerutil.CreateOrUpdate(r.Context(), s.client, secret, func() error {
		secret.Type = corev1.SecretTypeOpaque
		secret.Data = map[string][]byte{slackWebhookKey: []byte(url)}
		return controllerutil.SetOwnerReference(&nb, secret, s.client.Scheme())
	}); err != nil {
		writeAPIError(w, r, err)
		return
	}
	err := retry.RetryOnConflict(retry.DefaultBackoff, func() error {
		if err := s.client.Get(r.Context(), key, &nb); err != nil {
			return err
		}
		ref := nb.Spec.SlackWebhookSecretRef
		if ref != nil && ref.Name == secret.Name && ref.Key == slackWebhookKey {
			return nil
		}
		nb.Spec.SlackWebhookSecretRef = &corev1.SecretKeySelector{
			Name: secret.Name, Key: slackWebhookKey,
		}
		return s.client.Update(r.Context(), &nb)
	})
	if err != nil {
		writeAPIError(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
