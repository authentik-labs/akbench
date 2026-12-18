package controller

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/tools/record"
	ctrl "sigs.k8s.io/controller-runtime"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/controller/controllerutil"
	logf "sigs.k8s.io/controller-runtime/pkg/log"

	benchv1alpha1 "github.com/authentik-labs/akbench/api/v1alpha1"
	"github.com/authentik-labs/akbench/internal/api"
	"github.com/authentik-labs/akbench/internal/registry"
)

const (
	// nightlyDevImage publishes every commit CI builds as gh-<sha>; nightly
	// runs use it. Releases are in nightlyReleaseImage, tagged by version.
	nightlyDevImage     = "ghcr.io/goauthentik/dev-server"
	nightlyReleaseImage = "ghcr.io/goauthentik/server"
	nightlyRepo         = "goauthentik/authentik"
	// nightlySummarizeGrace is how long a failing Prometheus query is
	// retried before the run is recorded without results.
	nightlySummarizeGrace = 30 * time.Minute
)

// NightlyBenchmarkReconciler starts a parent TestCase against a branch's
// newest build every night, stops it after spec.duration, keeps its summary
// as a BenchmarkResult and posts a report to Slack.
type NightlyBenchmarkReconciler struct {
	client.Client
	Scheme   *runtime.Scheme
	Recorder record.EventRecorder
	// HTTP reaches GitHub, ghcr.io, Prometheus and Slack.
	HTTP *http.Client
	// LatestBuild returns the newest commit on branch with a published
	// dev-server image, and Summarize a testid's k6 and resource summary
	// (Template left unset); both default to the real lookups and are
	// replaced in tests.
	LatestBuild func(ctx context.Context, branch string) (string, error)
	Summarize   func(ctx context.Context, namespace, testid string, window time.Duration, at time.Time) (benchv1alpha1.NightlyResult, error)
}

// +kubebuilder:rbac:groups=bench.goauthentik.io,resources=nightlybenchmarks,verbs=get;list;watch;create;update;patch;delete
// +kubebuilder:rbac:groups=bench.goauthentik.io,resources=nightlybenchmarks/status,verbs=get;update;patch
// +kubebuilder:rbac:groups=bench.goauthentik.io,resources=nightlybenchmarks/finalizers,verbs=update
// +kubebuilder:rbac:groups=bench.goauthentik.io,resources=testcases,verbs=get;list;watch;create;update;patch;delete
// +kubebuilder:rbac:groups=bench.goauthentik.io,resources=benchmarkresults,verbs=get;list;watch;create;update;patch
// +kubebuilder:rbac:groups="",resources=secrets,verbs=get;list;watch

func (r *NightlyBenchmarkReconciler) Reconcile(ctx context.Context, req ctrl.Request) (ctrl.Result, error) {
	var nb benchv1alpha1.NightlyBenchmark
	if err := r.Get(ctx, req.NamespacedName, &nb); err != nil {
		return ctrl.Result{}, client.IgnoreNotFound(err)
	}
	loc, err := time.LoadLocation(nb.Spec.TimeZone)
	if err != nil {
		return ctrl.Result{}, r.setReady(ctx, &nb, metav1.ConditionFalse, benchv1alpha1.ReasonReconcileError, "invalid timeZone: "+err.Error())
	}

	now := time.Now()
	var finished *benchv1alpha1.NightlyRun
	var wait time.Duration
	if nb.Status.Active != nil {
		if finished, wait, err = r.progress(ctx, &nb, now); err != nil {
			return ctrl.Result{}, err
		}
	}
	if nb.Status.Active == nil {
		if wait, err = r.startIfDue(ctx, &nb, loc, now); err != nil {
			_ = r.setReady(ctx, &nb, metav1.ConditionFalse, benchv1alpha1.ReasonReconcileError, err.Error())
			return ctrl.Result{}, err
		}
	}
	msg := "waiting for the next night"
	if nb.Status.Active != nil {
		msg = "running " + nb.Status.Active.TestCase
	}
	if err := r.setReady(ctx, &nb, metav1.ConditionTrue, benchv1alpha1.ReasonReady, msg); err != nil {
		return ctrl.Result{}, err
	}
	// Only once the run is no longer active: a failed post isn't retried,
	// but neither is a run ever reported twice.
	if finished != nil {
		r.notify(ctx, &nb, finished)
	}
	return ctrl.Result{RequeueAfter: wait}, nil
}

