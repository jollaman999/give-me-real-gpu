package metrics

import (
	"reflect"
	"testing"

	"github.com/jollaman999/give-me-real-gpu/internal/topology"
)

// TestVGPUCapacity uses the default topology: emu-bw-01 GPU 0 is a vGPU GPU with DC-24Q (nvidia-1180,
// up to 4) and no VM, GPU 1 has two VMs, and emu-pt-01 GPU 3 is an unassigned passthrough GPU.
func TestVGPUCapacity(t *testing.T) {
	ps := parseAll(t, NewGenerator(topology.Default(), Options{CredentialID: testCred, Seed: 1}).Collect(t0))
	m := filter(ps, func(p point) bool { return p.name == "gpu_vm_mapping" })
	row := func(host, bdf string) []point {
		return filter(m, func(p point) bool { return p.tags["host"] == host && p.tags["host_bdf"] == bdf })
	}

	un := row("emu-bw-01", "42:00.0")
	if len(un) != 1 {
		t.Fatalf("emu-bw-01 gpu 0: want one row, got %v", un)
	}
	p := un[0]
	if p.tags["status"] != "unassigned" || p.tags["gpu_type"] != "vgpu" || p.tags["driver"] != "nvidia" ||
		p.fields["mapped"].i != 0 || p.fields["vgpu_active_instances"].i != 0 ||
		p.fields["vgpu_profile"].s != "nvidia-1180" ||
		p.fields["vgpu_model_name"].s != "NVIDIA RTX Pro 6000 Blackwell DC-24Q" ||
		p.fields["vgpu_fb_mb"].i != 24576 || p.fields["vgpu_max_instances"].i != 4 ||
		p.fields["vgpu_capacity_instances"].i != 4 || p.fields["vgpu_capacity_instances"].kind != 'i' {
		t.Errorf("bad unassigned vgpu row: %s %v", seriesKey(p), p.fields)
	}

	as := row("emu-bw-01", "0001:42:00.0")
	if len(as) != 2 {
		t.Fatalf("emu-bw-01 gpu 1: want two assigned rows, got %d", len(as))
	}
	for _, p := range as {
		if p.tags["status"] != "assigned" || p.fields["vgpu_active_instances"].i != 2 ||
			p.fields["vgpu_max_instances"].i != 4 || p.fields["vgpu_capacity_instances"].i != 4 ||
			p.fields["vgpu_capacity_instances"].kind != 'i' {
			t.Errorf("bad assigned vgpu row: %s %v", seriesKey(p), p.fields)
		}
	}

	pt := row("emu-pt-01", "db:00.0")
	if len(pt) != 1 || pt[0].tags["status"] != "unassigned" || pt[0].tags["driver"] != "vfio-pci" {
		t.Fatalf("emu-pt-01 gpu 3: want one unassigned passthrough row, got %v", pt)
	}
	if got, want := keys(pt[0].fields), set("mapped", "server_time", "vgpu_active_instances"); !reflect.DeepEqual(got, want) {
		t.Errorf("unassigned passthrough fields %v, want %v", got, want)
	}

	// MIG backed vGPU rows keep their fields: the driver counts of a MIG backed type are not modelled.
	mig := filter(m, func(p point) bool { return p.tags["gpu_type"] == "mig" })
	if len(mig) == 0 {
		t.Fatal("no MIG rows")
	}
	for _, p := range mig {
		if _, has := p.fields["vgpu_capacity_instances"]; has {
			t.Errorf("MIG row has vgpu_capacity_instances: %s %v", seriesKey(p), p.fields)
		}
	}
}

func TestVGPUCapacityType(t *testing.T) {
	for _, c := range []struct {
		p      *topology.VGPUProfile
		n      int
		wantOK bool
	}{
		{nil, 0, false},
		{&topology.VGPUProfile{Type: "nvidia-1180", MaxInstances: 4}, 4, true},
		{&topology.VGPUProfile{Type: "nvidia-232", MaxInstances: 16}, 16, true},
		{&topology.VGPUProfile{Type: "unknown", MaxInstances: 4}, 0, false},
		{&topology.VGPUProfile{Type: "", MaxInstances: 4}, 0, false},
		{&topology.VGPUProfile{Type: "nvidia-", MaxInstances: 4}, 0, false},
		{&topology.VGPUProfile{Type: "nvidia-12a", MaxInstances: 4}, 0, false},
	} {
		if n, ok := vgpuCapacity(c.p); n != c.n || ok != c.wantOK {
			t.Errorf("vgpuCapacity(%+v) = %d, %v, want %d, %v", c.p, n, ok, c.n, c.wantOK)
		}
	}
}
