package controller

import (
	"reflect"
	"testing"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/labels"

	benchv1alpha1 "github.com/authentik-labs/akbench/api/v1alpha1"
	"github.com/authentik-labs/akbench/internal/incus"
)

func TestAuthentikPodSelector(t *testing.T) {
	sel := authentikPodSelector("ak-a")
	for _, tc := range []struct {
		name   string
		labels labels.Set
		want   bool
	}{
		{"server pod", labels.Set{benchv1alpha1.LabelDeployment: "ak-a"}, true},
		{"other deployment", labels.Set{benchv1alpha1.LabelDeployment: "ak-b"}, false},
		{"k6 runner", labels.Set{benchv1alpha1.LabelDeployment: "ak-a", benchv1alpha1.LabelTestCase: "tc"}, false},
		{"test dependency", labels.Set{benchv1alpha1.LabelDeployment: "ak-a", benchv1alpha1.LabelDependencyOf: "tc"}, false},
	} {
		if got := sel.Matches(tc.labels); got != tc.want {
			t.Errorf("%s: matches = %v, want %v", tc.name, got, tc.want)
		}
	}
}

func TestScheduledNodes(t *testing.T) {
	pod := func(node string, phase corev1.PodPhase) corev1.Pod {
		return corev1.Pod{Spec: corev1.PodSpec{NodeName: node}, Status: corev1.PodStatus{Phase: phase}}
	}
	got := scheduledNodes([]corev1.Pod{
		pod("n2", corev1.PodRunning),
		pod("n1", corev1.PodRunning),
		pod("n2", corev1.PodRunning),
		pod("", corev1.PodPending),
		pod("n3", corev1.PodFailed),
		pod("n4", corev1.PodSucceeded),
	})
	if want := []string{"n1", "n2", "n4"}; !reflect.DeepEqual(got, want) {
		t.Errorf("scheduledNodes = %v, want %v", got, want)
	}
}

func TestNodeHardware(t *testing.T) {
	hosts := map[string]incus.Host{"n1": {Member: "epyc-1", CPUModel: "AMD EPYC 7543"}}
	got := nodeHardware(benchv1alpha1.HardwareRoleK6, []string{"n1", "n2"}, hosts)
	want := []benchv1alpha1.NodeHardware{
		{Role: benchv1alpha1.HardwareRoleK6, Node: "n1", Host: "epyc-1", CPUModel: "AMD EPYC 7543"},
		{Role: benchv1alpha1.HardwareRoleK6, Node: "n2"},
	}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("nodeHardware = %+v, want %+v", got, want)
	}
}
