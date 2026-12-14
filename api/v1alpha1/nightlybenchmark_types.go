package v1alpha1

import (
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
)

// AnnotationRunRelease, set on a NightlyBenchmark to a release version
// (e.g. "2026.12.0"), runs that release through the same test as soon as no
// run is active. The reconciler removes it once the run starts. Its result
// is the release every later night's report compares against.
const AnnotationRunRelease = "bench.goauthentik.io/run-release"

// AnnotationRunNow, set on a NightlyBenchmark (to any value), starts a run
// of the branch's newest build as soon as no run is active, outside the
// schedule - with a short spec.duration, a way to try the whole flow. The
// reconciler removes it once the run starts.
const AnnotationRunNow = "bench.goauthentik.io/run-now"

// LabelNightlyBenchmark names the NightlyBenchmark a TestCase was created by.
const LabelNightlyBenchmark = "bench.goauthentik.io/nightly-benchmark"

// NightlyBenchmarkSpec defines a burn test that runs every night against a
// branch's newest published build, keeping each night's summary as a
// BenchmarkResult and posting how it compares to Slack once it finishes.
type NightlyBenchmarkSpec struct {
	// startTime is when each night's run starts, "HH:MM" in timeZone. A night
	// whose start passes while an earlier run is still active starts once that
	// run finishes.
	// +kubebuilder:validation:Pattern=`^([01][0-9]|2[0-3]):[0-5][0-9]$`
	// +kubebuilder:default="22:00"
	// +optional
	StartTime string `json:"startTime,omitempty"`

	// timeZone is the IANA time zone startTime, and the weeks the report
	// compares against, are in.
	// +kubebuilder:default=UTC
	// +optional
	TimeZone string `json:"timeZone,omitempty"`

	// duration is how long each night burns, counted from when its load
	// starts.
	// +kubebuilder:default="8h"
	// +optional
	Duration metav1.Duration `json:"duration,omitempty"`

	// branch is the authentik branch whose newest dev-server build each night
	// runs.
	// +kubebuilder:default=main
	// +optional
	Branch string `json:"branch,omitempty"`

	// testCase is the parent TestCase each night creates (see
	// TestCaseSpec.templates): its templates, shared deployment and load
	// shape. profile is always Burn and variants are set per night. seed
	// defaults to one derived from this object's name, so every night replays
	// the same sequence.
	TestCase TestCaseSpec `json:"testCase"`

	// slackWebhookSecretRef selects the Slack incoming webhook URL each
	// night's report is posted to. Unset, nothing is posted.
	// +optional
	SlackWebhookSecretRef *corev1.SecretKeySelector `json:"slackWebhookSecretRef,omitempty"`
}

// NightlyRun is one night's run, or one release's. A finished one is kept as
// a BenchmarkResult.
type NightlyRun struct {
	// testCase is the parent TestCase the run created.
	TestCase string `json:"testCase"`

	// image and tag are the authentik build that ran.
	Image string `json:"image"`
	Tag   string `json:"tag"`

	// commit is the branch commit a nightly run built from.
	// +optional
	Commit string `json:"commit,omitempty"`

	// release is the version a release run (AnnotationRunRelease) ran.
	// +optional
	Release string `json:"release,omitempty"`

	// scheduledAt is when the run was started.
	ScheduledAt metav1.Time `json:"scheduledAt"`

	// burnStartedAt is when its load started.
	// +optional
	BurnStartedAt *metav1.Time `json:"burnStartedAt,omitempty"`

	// finishedAt is when its load was stopped.
	// +optional
	FinishedAt *metav1.Time `json:"finishedAt,omitempty"`

	// results are its summary, one per template, over the whole burn.
	// +optional
	Results []NightlyResult `json:"results,omitempty"`

	// error is why the run has no results.
	// +optional
	Error string `json:"error,omitempty"`
}

// NightlyResult is one template's summary of a run.
type NightlyResult struct {
	Template string `json:"template"`
	// values maps the compare view's summary metrics (see /metrics/compare)
	// to their value, formatted as a decimal number. A metric without data
	// is absent.
	// +optional
	Values map[string]string `json:"values,omitempty"`
	// resources is the deployment's CPU and memory use over the run.
	// +optional
	Resources []NightlyResourceUsage `json:"resources,omitempty"`
}

// NightlyResourceUsage is one component's summed CPU (cores) and memory
// (bytes) use over a run.
type NightlyResourceUsage struct {
	// component is server, worker, postgres, or total (every pod of the
	// deployment).
	Component string `json:"component"`
	// values maps cpu_min, cpu_avg, cpu_max, memory_min, memory_avg and
	// memory_max (one-minute samples) to their value, formatted as a decimal
	// number. A metric without data is absent.
	// +optional
	Values map[string]string `json:"values,omitempty"`
}

// NightlyBenchmarkStatus defines the observed state of NightlyBenchmark.
type NightlyBenchmarkStatus struct {
	// +listType=map
	// +listMapKey=type
	// +optional
	Conditions []metav1.Condition `json:"conditions,omitempty"`

	// +optional
	Phase ReconcilePhase `json:"phase,omitempty"`

	// lastScheduleTime is the latest night a run was started for.
	// +optional
	LastScheduleTime *metav1.Time `json:"lastScheduleTime,omitempty"`

	// active is the run in progress.
	// +optional
	Active *NightlyRun `json:"active,omitempty"`

	// +optional
	ObservedGeneration int64 `json:"observedGeneration,omitempty"`
}

// +kubebuilder:object:root=true
// +kubebuilder:subresource:status
// +kubebuilder:printcolumn:name="Start",type=string,JSONPath=`.spec.startTime`
// +kubebuilder:printcolumn:name="Branch",type=string,JSONPath=`.spec.branch`
// +kubebuilder:printcolumn:name="Active",type=string,JSONPath=`.status.active.testCase`
// +kubebuilder:printcolumn:name="Last",type=date,JSONPath=`.status.lastScheduleTime`
// +kubebuilder:printcolumn:name="Phase",type=string,JSONPath=`.status.phase`

// NightlyBenchmark is the Schema for the nightlybenchmarks API
type NightlyBenchmark struct {
	metav1.TypeMeta `json:",inline"`

	// +optional
	metav1.ObjectMeta `json:"metadata,omitzero"`

	// +required
	Spec NightlyBenchmarkSpec `json:"spec"`

	// +optional
	Status NightlyBenchmarkStatus `json:"status,omitzero"`
}

// +kubebuilder:object:root=true

// NightlyBenchmarkList contains a list of NightlyBenchmark
type NightlyBenchmarkList struct {
	metav1.TypeMeta `json:",inline"`
	metav1.ListMeta `json:"metadata,omitzero"`
	Items           []NightlyBenchmark `json:"items"`
}

func init() {
	SchemeBuilder.Register(func(s *runtime.Scheme) error {
		s.AddKnownTypes(SchemeGroupVersion, &NightlyBenchmark{}, &NightlyBenchmarkList{})
		return nil
	})
}