func (r *NightlyBenchmarkReconciler) setReady(ctx context.Context, nb *benchv1alpha1.NightlyBenchmark, status metav1.ConditionStatus, reason, msg string) error {
	setCondition(r.Recorder, nb, &nb.Status.Conditions, nb.Generation, benchv1alpha1.ConditionReady, status, reason, msg)
	nb.Status.ObservedGeneration = nb.Generation
	nb.Status.Phase = benchv1alpha1.PhaseFor(nb.Status.Conditions)
	return r.Status().Update(ctx, nb)
}

// progress moves the active run along: records when its load started and,
// once it has burned for spec.duration (or never started within it),
// archives its TestCase, summarizes it into a BenchmarkResult and clears
// it. wait is how long until it should be looked at again.
func (r *NightlyBenchmarkReconciler) progress(ctx context.Context, nb *benchv1alpha1.NightlyBenchmark, now time.Time) (*benchv1alpha1.NightlyRun, time.Duration, error) {
	run := nb.Status.Active
	duration := nb.Spec.Duration.Duration
	var tc benchv1alpha1.TestCase
	err := r.Get(ctx, types.NamespacedName{Namespace: nb.Namespace, Name: run.TestCase}, &tc)
	switch {
	case apierrors.IsNotFound(err):
		run.Error = "TestCase " + run.TestCase + " was deleted"
	case err != nil:
		return nil, 0, err
	default:
		// The parent clears burnStartAt once archived, so it's kept here.
		if run.BurnStartedAt == nil && tc.Status.BurnStartAt != nil {
			run.BurnStartedAt = tc.Status.BurnStartAt.DeepCopy()
		}
		if run.BurnStartedAt == nil {
			if deadline := run.ScheduledAt.Add(duration); now.Before(deadline) {
				return nil, deadline.Sub(now), nil
			}
			reason := "not ready"
			if c := meta.FindStatusCondition(tc.Status.Conditions, benchv1alpha1.ConditionReady); c != nil {
				reason = c.Message
			}
			run.Error = "load never started: " + reason
		} else {
			end := run.BurnStartedAt.Add(duration)
			if now.Before(end) {
				return nil, end.Sub(now), nil
			}
			results, err := r.summarize(ctx, nb.Namespace, &tc, duration, end)
			if err != nil {
				if now.Before(end.Add(nightlySummarizeGrace)) {
					return nil, 0, err
				}
				run.Error = "summarize: " + err.Error()
			}
			run.Results = results
		}
		if !tc.Spec.Archived {
			patch := client.MergeFrom(tc.DeepCopy())
			tc.Spec.Archived = true
			if err := r.Patch(ctx, &tc, patch); err != nil {
				return nil, 0, err
			}
		}
	}
	run.FinishedAt = &metav1.Time{Time: now.Truncate(time.Second)}
	if err := r.saveResult(ctx, nb, run); err != nil {
		return nil, 0, err
	}
	nb.Status.Active = nil
	logf.FromContext(ctx).Info("Finished nightly run", "testCase", run.TestCase, "error", run.Error)
	return run, 0, nil
}

// saveResult creates or replaces run's BenchmarkResult (a release run
// again replaces its earlier result).
func (r *NightlyBenchmarkReconciler) saveResult(ctx context.Context, nb *benchv1alpha1.NightlyBenchmark, run *benchv1alpha1.NightlyRun) error {
	result := benchv1alpha1.BenchmarkResult{Name: run.TestCase, Namespace: nb.Namespace}
	op, err := controllerutil.CreateOrUpdate(ctx, r.Client, &result, func() error {
		result.Labels = map[string]string{benchv1alpha1.LabelNightlyBenchmark: nb.Name}
		result.Spec = *run.DeepCopy()
		return nil
	})
	if err == nil {
		logf.FromContext(ctx).Info("Saved BenchmarkResult", "name", result.Name, "operation", op)
	}
	return err
}

