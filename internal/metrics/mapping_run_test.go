package metrics

import (
	"reflect"
	"testing"
	"time"
)

type runWant struct {
	nvidia, vgpuQ string
	gpus          int64
}

// checkMappingRun checks that every hypervisor of ps has one gpu_vm_mapping_run line with the
// wanted probe states, the hypervisor global tags and the timestamp of its gpu_vm_mapping rows.
func checkMappingRun(t *testing.T, ps []point, st int64, want map[string]runWant) {
	t.Helper()
	runs := filter(ps, func(p point) bool { return p.name == "gpu_vm_mapping_run" })
	if len(runs) != len(want) {
		t.Fatalf("%d run lines, want %d: %v", len(runs), len(want), runs)
	}
	for _, r := range runs {
		host := r.tags["host"]
		w, ok := want[host]
		if !ok {
			t.Errorf("run line of unexpected host %s", seriesKey(r))
			continue
		}
		delete(want, host)

		global := filter(ps, func(p point) bool {
			return p.name == "mem" && p.tags["type"] == "host" && p.tags["host"] == host
		})
		if len(global) != 1 || !reflect.DeepEqual(r.tags, global[0].tags) {
			t.Errorf("%s run tags %v, want the global tags %v", host, r.tags, global)
		}
		mapping := filter(ps, func(p point) bool { return p.name == "gpu_vm_mapping" && p.tags["host"] == host })
		if len(mapping) == 0 {
			t.Errorf("%s has no gpu_vm_mapping rows", host)
		}
		for _, m := range mapping {
			if m.ts != r.ts {
				t.Errorf("%s run ts %d, gpu_vm_mapping ts %d", host, r.ts, m.ts)
			}
			if m.tags["uuid"] != r.tags["uuid"] || m.tags["credential_id"] != r.tags["credential_id"] {
				t.Errorf("%s run and gpu_vm_mapping differ: %s / %s", host, seriesKey(r), seriesKey(m))
			}
		}

		f := r.fields
		if f["nvidia_smi"] != (value{kind: 's', s: w.nvidia}) || f["vgpu_q"] != (value{kind: 's', s: w.vgpuQ}) ||
			f["virsh"] != (value{kind: 's', s: "ok"}) || f["gpu_count"] != (value{kind: 'i', i: w.gpus}) ||
			f["server_time"] != (value{kind: 'i', i: st}) || len(f) != 5 {
			t.Errorf("%s run fields %v, want nvidia_smi=%s vgpu_q=%s virsh=ok gpu_count=%d server_time=%d",
				host, f, w.nvidia, w.vgpuQ, w.gpus, st)
		}

		// nvidia-smi is "ok" exactly where the hypervisor reports physical GPUs through it.
		phys := filter(ps, func(p point) bool { return p.name == "dcgm" && p.tags["type"] == "host" && p.tags["host"] == host })
		if (len(phys) > 0) != (w.nvidia == "ok") {
			t.Errorf("%s: nvidia_smi=%s but %d physical dcgm rows", host, w.nvidia, len(phys))
		}
	}
	for h := range want {
		t.Errorf("no run line for %s", h)
	}
}

func TestMappingRun(t *testing.T) {
	g := NewGenerator(fixture(), Options{CredentialID: testCred, Seed: 1})
	want := func() map[string]runWant {
		return map[string]runWant{
			"hv-vgpu-a": {"ok", "ok", 2},
			"hv-mig-a":  {"ok", "ok", 1},
			"hv-pt-a":   {"na", "na", 2},
		}
	}
	checkMappingRun(t, parseAll(t, g.Collect(t0)), t0.Unix(), want())

	isRun := func(p point) bool { return p.name == "gpu_vm_mapping_run" }
	if n := len(filter(parseAll(t, g.Collect(t0.Add(10*time.Second))), isRun)); n != 0 {
		t.Errorf("%d run lines inside the 60s slot, want 0", n)
	}
	t1 := t0.Add(60 * time.Second)
	checkMappingRun(t, parseAll(t, g.Collect(t1)), t1.Unix(), want())
}

// TestMappingRunMixed judges nvidia-smi by the mode of each GPU, not the node mode: mx-pt is a
// VGPU node whose only GPU is passthrough, and mx-vp has a vGPU GPU next to passthrough GPUs.
func TestMappingRunMixed(t *testing.T) {
	ps := parseAll(t, NewGenerator(mixedTopology(t), Options{CredentialID: testCred, Seed: 3}).Collect(t0))
	checkMappingRun(t, ps, t0.Unix(), map[string]runWant{
		"mx-vp": {"ok", "ok", 3},
		"mx-mv": {"ok", "ok", 3},
		"mx-pt": {"na", "na", 1},
		"mx-bw": {"ok", "ok", 1},
	})
}
