package controller

import (
	"context"
	"time"

	. "github.com/onsi/ginkgo/v2"
	. "github.com/onsi/gomega"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/tools/record"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/reconcile"

	benchv1alpha1 "github.com/authentik-labs/akbench/api/v1alpha1"
)

var _ = Describe("NightlyBenchmark Controller", func() {
	It("runs a release, then summarizes it once it has burned", func() {
		ctx := context.Background()
		key := types.NamespacedName{Name: "nightly-it", Namespace: "default"}
		nb := &benchv1alpha1.NightlyBenchmark{
			Name: key.Name, Namespace: key.Namespace,
			Spec: benchv1alpha1.NightlyBenchmarkSpec{
				Duration: metav1.Duration{Duration: 8 * time.Hour},
				TestCase: benchv1alpha1.TestCaseSpec{Profile: benchv1alpha1.ProfileBurn, Templates: []string{"mixed-usage"}},
			},
		}
		Expect(k8sClient.Create(ctx, nb)).To(Succeed())
		DeferCleanup(func() { _ = k8sClient.Delete(ctx, nb) })

		r := &NightlyBenchmarkReconciler{
			Client: k8sClient, Scheme: k8sClient.Scheme(), Recorder: record.NewFakeRecorder(100),
			LatestBuild: func(context.Context, string) (string, error) { return "abc123", nil },
			Summarize: func(_ context.Context, _, testid string, window time.Duration, _ time.Time) (benchv1alpha1.NightlyResult, error) {
				Expect(testid).To(Equal("nightly-it-2026-12-0-mixed-usage"))
				Expect(window).To(Equal(8 * time.Hour))
				return benchv1alpha1.NightlyResult{Values: map[string]string{"http_reqs": "412.5"}}, nil
			},
		}
		reconcileOnce := func() {
			_, err := r.Reconcile(ctx, reconcile.Request{NamespacedName: key})
			Expect(err).NotTo(HaveOccurred())
			Expect(k8sClient.Get(ctx, key, nb)).To(Succeed())
		}

		By("waiting for the first night")
		reconcileOnce()
		Expect(nb.Status.Active).To(BeNil())

		By("starting a release run")
		nb.Annotations = map[string]string{benchv1alpha1.AnnotationRunRelease: "2026.12.0"}
		Expect(k8sClient.Update(ctx, nb)).To(Succeed())
		reconcileOnce()
		Expect(nb.Annotations).NotTo(HaveKey(benchv1alpha1.AnnotationRunRelease))
		Expect(nb.Status.Active).NotTo(BeNil())
		var tc benchv1alpha1.TestCase
		Expect(k8sClient.Get(ctx, types.NamespacedName{Name: "nightly-it-2026-12-0", Namespace: "default"}, &tc)).To(Succeed())
		Expect(tc.Spec.Variants).To(Equal([]benchv1alpha1.TestCaseVariant{{Name: "release", Image: nightlyReleaseImage, Tag: "2026.12.0"}}))
		Expect(tc.Spec.Seed).NotTo(BeNil())

		By("finishing once the load has run for the duration")
		tc.Status.BurnStartAt = &metav1.Time{Time: time.Now().Add(-9 * time.Hour)}
		Expect(k8sClient.Status().Update(ctx, &tc)).To(Succeed())
		reconcileOnce()
		Expect(nb.Status.Active).To(BeNil())
		var result benchv1alpha1.BenchmarkResult
		Expect(k8sClient.Get(ctx, types.NamespacedName{Name: "nightly-it-2026-12-0", Namespace: "default"}, &result)).To(Succeed())
		DeferCleanup(func() { _ = k8sClient.Delete(ctx, &result) })
		Expect(result.Labels).To(HaveKeyWithValue(benchv1alpha1.LabelNightlyBenchmark, "nightly-it"))
		Expect(result.Spec.Release).To(Equal("2026.12.0"))
		Expect(result.Spec.Results).To(Equal([]benchv1alpha1.NightlyResult{{Template: "mixed-usage", Values: map[string]string{"http_reqs": "412.5"}}}))
		Expect(k8sClient.Get(ctx, client.ObjectKeyFromObject(&tc), &tc)).To(Succeed())
		Expect(tc.Spec.Archived).To(BeTrue())

		By("starting a run outside the schedule")
		nb.Annotations = map[string]string{benchv1alpha1.AnnotationRunNow: ""}
		Expect(k8sClient.Update(ctx, nb)).To(Succeed())
		reconcileOnce()
		Expect(nb.Annotations).NotTo(HaveKey(benchv1alpha1.AnnotationRunNow))
		Expect(nb.Status.Active).NotTo(BeNil())
		Expect(nb.Status.Active.Tag).To(Equal("gh-abc123"))
		Expect(nb.Status.LastScheduleTime).To(BeNil())
	})
})