func (r *NightlyBenchmarkReconciler) summarize(ctx context.Context, namespace string, tc *benchv1alpha1.TestCase, window time.Duration, end time.Time) ([]benchv1alpha1.NightlyResult, error) {
	var results []benchv1alpha1.NightlyResult
	for _, template := range tc.Spec.Templates {
		result, err := r.Summarize(ctx, namespace, tc.ChildName(template), window, end)
		if err != nil {
			return nil, err
		}
		result.Template = template
		results = append(results, result)
	}
	return results, nil
}

// nextSlot is the first startTime ("HH:MM" in loc) strictly after t.
func nextSlot(t time.Time, startTime string, loc *time.Location) time.Time {
	hour, minute := 22, 0
	if h, m, ok := strings.Cut(startTime, ":"); ok {
		hour, _ = strconv.Atoi(h)
		minute, _ = strconv.Atoi(m)
	}
	t = t.In(loc)
	slot := time.Date(t.Year(), t.Month(), t.Day(), hour, minute, 0, 0, loc)
	if !slot.After(t) {
		slot = time.Date(t.Year(), t.Month(), t.Day()+1, hour, minute, 0, 0, loc)
	}
	return slot
}

// startIfDue starts a release run or an unscheduled one if asked for
// (AnnotationRunRelease, AnnotationRunNow), else tonight's run once its slot
// has come. wait is how long until the next slot.
func (r *NightlyBenchmarkReconciler) startIfDue(ctx context.Context, nb *benchv1alpha1.NightlyBenchmark, loc *time.Location, now time.Time) (time.Duration, error) {
	last := nb.CreationTimestamp.Time
	if nb.Status.LastScheduleTime != nil {
		last = nb.Status.LastScheduleTime.Time
	}
	slot := nextSlot(last, nb.Spec.StartTime, loc)
	release := nb.Annotations[benchv1alpha1.AnnotationRunRelease]
	_, runNow := nb.Annotations[benchv1alpha1.AnnotationRunNow]
	scheduled := release == "" && !runNow
	if scheduled && now.Before(slot) {
		return slot.Sub(now), nil
	}

	run := benchv1alpha1.NightlyRun{ScheduledAt: metav1.Time{Time: now.Truncate(time.Second)}}
	variant := benchv1alpha1.TestCaseVariant{Name: "release", Image: nightlyReleaseImage, Tag: release}
	if release != "" {
		run.TestCase = nb.Name + "-" + nameSegment(release)
		run.Release = release
	} else {
		sha, err := r.LatestBuild(ctx, nb.Spec.Branch)
		if err != nil {
			return 0, fmt.Errorf("find the newest %s build: %w", nb.Spec.Branch, err)
		}
		run.TestCase = nb.Name + "-" + slot.Format("20060102")
		if runNow {
			run.TestCase = nb.Name + "-" + now.In(loc).Format("20060102-1504")
		}
		run.Commit = sha
		variant = benchv1alpha1.TestCaseVariant{Name: nameSegment(nb.Spec.Branch), Image: nightlyDevImage, Tag: "gh-" + sha}
	}
	run.Image, run.Tag = variant.Image, variant.Tag

	if err := r.deleteEarlierRuns(ctx, nb, run.TestCase); err != nil {
		return 0, err
	}
	tc := benchv1alpha1.TestCase{
		Name: run.TestCase, Namespace: nb.Namespace,
		Labels: map[string]string{benchv1alpha1.LabelNightlyBenchmark: nb.Name}}
	tc.Spec = *nb.Spec.TestCase.DeepCopy()
	tc.Spec.Profile = benchv1alpha1.ProfileBurn
	tc.Spec.Archived = false
	tc.Spec.Variants = []benchv1alpha1.TestCaseVariant{variant}
	tc.Spec.BaselineVariant = ""
	if tc.Spec.Seed == nil {
		// Derived from the NightlyBenchmark, not each night's TestCase, so
		// every night replays the same sequence.
		seed := int64((&benchv1alpha1.TestCase{Name: nb.Name}).Seed())
		tc.Spec.Seed = &seed
	}
	tc.Spec.ExtraTags = map[string]string{"nightly": nb.Name, "build": variant.Tag}
	maps.Copy(tc.Spec.ExtraTags, nb.Spec.TestCase.ExtraTags)
	if err := controllerutil.SetControllerReference(nb, &tc, r.Scheme); err != nil {
		return 0, err
	}
	if err := r.Create(ctx, &tc); err != nil {
		if !apierrors.IsAlreadyExists(err) {
			return 0, err
		}
		// Created before a failed status update: pick it back up.
		if err := r.Get(ctx, client.ObjectKeyFromObject(&tc), &tc); err != nil {
			return 0, err
		}
		if tc.DeletionTimestamp != nil || len(tc.Spec.Variants) != 1 {
			return 0, fmt.Errorf("TestCase %s already exists", tc.Name)
		}
		run.Image, run.Tag = tc.Spec.Variants[0].Image, tc.Spec.Variants[0].Tag
		run.Commit = strings.TrimPrefix(run.Tag, "gh-")
		if release != "" {
			run.Commit = ""
		}
	} else {
		logf.FromContext(ctx).Info("Created TestCase", "name", tc.Name, "tag", variant.Tag)
	}

	if !scheduled {
		// The patch response carries the stored status, which would drop
		// a run progress just finished.
		status := nb.Status.DeepCopy()
		patch := client.MergeFrom(nb.DeepCopy())
		delete(nb.Annotations, benchv1alpha1.AnnotationRunRelease)
		delete(nb.Annotations, benchv1alpha1.AnnotationRunNow)
		if err := r.Patch(ctx, nb, patch); err != nil {
			return 0, err
		}
		nb.Status = *status
	} else {
		nb.Status.LastScheduleTime = &metav1.Time{Time: slot}
	}
	nb.Status.Active = &run
	return 0, nil
}

