package api

import (
	"strings"
	"testing"

	benchv1alpha1 "github.com/authentik-labs/akbench/api/v1alpha1"
)

func TestHardwareMismatch(t *testing.T) {
	ak := func(cpu string) benchv1alpha1.NodeHardware {
		return benchv1alpha1.NodeHardware{Role: benchv1alpha1.HardwareRoleAuthentik, Node: "n", CPUModel: cpu}
	}
	k6 := func(cpu string) benchv1alpha1.NodeHardware {
		return benchv1alpha1.NodeHardware{Role: benchv1alpha1.HardwareRoleK6, Node: "k", CPUModel: cpu}
	}
	for _, tc := range []struct {
		name string
		runs []mcpRunResult
		want string // substring; "" means no warning
	}{
		{"same hardware", []mcpRunResult{
			{Name: "a", Hardware: []benchv1alpha1.NodeHardware{ak("EPYC"), ak("EPYC"), k6("EPYC")}},
			{Name: "b", Hardware: []benchv1alpha1.NodeHardware{ak("EPYC"), k6("EPYC")}},
		}, ""},
		{"authentik on a different CPU", []mcpRunResult{
			{Name: "a", Hardware: []benchv1alpha1.NodeHardware{ak("EPYC"), k6("EPYC")}},
			{Name: "b", Hardware: []benchv1alpha1.NodeHardware{ak("EPYC"), ak("Xeon"), k6("EPYC")}},
		}, "Authentik pods of b ran on EPYC + Xeon, but a ran on EPYC"},
		{"k6 on a different CPU", []mcpRunResult{
			{Name: "a", Hardware: []benchv1alpha1.NodeHardware{k6("EPYC")}},
			{Name: "b", Hardware: []benchv1alpha1.NodeHardware{k6("Xeon")}},
		}, "K6 pods of b"},
		{"old run without hardware is skipped", []mcpRunResult{
			{Name: "a"},
			{Name: "b", Hardware: []benchv1alpha1.NodeHardware{ak("Xeon")}},
		}, ""},
	} {
		got := hardwareMismatch(tc.runs)
		if tc.want == "" && got != "" || tc.want != "" && !strings.Contains(got, tc.want) {
			t.Errorf("%s: hardwareMismatch = %q, want %q", tc.name, got, tc.want)
		}
	}
}
