package metrics

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/jollaman999/give-me-real-gpu/internal/topology"
)

// TestPCIDomain has two GPUs on bus 42 of one node, in PCI domain 0000 and 0001, as on a server with
// PCI multi-segment. The second GPU sets only bus_id, so its host_bdf comes from Fill.
func TestPCIDomain(t *testing.T) {
	const raw = `{"hypervisors": [{"hostname": "seg-vg", "mode": "VGPU", "gpus": [
	  {"index": 0, "model_name": "NVIDIA A10", "bus_id": "00000000:42:00.0", "vms": [{"name": "d0", "mig_gpu_instance_id": -1}]},
	  {"index": 1, "model_name": "NVIDIA A10", "bus_id": "00000001:42:00.0", "vms": [{"name": "d1", "mig_gpu_instance_id": -1}]}
	]}]}`
	var top topology.Topology
	if err := json.Unmarshal([]byte(raw), &top); err != nil {
		t.Fatal(err)
	}
	topology.Fill(&top)
	if err := top.Validate(); err != nil {
		t.Fatalf("two GPUs on bus 42 in different domains: %v", err)
	}
	gpus := top.Hypervisors[0].GPUs
	ps := parseAll(t, NewGenerator(&top, Options{CredentialID: testCred, Seed: 3, XIDRate: 1}).Collect(t0))

	for i, want := range []struct{ hostBDF, busID, xid string }{
		{"42:00.0", "00000000:42:00.0", "0000:42:00"},
		{"0001:42:00.0", "00000001:42:00.0", "0001:42:00"},
	} {
		uuid := gpus[i].UUID
		m := filter(ps, func(p point) bool { return p.name == "gpu_vm_mapping" && p.fields["gpu_uuid"].s == uuid })
		if len(m) != 1 || m[0].tags["host_bdf"] != want.hostBDF {
			t.Errorf("gpu %d: gpu_vm_mapping rows %v, want one with host_bdf %s", i, m, want.hostBDF)
		}
		smi := filter(ps, func(p point) bool {
			return p.name == "dcgm" && p.tags["UUID"] == uuid && p.tags["index"] != "" && p.tags["err_code"] == ""
		})
		if len(smi) == 0 {
			t.Fatalf("gpu %d: no physical dcgm rows", i)
		}
		for _, p := range smi {
			if p.tags["DCGM_FI_DEV_PCI_BUSID"] != want.busID {
				t.Errorf("gpu %d: DCGM_FI_DEV_PCI_BUSID %q, want %q", i, p.tags["DCGM_FI_DEV_PCI_BUSID"], want.busID)
			}
		}
		x := filter(ps, func(p point) bool { return p.tags["err_code"] != "" && p.tags["UUID"] == uuid })
		if len(x) != 1 || x[0].tags["DCGM_FI_DEV_PCI_BUSID"] != want.xid ||
			!strings.HasPrefix(x[0].fields["err_msg"].s, "NVRM: Xid (PCI:"+want.xid+"): ") {
			t.Errorf("gpu %d: XID rows %v, want one on PCI:%s", i, x, want.xid)
		}
	}
}