// deleteEarlierRuns deletes the TestCases (and with them their
// deployments) of earlier runs: kept archived until the next run so the
// last one can still be looked into, then out of its way.
func (r *NightlyBenchmarkReconciler) deleteEarlierRuns(ctx context.Context, nb *benchv1alpha1.NightlyBenchmark, keep string) error {
	var list benchv1alpha1.TestCaseList
	if err := r.List(ctx, &list, client.InNamespace(nb.Namespace), client.MatchingLabels{benchv1alpha1.LabelNightlyBenchmark: nb.Name}); err != nil {
		return err
	}
	for i := range list.Items {
		tc := &list.Items[i]
		if tc.Name == keep || tc.DeletionTimestamp != nil {
			continue
		}
		if err := r.Delete(ctx, tc); client.IgnoreNotFound(err) != nil {
			return err
		}
		logf.FromContext(ctx).Info("Deleted TestCase", "name", tc.Name)
	}
	return nil
}

// nameSegment turns a branch or version into part of an object name.
func nameSegment(s string) string {
	return strings.Trim(strings.Map(func(c rune) rune {
		if c >= 'a' && c <= 'z' || c >= '0' && c <= '9' {
			return c
		}
		if c >= 'A' && c <= 'Z' {
			return c + 'a' - 'A'
		}
		return '-'
	}, s), "-")
}

func (r *NightlyBenchmarkReconciler) notify(ctx context.Context, nb *benchv1alpha1.NightlyBenchmark, run *benchv1alpha1.NightlyRun) {
	ref := nb.Spec.SlackWebhookSecretRef
	if ref == nil {
		return
	}
	log := logf.FromContext(ctx)
	var list benchv1alpha1.BenchmarkResultList
	if err := r.List(ctx, &list, client.InNamespace(nb.Namespace), client.MatchingLabels{benchv1alpha1.LabelNightlyBenchmark: nb.Name}); err != nil {
		log.Error(err, "Failed to list BenchmarkResults", "nightlyBenchmark", nb.Name)
		return
	}
	var earlier []benchv1alpha1.NightlyRun
	for _, item := range list.Items {
		if item.Name != run.TestCase {
			earlier = append(earlier, item.Spec)
		}
	}
	slices.SortFunc(earlier, func(a, b benchv1alpha1.NightlyRun) int { return a.ScheduledAt.Compare(b.ScheduledAt.Time) })
	msg, problem := nightlyReport(nb, *run, earlier, reportMetrics())
	// A clean night isn't posted, only a regression or an error. A release
	// run always is: it's started by hand and becomes the new baseline.
	if !problem && run.Release == "" {
		log.Info("Skipped nightly report without regressions", "testCase", run.TestCase)
		return
	}
	if err := r.postSlack(ctx, nb.Namespace, ref, msg); err != nil {
		log.Error(err, "Failed to post nightly report to Slack", "testCase", run.TestCase)
		r.Recorder.Event(nb, corev1.EventTypeWarning, "SlackFailed", err.Error())
		return
	}
	log.Info("Posted nightly report to Slack", "testCase", run.TestCase)
}

