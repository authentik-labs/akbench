package controller

import (
	"testing"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/meta"
	"k8s.io/apimachinery/pkg/types"
	"sigs.k8s.io/controller-runtime/pkg/client"

	benchv1alpha1 "github.com/authentik-labs/akbench/api/v1alpha1"
	"github.com/authentik-labs/akbench/internal/render"
)

// TestDeleteDependenciesOnlyDeletesItsOwn checks deleteDependencies removes
// one TestCase's dependency Deployment, Service and Secrets and leaves
// another TestCase's alone.
func TestDeleteDependenciesOnlyDeletesItsOwn(t *testing.T) {
	a := &benchv1alpha1.TestCase{Name: "a", Namespace: "default"}
	b := &benchv1alpha1.TestCase{Name: "b", Namespace: "default"}
	c := seedClient(t,
		render.OIDCTestClientDeployment(a, "d", "default", "", "", ""),
		render.OIDCTestClientService(a, "d", "default"),
		render.DexConfigSecret(a, "d", "default", ""),
		render.OIDCTestClientDeployment(b, "d", "default", "", "", ""),
	)
	if _, err := ensureRandomSecret(t.Context(), c, types.NamespacedName{Name: "a-secret", Namespace: "default"}, "k", 4, render.DependencyLabels(a)); err != nil {
		t.Fatal(err)
	}

	if err := deleteDependencies(t.Context(), c, a); err != nil {
		t.Fatal(err)
	}

	for _, list := range []client.ObjectList{&appsv1.DeploymentList{}, &corev1.ServiceList{}, &corev1.SecretList{}} {
		if err := c.List(t.Context(), list, client.MatchingLabels(render.DependencyLabels(a))); err != nil {
			t.Fatal(err)
		}
		if n := meta.LenList(list); n != 0 {
			t.Errorf("%T: %d of a's objects left", list, n)
		}
	}
	var dep appsv1.Deployment
	if err := c.Get(t.Context(), types.NamespacedName{Name: render.OIDCTestClientName(b, "d"), Namespace: "default"}, &dep); err != nil {
		t.Errorf("b's Deployment was deleted: %v", err)
	}
}
