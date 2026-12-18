package v1alpha1

import (
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
)

// TestRunPhase tracks a single Quick execution of a TestCase.
// +kubebuilder:validation:Enum=Pending;Running;Succeeded;Failed
type TestRunPhase string

const (
	TestRunPending   TestRunPhase = "Pending"
	TestRunRunning   TestRunPhase = "Running"
	TestRunSucceeded TestRunPhase = "Succeeded"
	TestRunFailed    TestRunPhase = "Failed"
)

// TestRunOverrides lets a single run adjust load shape without mutating the
// TestCase it comes from.
type TestRunOverrides struct {
	// +optional
	VUs *int32 `json:"vus,omitempty"`
	// +optional
	Iterations *int32 `json:"iterations,omitempty"`
	// +kubebuilder:validation:Minimum=1
	// +optional
	Rate *int32 `json:"rate,omitempty"`
	// +optional
	Flow *string `json:"flow,omitempty"`
}

// TestRunSpec requests one bounded (Quick) execution of a TestCase.
type TestRunSpec struct {
	TestCaseRef corev1.LocalObjectReference `json:"testCaseRef"`

	// deploymentRef pins this run to one specific entry of the TestCase's
	// own TestCase.Deployments() - needed once a TestCase can target more
	// than one AuthentikDeployment, since one TestRun is still exactly one
	// Job against exactly one deployment ("Run now" fans out into one
	// TestRun per deployment rather than teaching TestRun to run several
	// Jobs itself). Unset on every TestRun created before multi-deployment
	// TestCases existed; TestRunReconciler falls back to the resolved
	// TestCase's own Deployments()[0] in that case, which is always correct
	// for those older, inherently single-deployment runs.
	// +optional
	DeploymentRef *corev1.LocalObjectReference `json:"deploymentRef,omitempty"`

	// +optional
	Overrides *TestRunOverrides `json:"overrides,omitempty"`
}

// HardwareRole is which part of a run a NodeHardware entry describes.
// +kubebuilder:validation:Enum=Authentik;K6
type HardwareRole string

const (
	// HardwareRoleAuthentik covers the deployment's own pods: server,
	// worker and postgres.
	HardwareRoleAuthentik HardwareRole = "Authentik"
	// HardwareRoleK6 covers the run's k6 runner pod.
	HardwareRoleK6 HardwareRole = "K6"
)

// NodeHardware is one Kubernetes node a run used and where it physically ran.
type NodeHardware struct {
	Role HardwareRole `json:"role"`
	// node is the Kubernetes node name, which is also its Incus instance name.
	Node string `json:"node"`
	// host is the Incus cluster member the node's VM ran on. Empty on a
	// standalone Incus server or when Incus couldn't be asked.
	// +optional
	Host string `json:"host,omitempty"`
	// cpuModel is the host's CPU, as Incus reports it.
	// +optional
	CPUModel string `json:"cpuModel,omitempty"`
}

// TestRunStatus defines the observed state of TestRun.
type TestRunStatus struct {
	// +optional
	Phase TestRunPhase `json:"phase,omitempty"`

	// resolvedSpec is an audit snapshot of the TestCaseSpec this run actually
	// used, with overrides merged in, independent of later edits/deletes of
	// the TestCase itself.
	// +optional
	ResolvedSpec *TestCaseSpec `json:"resolvedSpec,omitempty"`

	// +optional
	JobRef *corev1.LocalObjectReference `json:"jobRef,omitempty"`
	// +optional
	StartTime *metav1.Time `json:"startTime,omitempty"`
	// +optional
	CompletionTime *metav1.Time `json:"completionTime,omitempty"`
	// +optional
	GrafanaAnnotationID *int64 `json:"grafanaAnnotationID,omitempty"`

	// hardware records which machines this run's authentik and k6 pods ran
	// on: the node, the Incus cluster member hosting it and that member's
	// CPU. Captured once, as soon as the k6 pod is scheduled, for
	// deployments on an Incus-backed WorkloadCluster. Compare runs only when
	// their hardware matches - see WorkerPoolSpec's incus.target for keeping
	// benchmark pools on identical hosts.
	// +listType=atomic
	// +optional
	Hardware []NodeHardware `json:"hardware,omitempty"`

	// +listType=map
	// +listMapKey=type
	// +optional
	Conditions []metav1.Condition `json:"conditions,omitempty"`
}

// +kubebuilder:object:root=true
// +kubebuilder:subresource:status
// +kubebuilder:printcolumn:name="TestCase",type=string,JSONPath=`.spec.testCaseRef.name`
// +kubebuilder:printcolumn:name="Phase",type=string,JSONPath=`.status.phase`
// +kubebuilder:printcolumn:name="Started",type=date,JSONPath=`.status.startTime`

// TestRun is the Schema for the testruns API
type TestRun struct {
	metav1.TypeMeta `json:",inline"`

	// +optional
	metav1.ObjectMeta `json:"metadata,omitzero"`

	// +required
	Spec TestRunSpec `json:"spec"`

	// +optional
	Status TestRunStatus `json:"status,omitzero"`
}

// +kubebuilder:object:root=true

// TestRunList contains a list of TestRun
type TestRunList struct {
	metav1.TypeMeta `json:",inline"`
	metav1.ListMeta `json:"metadata,omitzero"`
	Items           []TestRun `json:"items"`
}

func init() {
	SchemeBuilder.Register(func(s *runtime.Scheme) error {
		s.AddKnownTypes(SchemeGroupVersion, &TestRun{}, &TestRunList{})
		return nil
	})
}