func (r *NightlyBenchmarkReconciler) postSlack(ctx context.Context, namespace string, ref *corev1.SecretKeySelector, report slackMessage) error {
	var secret corev1.Secret
	if err := r.Get(ctx, types.NamespacedName{Namespace: namespace, Name: ref.Name}, &secret); err != nil {
		return err
	}
	url := strings.TrimSpace(string(secret.Data[ref.Key]))
	if url == "" {
		return fmt.Errorf("secret %s has no key %q", ref.Name, ref.Key)
	}
	body, err := json.Marshal(report)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := r.HTTP.Do(req)
	if err != nil {
		return err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		msg, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return fmt.Errorf("slack returned %s: %s", resp.Status, msg)
	}
	return nil
}

// latestBuild is the newest of branch's last 20 commits whose dev-server
// image CI has published (it only does once the commit's tests pass).
func (r *NightlyBenchmarkReconciler) latestBuild(ctx context.Context, branch string) (string, error) {
	url := "https://api.github.com/repos/" + nightlyRepo + "/commits?per_page=20&sha=" + branch
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	resp, err := r.HTTP.Do(req)
	if err != nil {
		return "", err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("github returned %s", resp.Status)
	}
	var commits []struct {
		SHA string `json:"sha"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&commits); err != nil {
		return "", err
	}
	checker := registry.Checker{HTTP: r.HTTP}
	for _, c := range commits {
		ok, err := checker.TagExists(ctx, nightlyDevImage, "gh-"+c.SHA)
		if err != nil {
			return "", err
		}
		if ok {
			return c.SHA, nil
		}
	}
	return "", errors.New("none of the newest 20 commits has a published image")
}

// summarizeTestID is the compare view's summary of testid, plus its
// deployment's resource use, over the window ending at.
func (r *NightlyBenchmarkReconciler) summarizeTestID(ctx context.Context, namespace, testid string, window time.Duration, at time.Time) (benchv1alpha1.NightlyResult, error) {
	var result benchv1alpha1.NightlyResult
	rows, err := api.Summarize(ctx, r.Client, r.HTTP, namespace, testid, window, at)
	if err != nil {
		return result, err
	}
	// One variant, so one target.
	if len(rows) > 0 {
		result.Values = formatValues(rows[0].Values)
	}
	usage, err := api.SummarizeResources(ctx, r.Client, r.HTTP, namespace, testid, window, at)
	if err != nil {
		return result, err
	}
	for _, u := range usage {
		result.Resources = append(result.Resources, benchv1alpha1.NightlyResourceUsage{Component: u.Component, Values: formatValues(u.Values)})
	}
	return result, nil
}

func formatValues(values map[string]float64) map[string]string {
	out := make(map[string]string, len(values))
	for k, v := range values {
		out[k] = strconv.FormatFloat(v, 'g', 6, 64)
	}
	return out
}

func (r *NightlyBenchmarkReconciler) SetupWithManager(mgr ctrl.Manager) error {
	if r.HTTP == nil {
		r.HTTP = &http.Client{Timeout: time.Minute}
	}
	if r.LatestBuild == nil {
		r.LatestBuild = r.latestBuild
	}
	if r.Summarize == nil {
		r.Summarize = r.summarizeTestID
	}
	return ctrl.NewControllerManagedBy(mgr).
		For(&benchv1alpha1.NightlyBenchmark{}).
		Owns(&benchv1alpha1.TestCase{}).
		Named("nightlybenchmark").
		Complete(r)
}
