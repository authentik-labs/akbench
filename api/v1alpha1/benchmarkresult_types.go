package v1alpha1

import (
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
)

// +kubebuilder:object:root=true
// +kubebuilder:printcolumn:name="Nightly",type=string,JSONPath=`.metadata.labels.bench\.goauthentik\.io/nightly-benchmark`
// +kubebuilder:printcolumn:name="Tag",type=string,JSONPath=`.spec.tag`
// +kubebuilder:printcolumn:name="Release",type=string,JSONPath=`.spec.release`
// +kubebuilder:printcolumn:name="Started",type=date,JSONPath=`.spec.scheduledAt`
// +kubebuilder:printcolumn:name="Error",type=string,JSONPath=`.spec.error`

// BenchmarkResult is the record of one finished NightlyBenchmark run, named
// after its TestCase and labeled with LabelNightlyBenchmark. It has no
// ownerReference, so results outlive the NightlyBenchmark that made them.
type BenchmarkResult struct {
	metav1.TypeMeta `json:",inline"`

	// +optional
	metav1.ObjectMeta `json:"metadata,omitzero"`

	// +required
	Spec NightlyRun `json:"spec"`
}

// +kubebuilder:object:root=true

// BenchmarkResultList contains a list of BenchmarkResult
type BenchmarkResultList struct {
	metav1.TypeMeta `json:",inline"`
	metav1.ListMeta `json:"metadata,omitzero"`
	Items           []BenchmarkResult `json:"items"`
}

func init() {
	SchemeBuilder.Register(func(s *runtime.Scheme) error {
		s.AddKnownTypes(SchemeGroupVersion, &BenchmarkResult{}, &BenchmarkResultList{})
		return nil
	})
}
