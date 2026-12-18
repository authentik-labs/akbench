package controller

import (
	"context"
	"fmt"
	"slices"

	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/apimachinery/pkg/selection"
	"k8s.io/apimachinery/pkg/types"
	"sigs.k8s.io/controller-runtime/pkg/client"
	logf "sigs.k8s.io/controller-runtime/pkg/log"

	benchv1alpha1 "github.com/authentik-labs/akbench/api/v1alpha1"
	"github.com/authentik-labs/akbench/internal/incus"
)

// lookupInstanceHosts is incus.InstanceHosts, swappable in tests.
var lookupInstanceHosts = incus.InstanceHosts

// hardwareGroup is one set of pods whose nodes a TestRun records: the
// deployment's own pods, or the run's k6 pods.
type hardwareGroup struct {
	role     benchv1alpha1.HardwareRole
	cluster  string
	selector labels.Selector
	// required groups must have a scheduled pod before the snapshot is
	// taken - the k6 pod, which is what the run's numbers are measured by.
	required bool
}

// recordHardware fills run.Status.Hardware once the run's k6 pod has been
// scheduled, and reports whether it did. A run whose pods aren't on an
// Incus-backed WorkloadCluster gets no hardware and is never retried. Lookup
// failures past finding the pods are logged and leave host/CPU empty rather
// than blocking the run: this is a record for comparing runs, not a
// precondition for running one.
func (r *TestRunReconciler) recordHardware(ctx context.Context, run *benchv1alpha1.TestRun) (bool, error) {
	if len(run.Status.Hardware) > 0 || run.Status.ResolvedSpec == nil || run.Status.JobRef == nil || r.Tracker == nil {
		return false, nil
	}
	deploymentRef, err := resolvedRunDeploymentRef(&run.Spec, run.Status.ResolvedSpec)
	if err != nil {
		return false, nil
	}
	var topo benchv1alpha1.AuthentikDeployment
	if err := r.Get(ctx, types.NamespacedName{Name: deploymentRef.Name, Namespace: run.Namespace}, &topo); err != nil {
		return false, client.IgnoreNotFound(err)
	}
	runnerCluster := topo.Spec.ClusterRef.Name
	if ref := run.Status.ResolvedSpec.RunnerClusterRef; ref != nil && ref.Name != "" {
		runnerCluster = ref.Name
	}
	groups := []hardwareGroup{
		{
			role:     benchv1alpha1.HardwareRoleAuthentik,
			cluster:  topo.Spec.ClusterRef.Name,
			selector: authentikPodSelector(deploymentRef.Name),
		},
		{
			role:     benchv1alpha1.HardwareRoleK6,
			cluster:  runnerCluster,
			selector: labels.SelectorFromSet(labels.Set{batchv1.JobNameLabel: run.Status.JobRef.Name}),
			required: true,
		},
	}

	var hardware []benchv1alpha1.NodeHardware
	for _, g := range groups {
		entries, ready, err := r.groupHardware(ctx, run.Namespace, g)
		if err != nil {
			return false, err
		}
		if !ready {
			return false, nil
		}
		hardware = append(hardware, entries...)
	}
	if len(hardware) == 0 {
		return false, nil
	}
	run.Status.Hardware = hardware
	return true, nil
}

// authentikPodSelector matches the deployment's own pods (server, worker,
// postgres) but not the k6 runners or test dependencies, which carry the
// same deployment label.
func authentikPodSelector(deploymentName string) labels.Selector {
	sel := labels.SelectorFromSet(labels.Set{benchv1alpha1.LabelDeployment: deploymentName})
	for _, key := range []string{benchv1alpha1.LabelTestCase, benchv1alpha1.LabelDependencyOf} {
		req, _ := labels.NewRequirement(key, selection.DoesNotExist, nil)
		sel = sel.Add(*req)
	}
	return sel
}

// groupHardware returns g's entries, or ready=false while a required group
// has no scheduled pod yet. A group not on an Incus-backed WorkloadCluster
// contributes nothing and counts as ready.
func (r *TestRunReconciler) groupHardware(ctx context.Context, namespace string, g hardwareGroup) ([]benchv1alpha1.NodeHardware, bool, error) {
	if g.cluster == "" {
		return nil, true, nil
	}
	wc := resolveWorkloadCluster(ctx, r.Client, namespace, g.cluster)
	if wc == nil || wc.Spec.Incus == nil {
		return nil, true, nil
	}
	// Uncached: a cached List would start a cluster-wide Pod informer on
	// the workload cluster for a one-off read.
	rc, err := r.Tracker.GetUncachedClient(ctx, client.ObjectKey{Namespace: namespace, Name: g.cluster})
	if err != nil {
		return nil, false, nil //nolint:nilerr // cluster not reachable yet; the next poll retries
	}
	var pods corev1.PodList
	if err := rc.List(ctx, &pods, client.MatchingLabelsSelector{Selector: g.selector}); err != nil {
		return nil, false, fmt.Errorf("list %s pods: %w", g.role, err)
	}
	nodes := scheduledNodes(pods.Items)
	if len(nodes) == 0 {
		return nil, !g.required, nil
	}

	hosts := map[string]incus.Host{}
	var secret corev1.Secret
	key := types.NamespacedName{Name: wc.Spec.Incus.LXCSecretRef.Name, Namespace: wc.Namespace}
	if err := r.Get(ctx, key, &secret); err != nil {
		logf.FromContext(ctx).Error(err, "Failed to get Incus connection Secret for TestRun hardware", "secret", key.Name)
	} else if found, err := lookupInstanceHosts(ctx, incus.FromSecret(&secret), nodes); err != nil {
		logf.FromContext(ctx).Error(err, "Failed to look up Incus hosts for TestRun hardware", "cluster", g.cluster)
	} else {
		hosts = found
	}
	return nodeHardware(g.role, nodes, hosts), true, nil
}

// scheduledNodes returns the distinct, sorted nodes of pods that have one and
// haven't finished.
func scheduledNodes(pods []corev1.Pod) []string {
	var nodes []string
	for _, p := range pods {
		if p.Spec.NodeName == "" || p.Status.Phase == corev1.PodFailed || !p.DeletionTimestamp.IsZero() {
			continue
		}
		nodes = append(nodes, p.Spec.NodeName)
	}
	slices.Sort(nodes)
	return slices.Compact(nodes)
}

// nodeHardware pairs each node with its host, if known, keeping nodes' order.
func nodeHardware(role benchv1alpha1.HardwareRole, nodes []string, hosts map[string]incus.Host) []benchv1alpha1.NodeHardware {
	out := make([]benchv1alpha1.NodeHardware, 0, len(nodes))
	for _, node := range nodes {
		h := hosts[node]
		out = append(out, benchv1alpha1.NodeHardware{Role: role, Node: node, Host: h.Member, CPUModel: h.CPUModel})
	}
	return out
}
