// Topology editor for the settings UI. Plain JavaScript, no build step, no libraries.
// The pure helpers at the top are also loaded by node in internal/editor/js_test.go. The DOM part only runs in a browser.
// app.js calls window.GMRG_TOPOLOGY.mount(el) the first time the Topology tab opens.
"use strict";

(function (root) {
  var MODES = ["VGPU", "MIG", "PASSTHROUGH"];
  var MODE_PREFIX = { VGPU: "emu-vgpu-", MIG: "emu-mig-", PASSTHROUGH: "emu-pt-" };
  // DEFAULT_SLICES is the MIG slice count of a model the catalog gives none for.
  var DEFAULT_SLICES = 7;

  // ---- pure helpers ----

  function arr(x) { return Array.isArray(x) ? x : []; }

  function format(template, params) {
    if (!params) return template;
    return template.replace(/\{(\w+)\}/g, function (m, k) {
      return Object.prototype.hasOwnProperty.call(params, k) ? String(params[k]) : m;
    });
  }

  function utf8(s) {
    return new TextEncoder().encode(s);
  }

  // sha1 returns the 20-byte SHA-1 of a byte array.
  function sha1(bytes) {
    var ml = bytes.length;
    var total = ((ml + 9 + 63) >> 6) << 6;
    var b = new Uint8Array(total);
    b.set(bytes);
    b[ml] = 0x80;
    var bits = ml * 8;
    var hi = Math.floor(bits / 0x100000000);
    var lo = bits >>> 0;
    for (var i = 0; i < 4; i++) {
      b[total - 8 + i] = (hi >>> (24 - 8 * i)) & 0xff;
      b[total - 4 + i] = (lo >>> (24 - 8 * i)) & 0xff;
    }
    var h0 = 0x67452301, h1 = 0xefcdab89, h2 = 0x98badcfe, h3 = 0x10325476, h4 = 0xc3d2e1f0;
    var w = new Int32Array(80);
    for (var off = 0; off < total; off += 64) {
      for (i = 0; i < 16; i++) {
        var p = off + 4 * i;
        w[i] = (b[p] << 24) | (b[p + 1] << 16) | (b[p + 2] << 8) | b[p + 3];
      }
      for (i = 16; i < 80; i++) {
        var x = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16];
        w[i] = (x << 1) | (x >>> 31);
      }
      var a = h0, bb = h1, c = h2, d = h3, e = h4;
      for (i = 0; i < 80; i++) {
        var f, k;
        if (i < 20) { f = (bb & c) | (~bb & d); k = 0x5a827999; }
        else if (i < 40) { f = bb ^ c ^ d; k = 0x6ed9eba1; }
        else if (i < 60) { f = (bb & c) | (bb & d) | (c & d); k = 0x8f1bbcdc; }
        else { f = bb ^ c ^ d; k = 0xca62c1d6; }
        var tmp = (((a << 5) | (a >>> 27)) + f + e + k + w[i]) | 0;
        e = d; d = c; c = (bb << 30) | (bb >>> 2); bb = a; a = tmp;
      }
      h0 = (h0 + a) | 0; h1 = (h1 + bb) | 0; h2 = (h2 + c) | 0; h3 = (h3 + d) | 0; h4 = (h4 + e) | 0;
    }
    var out = new Uint8Array(20);
    [h0, h1, h2, h3, h4].forEach(function (h, j) {
      out[4 * j] = (h >>> 24) & 0xff;
      out[4 * j + 1] = (h >>> 16) & 0xff;
      out[4 * j + 2] = (h >>> 8) & 0xff;
      out[4 * j + 3] = h & 0xff;
    });
    return out;
  }

  function hex(bytes) {
    var s = "";
    for (var i = 0; i < bytes.length; i++) s += (bytes[i] < 16 ? "0" : "") + bytes[i].toString(16);
    return s;
  }

  // stableUUID is topology.StableUUID: sha1 of the parts joined with NUL, version 5, variant 10.
  function stableUUID(parts) {
    var s = sha1(utf8(parts.join("\u0000"))).slice(0, 16);
    s[6] = (s[6] & 0x0f) | 0x50;
    s[8] = (s[8] & 0x3f) | 0x80;
    var h = hex(s);
    return h.slice(0, 8) + "-" + h.slice(8, 12) + "-" + h.slice(12, 16) + "-" + h.slice(16, 20) + "-" + h.slice(20);
  }

  // entityID is topology.EntityID: the override when set, otherwise a UUID derived from the name.
  function entityID(name, override) {
    return override ? override : stableUUID(["entity", name || ""]);
  }

  // gpuUnits counts the allocation units of a GPU the way the monitoring server does: a passthrough GPU is one
  // unit, a vGPU GPU has one unit per vGPU its profile allows, and a MIG GPU one per seat of each GPU instance
  // (one, or the vGPU count its MIG-backed type allows). used is the units a VM sits on.
  function gpuUnits(n, gp) {
    var vms = arr(gp && gp.vms).filter(Boolean);
    var mode = gpuMode(n, gp);
    if (mode === "VGPU") {
      return { used: vms.length, total: Math.max(gp && gp.profile ? gp.profile.max_instances || 0 : 0, vms.length) };
    }
    if (mode === "MIG") {
      var u = { used: 0, total: 0 };
      arr(gp && gp.mig_instances).forEach(function (mi) {
        if (!mi) return;
        var seats = instanceSeats(mi);
        u.total += seats;
        u.used += Math.min(seats, vms.filter(function (v) { return v.mig_gpu_instance_id === mi.gpu_instance_id; }).length);
      });
      return u;
    }
    return { used: vms.length ? 1 : 0, total: 1 };
  }

  // nodeUnits sums gpuUnits over the GPUs of a node.
  function nodeUnits(n) {
    var u = { used: 0, total: 0 };
    arr(n && n.gpus).forEach(function (g) {
      if (!g) return;
      var x = gpuUnits(n, g);
      u.used += x.used;
      u.total += x.total;
    });
    return u;
  }

  function counts(topo) {
    var n = { nodes: 0, gpus: 0, vms: 0, units_used: 0, units_total: 0, units_free: 0 };
    arr(topo && topo.hypervisors).forEach(function (h) {
      if (!h) return;
      n.nodes++;
      var u = nodeUnits(h);
      n.units_used += u.used;
      n.units_total += u.total;
      arr(h.gpus).forEach(function (g) {
        if (!g) return;
        n.gpus++;
        n.vms += arr(g.vms).filter(Boolean).length;
      });
    });
    n.units_free = n.units_total - n.units_used;
    return n;
  }

  function allVMNames(topo) {
    var names = {};
    arr(topo && topo.hypervisors).forEach(function (h) {
      arr(h && h.gpus).forEach(function (g) {
        arr(g && g.vms).forEach(function (v) { if (v && v.name) names[v.name] = true; });
      });
    });
    return names;
  }

  // nextNodeName returns emu-vgpu-NN / emu-mig-NN / emu-pt-NN with the smallest unused NN.
  function nextNodeName(topo, mode) {
    var taken = {};
    arr(topo && topo.hypervisors).forEach(function (h) { if (h) taken[h.hostname] = true; });
    for (var n = 1; ; n++) {
      var name = MODE_PREFIX[mode] + (n < 10 ? "0" : "") + n;
      if (!taken[name]) return name;
    }
  }

  // shortName is the part of a node name that VM names carry, as in the default topology: emu-vgpu-01 -> vgpu01.
  function shortName(hostname) {
    return String(hostname || "node").replace(/^emu-/, "").replace(/[^A-Za-z0-9]/g, "").toLowerCase() || "node";
  }

  // vmName returns emu-<short>-g<index>-<n> with the smallest n no VM uses yet.
  function vmName(topo, node, gpu) {
    var taken = allVMNames(topo);
    var base = "emu-" + shortName(node.hostname) + "-g" + gpu.index + "-";
    for (var n = 1; ; n++) {
      if (!taken[base + n]) return base + n;
    }
  }

  function modelOf(cat, name) {
    return arr(cat && cat.gpu_models).filter(function (m) { return m.name === name; })[0] || null;
  }

  // gpuMode is the type a GPU runs in: its own mode, or its node's default when it has none.
  function gpuMode(n, g) {
    return (g && g.mode) || (n && n.mode) || "";
  }

  // nodeModes lists the types of a node's GPUs in MODES order, then unknown ones as they come.
  // A node without GPUs shows its default type.
  function nodeModes(n) {
    var seen = [];
    arr(n && n.gpus).forEach(function (g) {
      var m = g ? gpuMode(n, g) : "";
      if (m && seen.indexOf(m) < 0) seen.push(m);
    });
    if (!seen.length) return n && n.mode ? [n.mode] : [];
    var known = MODES.filter(function (m) { return seen.indexOf(m) >= 0; });
    return known.concat(seen.filter(function (m) { return MODES.indexOf(m) < 0; }));
  }

  // maxSlices is the number of MIG compute slices a GPU of this model has.
  function maxSlices(cat, gpu) {
    var m = modelOf(cat, gpu && gpu.model_name);
    return (m && m.max_mig_slices) || (cat && cat.defaults && cat.defaults.max_mig_slices) || DEFAULT_SLICES;
  }

  function usedSlices(gpu) {
    return arr(gpu && gpu.mig_instances).reduce(function (s, mi) { return s + (mi ? mi.slices || 0 : 0); }, 0);
  }

  // freeGI is the GI ID Fill would hand out: the first id of the kind's order not used yet.
  function freeGI(profile, used) {
    var ids = arr(profile && profile.gpu_instance_ids);
    for (var i = 0; i < ids.length; i++) if (!used[ids[i]]) return ids[i];
    var id = 0;
    while (used[id]) id++;
    return id;
  }

  // kindCount is how many MIG instances of the kind named name the GPU has.
  function kindCount(gpu, name) {
    return arr(gpu && gpu.mig_instances).filter(function (mi) { return mi && mi.profile === name; }).length;
  }

  // fittingProfiles returns the MIG kinds of the GPU's model that still fit, smallest first: the ones the free
  // slices take and the GPU has fewer of than the kind's max_per_gpu (no limit when it has none).
  function fittingProfiles(cat, gpu) {
    var m = modelOf(cat, gpu.model_name);
    var left = maxSlices(cat, gpu) - usedSlices(gpu);
    return arr(m && m.mig_profiles)
      .filter(function (p) { return p.slices <= left && !(p.max_per_gpu > 0 && kindCount(gpu, p.name) >= p.max_per_gpu); })
      .sort(function (a, b) { return a.slices - b.slices; });
  }

  // vgpuShort is the last word of a vGPU type name, the part that differs between the types of one model:
  // NVIDIA RTX Pro 6000 Blackwell DC-24Q -> DC-24Q, GRID T4-4Q -> T4-4Q.
  function vgpuShort(name) {
    var parts = String(name || "").trim().split(/\s+/);
    return parts[parts.length - 1];
  }

  function profileCopy(p) {
    if (!p) return null;
    var c = { name: p.name, type: p.type, framebuffer_mb: p.framebuffer_mb, max_instances: p.max_instances };
    if (p.per_gpu_instance) c.per_gpu_instance = p.per_gpu_instance;
    return c;
  }

  // instanceSeats is how many VMs share the MIG instance: the per_gpu_instance of its vGPU type, 1 when it has none.
  function instanceSeats(mi) {
    return (mi && mi.vgpu_profile && mi.vgpu_profile.per_gpu_instance) || 1;
  }

  function instanceByGI(gpu, gi) {
    return arr(gpu && gpu.mig_instances).filter(function (x) { return x && x.gpu_instance_id === gi; })[0] || null;
  }

  // instanceVMs lists the VMs of the GPU on the MIG instance with GI ID gi, in the order of gpu.vms, leaving out skip.
  function instanceVMs(gpu, gi, skip) {
    return arr(gpu && gpu.vms).filter(function (v) { return v && v !== skip && v.mig_gpu_instance_id === gi; });
  }

  // instanceChoices lists the MIG instances of the GPU that have a seat for vm: the ones whose other VMs leave room.
  function instanceChoices(gpu, vm) {
    return arr(gpu && gpu.mig_instances).filter(function (mi) {
      return mi && instanceVMs(gpu, mi.gpu_instance_id, vm).length < instanceSeats(mi);
    });
  }

  // migVGPUs lists the vGPU types a MIG kind offers, the default first. An older catalog has only vgpu_profile.
  function migVGPUs(kind) {
    if (arr(kind && kind.vgpu_profiles).length) return kind.vgpu_profiles;
    return kind && kind.vgpu_profile ? [kind.vgpu_profile] : [];
  }

  // migKind finds the catalog MIG kind of an instance on the GPU.
  function migKind(cat, gpu, mi) {
    var m = modelOf(cat, gpu && gpu.model_name);
    return arr(m && m.mig_profiles).filter(function (p) { return p && mi && p.name === mi.profile; })[0] || null;
  }

  // setInstanceVGPU gives the MIG instance with GI ID gi the vGPU type name of its kind. The VMs keep their flavor,
  // which goes by the MIG kind. When the type seats fewer VMs than the instance has, the last ones are deleted.
  // It answers whether the instance changed (false when there is no such instance or the kind has no such type)
  // and the names of the deleted VMs.
  function setInstanceVGPU(cat, gpu, gi, name) {
    var mi = instanceByGI(gpu, gi);
    if (!mi) return { changed: false, removed: [] };
    var p = migVGPUs(migKind(cat, gpu, mi)).filter(function (x) { return x && x.name === name; })[0];
    if (!p) return { changed: false, removed: [] };
    mi.vgpu_profile = profileCopy(p);
    var over = instanceVMs(gpu, gi).slice(instanceSeats(mi));
    if (over.length) gpu.vms = arr(gpu.vms).filter(function (v) { return over.indexOf(v) < 0; });
    return { changed: true, removed: over.map(function (vm) { return vm.name || "?"; }) };
  }

  // newInstance builds a MIG instance of the kind with the next GI ID on the GPU.
  function newInstance(gpu, profile) {
    var used = {};
    arr(gpu.mig_instances).forEach(function (mi) { if (mi) used[mi.gpu_instance_id] = true; });
    return {
      gpu_instance_id: freeGI(profile, used),
      profile: profile.name,
      slices: profile.slices,
      memory_mib: profile.memory_mib,
      vgpu_profile: profileCopy(profile.vgpu_profile || migVGPUs(profile)[0])
    };
  }

  function vmAt(topo, h, g, v) {
    var node = arr(topo.hypervisors)[h];
    var gpu = node && arr(node.gpus)[g];
    return gpu ? arr(gpu.vms)[v] || null : null;
  }

  // newGPUMode is the type a new GPU of model m gets on node n: the node's default when the model supports it,
  // otherwise the model's first type.
  function newGPUMode(n, m) {
    var modes = arr(m && m.modes);
    return modes.indexOf(n && n.mode) >= 0 ? n.mode : modes[0] || "";
  }

  // gpuChoices lists what the Add GPU menu of node h offers: every catalog model with all the types it runs in and
  // the type a plain click gives it.
  function gpuChoices(topo, cat, h) {
    var n = arr(topo && topo.hypervisors)[h];
    return arr(cat && cat.gpu_models).map(function (m) {
      return { model: m.name, modes: arr(m.modes).slice(), def: newGPUMode(n, m) };
    });
  }

  // acceptGPU tells whether a GPU of this model may go on node h. The answer carries the type it would get.
  function acceptGPU(topo, cat, h, model) {
    var node = arr(topo.hypervisors)[h];
    var m = modelOf(cat, model);
    if (!node || !m) return { ok: false, reason: "unknown" };
    var mode = newGPUMode(node, m);
    if (!mode) return { ok: false, reason: "mode_model", params: { model: m.name } };
    return { ok: true, mode: mode };
  }

  // newGPU builds a GPU of the model for node h with the next free index. It always carries its mode: want when the
  // model runs in it, otherwise the type newGPUMode picks.
  function newGPU(topo, cat, h, modelName, want) {
    var n = arr(topo.hypervisors)[h];
    var m = modelOf(cat, modelName);
    var index = 0;
    arr(n && n.gpus).forEach(function (g) { if (g && g.index >= index) index = g.index + 1; });
    var mode = (want && arr(m && m.modes).indexOf(want) >= 0 ? want : newGPUMode(n, m)) || (n && n.mode) || "";
    var g = { index: index, model_name: modelName, mode: mode, vms: [] };
    if (mode === "VGPU") g.profile = profileCopy(arr(m && m.vgpu_profiles)[0]);
    if (mode === "MIG") g.mig_instances = [];
    return g;
  }

  // acceptVM tells whether a VM may go on GPU (t.h, t.g). t.slot is the GI ID of a MIG instance the VM is dropped on,
  // t.free means the free part of a MIG bar. p is {kind:"new-vm"} or {kind:"vm", h, g, v}.
  // The answer carries gi (attach to that instance) or create (the MIG kind of a new instance to make).
  function acceptVM(topo, cat, t, p) {
    var node = arr(topo.hypervisors)[t.h];
    var gpu = node && arr(node.gpus)[t.g];
    if (!gpu) return { ok: false, reason: "unknown" };
    var moving = p.kind === "vm" ? vmAt(topo, p.h, p.g, p.v) : null;
    var same = !!moving && p.h === t.h && p.g === t.g;
    var others = arr(gpu.vms).filter(function (v) { return v && v !== moving; });
    switch (gpuMode(node, gpu)) {
      case "PASSTHROUGH":
        if (same) return { ok: false, reason: "same" };
        if (others.length >= 1) return { ok: false, reason: "full_pt" };
        return { ok: true };
      case "VGPU":
        if (same) return { ok: false, reason: "same" };
        if (!gpu.profile) return { ok: false, reason: "no_profile" };
        if (others.length >= gpu.profile.max_instances) {
          return { ok: false, reason: "full_vgpu", params: { max: gpu.profile.max_instances } };
        }
        return { ok: true };
      case "MIG":
        var on = function (gi) { return instanceVMs(gpu, gi, moving); };
        if (t.slot !== undefined) {
          if (same && moving.mig_gpu_instance_id === t.slot) return { ok: false, reason: "same" };
          var seats = instanceSeats(instanceByGI(gpu, t.slot)), users = on(t.slot);
          if (users.length >= seats) {
            if (seats > 1) return { ok: false, reason: "gi_full", params: { max: seats } };
            return { ok: false, reason: "slot_used", params: { vm: users[0].name } };
          }
          return { ok: true, gi: t.slot };
        }
        if (!t.free) {
          if (same) return { ok: false, reason: "same" };
          // An empty instance first, then one shared by fewer VMs than it seats.
          var insts = arr(gpu.mig_instances).filter(Boolean);
          var empty = insts.filter(function (mi) { return !on(mi.gpu_instance_id).length; })[0];
          if (empty) return { ok: true, gi: empty.gpu_instance_id };
          var room = insts.filter(function (mi) { return on(mi.gpu_instance_id).length < instanceSeats(mi); })[0];
          if (room) return { ok: true, gi: room.gpu_instance_id };
        }
        var fit = fittingProfiles(cat, gpu);
        if (!fit.length) {
          var kinds = arr((modelOf(cat, gpu.model_name) || {}).mig_profiles);
          if (!kinds.length) return { ok: false, reason: "no_mig_profile" };
          var sl = { used: usedSlices(gpu), max: maxSlices(cat, gpu) };
          var limited = kinds.some(function (k) { return k && k.slices <= sl.max - sl.used; });
          return { ok: false, reason: limited ? "no_kind" : "no_slices", params: sl };
        }
        return { ok: true, create: fit[0] };
    }
    return { ok: false, reason: "unknown" };
  }

  function flavorOf(topo, id) {
    return arr(topo && topo.flavors).filter(function (f) { return f && f.id === id; })[0] || null;
  }

  // resetFlavor drops the flavor so Fill picks the one that matches the new GPU. Sizes that came from the old
  // flavor go with it; sizes the user changed stay.
  function resetFlavor(topo, vm) {
    var f = flavorOf(topo, vm.flavor_id);
    if (f && vm.vcpus === f.vcpus && vm.memory_mb === f.ram_mb && vm.disk_gb === f.disk_gb) {
      vm.vcpus = 0;
      vm.memory_mb = 0;
      vm.disk_gb = 0;
    }
    vm.flavor_id = "";
  }

  // convertGPU changes the type of GPU (h, g) and keeps its VMs, fitted to the new type: a passthrough GPU keeps the
  // first VM, a vGPU GPU as many as its profile takes, a MIG GPU one per instance made from the smallest kind that
  // still fits. It answers the names of the VMs that did not fit and were deleted.
  function convertGPU(topo, cat, h, g, mode) {
    var n = arr(topo && topo.hypervisors)[h];
    var gp = n ? arr(n.gpus)[g] : null;
    if (!gp) return { changed: false, removed: [] };
    var old = gpuMode(n, gp);
    if (old === mode) return { changed: false, removed: [] };
    return { changed: true, removed: refitGPU(topo, cat, gp, old, mode) };
  }

  // changeGPUModel puts a GPU of model in place of GPU (h, g). Its index, uuid and bus address stay. What came from
  // the old model is emptied so Fill takes the new model's: device id, memory, vbios, arch, the vGPU profile and the
  // MIG instances. The type is want when the model runs in it, else the GPU's type when the model runs in that, else
  // the type a new GPU of the model gets on the node. The VMs stay and are fitted to the new model as convertGPU fits
  // them to a type. It answers changed, the type and the names of the VMs that did not fit and were deleted.
  function changeGPUModel(topo, cat, h, g, model, want) {
    var n = arr(topo && topo.hypervisors)[h];
    var gp = n ? arr(n.gpus)[g] : null;
    var m = modelOf(cat, model);
    if (!gp || !m || gp.model_name === m.name) return { changed: false, removed: [] };
    var old = gpuMode(n, gp);
    var modes = arr(m.modes);
    var mode = modes.indexOf(want) >= 0 ? want : modes.indexOf(old) >= 0 ? old : newGPUMode(n, m);
    if (!mode) return { changed: false, removed: [] };
    gp.model_name = m.name;
    ["device_id", "memory_mib", "vbios", "arch", "profile", "mig_instances"].forEach(function (k) { delete gp[k]; });
    return { changed: true, mode: mode, removed: refitGPU(topo, cat, gp, old, mode) };
  }

  // convertNodeGPUs puts every GPU of node h whose model runs in mode in that type, fitting the VMs as convertGPU
  // does, and makes mode the type new GPUs of the node get. A GPU whose model does not run in mode keeps its type:
  // each GPU gets its type written on it, so none follows the node's new default unseen. It answers changed, the
  // indexes of the GPUs it changed and of those that kept their type, and the names of the deleted VMs.
  function convertNodeGPUs(topo, cat, h, mode) {
    var n = arr(topo && topo.hypervisors)[h];
    if (!n || MODES.indexOf(mode) < 0) return { changed: false, converted: [], kept: [], removed: [] };
    var changed = n.mode !== mode, converted = [], removed = [], kept = [];
    arr(n.gpus).forEach(function (gp, g) {
      if (!gp) return;
      var cur = gpuMode(n, gp);
      if (cur !== mode && arr((modelOf(cat, gp.model_name) || {}).modes).indexOf(mode) < 0) {
        kept.push(gp.index);
        return;
      }
      var r = convertGPU(topo, cat, h, g, mode);
      if (r.changed) {
        changed = true;
        converted.push(gp.index);
      }
      removed = removed.concat(r.removed);
    });
    arr(n.gpus).forEach(function (gp) { if (gp && !gp.mode) gp.mode = gpuMode(n, gp); });
    n.mode = mode;
    return { changed: changed, converted: converted, kept: kept, removed: removed };
  }

  // refitGPU puts GPU gp, of type old until now, in type mode and fits its VMs to it as convertGPU says. A vGPU
  // profile it already has stays. It answers the names of the VMs that did not fit and were deleted.
  function refitGPU(topo, cat, gp, old, mode) {
    var m = modelOf(cat, gp.model_name);
    var crossPT = (old === "PASSTHROUGH") !== (mode === "PASSTHROUGH");
    var vms = arr(gp.vms).filter(Boolean);
    vms.forEach(function (vm) {
      vm.mode = mode;
      vm.mig_gpu_instance_id = -1;
      resetFlavor(topo, vm);
      if (crossPT) {
        vm.guest_driver_version = "";
        vm.vgpu_uuid = "";
      }
    });
    gp.mode = mode;
    var keep = [], removed = [];
    if (mode === "PASSTHROUGH") {
      delete gp.profile;
      delete gp.mig_instances;
      keep = vms.slice(0, 1);
      removed = vms.slice(1);
    } else if (mode === "VGPU") {
      delete gp.mig_instances;
      if (!gp.profile) gp.profile = profileCopy(arr(m && m.vgpu_profiles)[0]);
      var max = gp.profile ? gp.profile.max_instances || 0 : 0;
      keep = vms.slice(0, max);
      removed = vms.slice(max);
    } else if (mode === "MIG") {
      delete gp.profile;
      gp.mig_instances = [];
      vms.forEach(function (vm) {
        var fit = fittingProfiles(cat, gp);
        if (!fit.length) {
          removed.push(vm);
          return;
        }
        var mi = newInstance(gp, fit[0]);
        gp.mig_instances.push(mi);
        vm.mig_gpu_instance_id = mi.gpu_instance_id;
        keep.push(vm);
      });
    } else {
      keep = vms;
    }
    gp.vms = keep;
    return removed.map(function (vm) { return vm.name || "?"; });
  }

  // mapProblems sorts Validate lines by what they are about, so each card can show its own.
  // Keys: nodes[h], gpus["h/g"], vms["h/g/v"]. Lines it cannot place go to global.
  function mapProblems(topo, problems) {
    var out = { global: [], nodes: {}, gpus: {}, vms: {} };
    var hosts = {}, vms = {};
    arr(topo && topo.hypervisors).forEach(function (h, hi) {
      if (!h) return;
      (hosts[h.hostname] = hosts[h.hostname] || []).push(hi);
      arr(h.gpus).forEach(function (g, gi) {
        arr(g && g.vms).forEach(function (v, vi) {
          if (v) (vms[v.name] = vms[v.name] || []).push([hi, gi, vi]);
        });
      });
    });
    function add(map, key, msg) { (map[key] = map[key] || []).push(msg); }
    // placeDuplicate puts a "duplicate <kind>: <value>" line on every node, GPU or VM that has the value.
    function placeDuplicate(kind, value, msg) {
      var nodeKey = { "hypervisor hostname": "hostname", "hypervisor id": "id", "hypervisor uuid": "uuid" }[kind];
      var vmKey = { "vm name": "name", "vm id": "id", "vm instance_name": "instance_name", "vm vgpu_uuid": "vgpu_uuid" }[kind];
      var found = false;
      arr(topo.hypervisors).forEach(function (h, hi) {
        if (!h) return;
        if (nodeKey && String(h[nodeKey]) === value) {
          add(out.nodes, hi, msg);
          found = true;
        }
        arr(h.gpus).forEach(function (g, gi) {
          if (!g) return;
          var gpuHit = (kind === "gpu uuid" && g.uuid === value) ||
            (kind === "gpu bus_id" && h.hostname + "/" + g.bus_id === value) ||
            (kind === "gpu host_bdf" && h.hostname + "/" + g.host_bdf === value);
          if (gpuHit) {
            add(out.nodes, hi, msg);
            add(out.gpus, hi + "/" + gi, msg);
            found = true;
          }
          arr(g.vms).forEach(function (v, vi) {
            if (v && vmKey && v[vmKey] === value) {
              add(out.nodes, hi, msg);
              add(out.vms, hi + "/" + gi + "/" + vi, msg);
              found = true;
            }
          });
        });
      });
      return found;
    }
    function gpuPos(hi, index) {
      var gs = arr(topo.hypervisors[hi].gpus);
      for (var i = 0; i < gs.length; i++) if (gs[i] && gs[i].index === index) return i;
      return -1;
    }
    arr(problems).forEach(function (msg) {
      var m, placed = false;
      if ((m = /^hypervisors\[(\d+)\]/.exec(msg))) {
        add(out.nodes, +m[1], msg);
        placed = true;
      } else if ((m = /^hypervisor (.+?) gpu (-?\d+): /.exec(msg)) && hosts[m[1]]) {
        hosts[m[1]].forEach(function (hi) {
          add(out.nodes, hi, msg);
          var gi = gpuPos(hi, +m[2]);
          if (gi >= 0) add(out.gpus, hi + "/" + gi, msg);
        });
        placed = true;
      } else if ((m = /^hypervisor (.+?): /.exec(msg)) && hosts[m[1]]) {
        hosts[m[1]].forEach(function (hi) { add(out.nodes, hi, msg); });
        placed = true;
      } else if ((m = /^vm (.+?): /.exec(msg)) && vms[m[1]]) {
        vms[m[1]].forEach(function (p) {
          add(out.nodes, p[0], msg);
          add(out.vms, p.join("/"), msg);
        });
        placed = true;
      } else if ((m = /^duplicate (.+?): "(.*)"$/.exec(msg))) {
        placed = placeDuplicate(m[1], unquote(m[2]), msg);
      }
      if (!placed) out.global.push(msg);
    });
    return out;
  }

  // unquote reads a Go %q string body. Plain text, which every generated value is, comes back as it is.
  function unquote(s) {
    try { return JSON.parse('"' + s + '"'); } catch (e) { return s; }
  }

  // ---- which objects came from the server ----
  // Ids derived from a name follow the name only for nodes and VMs made in the editor; a saved one keeps its id on
  // rename, as nova does. Whether an object was loaded from the server is kept in a WeakSet, never as a JSON field.

  function eachObject(topo, fn) {
    arr(topo && topo.hypervisors).forEach(function (h, hi) {
      if (!h) return;
      fn(h, [hi]);
      arr(h.gpus).forEach(function (g, gi) {
        if (!g) return;
        fn(g, [hi, gi]);
        arr(g.vms).forEach(function (v, vi) { if (v) fn(v, [hi, gi, vi]); });
      });
    });
  }

  // markTree adds every node, GPU and VM of topo to set.
  function markTree(topo, set) {
    eachObject(topo, function (o) { set.add(o); });
  }

  // carryMarks marks the objects of to that sit where a marked object of from sits.
  // The fill endpoint answers with new objects in the same order it was sent, so position is identity there.
  function carryMarks(from, to, set) {
    eachObject(to, function (o, pos) {
      var h = arr(from && from.hypervisors)[pos[0]];
      var x = h;
      if (pos.length > 1) x = x ? arr(x.gpus)[pos[1]] : null;
      if (pos.length > 2) x = x ? arr(x.vms)[pos[2]] : null;
      if (x && set.has(x)) set.add(o);
    });
  }

  // markByIDs marks nodes and VMs whose uuid or id is in the saved topology and appears once in topo.
  // It is for JSON typed by hand, where positions mean nothing.
  function markByIDs(topo, saved, set) {
    var savedIDs = {}, seen = {};
    eachObject(saved, function (o, pos) {
      if (pos.length === 1 && o.uuid) savedIDs["h:" + o.uuid] = true;
      if (pos.length === 3 && o.id) savedIDs["v:" + o.id] = true;
    });
    var key = function (o, pos) {
      if (pos.length === 1 && o.uuid) return "h:" + o.uuid;
      if (pos.length === 3 && o.id) return "v:" + o.id;
      return "";
    };
    eachObject(topo, function (o, pos) { var k = key(o, pos); if (k) seen[k] = (seen[k] || 0) + 1; });
    eachObject(topo, function (o, pos) {
      var k = key(o, pos);
      if (k && savedIDs[k] && seen[k] === 1) set.add(o);
    });
  }

  // renameNode renames a node and the hypervisor field of its VMs. A node that did not come from the server
  // drops its uuid and GPU uuids so Fill derives them from the new name.
  function renameNode(n, name, fromServer) {
    n.hostname = name;
    arr(n.gpus).forEach(function (g) {
      arr(g && g.vms).forEach(function (v) { if (v) v.hypervisor = name; });
    });
    if (!fromServer) {
      n.uuid = "";
      arr(n.gpus).forEach(function (g) { if (g) g.uuid = ""; });
    }
  }

  // renameVM renames a VM. A VM that did not come from the server drops the ids Fill derives from the name.
  function renameVM(vm, name, fromServer) {
    vm.name = name;
    if (!fromServer) {
      vm.id = "";
      if (vm.mode !== "PASSTHROUGH") vm.vgpu_uuid = "";
    }
  }

  var helpers = {
    format: format,
    sha1Hex: function (s) { return hex(sha1(utf8(s))); },
    stableUUID: stableUUID,
    entityID: entityID,
    counts: counts,
    gpuUnits: gpuUnits,
    nodeUnits: nodeUnits,
    nextNodeName: nextNodeName,
    vmName: vmName,
    freeGI: freeGI,
    usedSlices: usedSlices,
    maxSlices: maxSlices,
    fittingProfiles: fittingProfiles,
    kindCount: kindCount,
    vgpuShort: vgpuShort,
    gpuChoices: gpuChoices,
    gpuMode: gpuMode,
    nodeModes: nodeModes,
    newInstance: newInstance,
    migVGPUs: migVGPUs,
    instanceSeats: instanceSeats,
    instanceChoices: instanceChoices,
    setInstanceVGPU: setInstanceVGPU,
    acceptGPU: acceptGPU,
    newGPU: newGPU,
    convertGPU: convertGPU,
    changeGPUModel: changeGPUModel,
    convertNodeGPUs: convertNodeGPUs,
    acceptVM: acceptVM,
    mapProblems: mapProblems,
    markTree: markTree,
    carryMarks: carryMarks,
    markByIDs: markByIDs,
    renameNode: renameNode,
    renameVM: renameVM
  };
  if (typeof module !== "undefined" && module.exports) module.exports = helpers;
  if (typeof document === "undefined") return;

  // ---- browser part ----

  var CATALOG = "/api/v1/topology/catalog";
  var FILL = "/api/v1/topology/fill";
  var TOPOLOGY = "/api/v1/topology";
  var RESET = "/api/v1/topology/reset";
  var FILL_DELAY_MS = 400;

  var DICT = {
    en: {
      save: "Save",
      revert: "Revert",
      reset: "Reset to default",
      view_canvas: "Editor",
      view_json: "JSON",
      view_entities: "Entity IDs",
      palette: "Palette",
      properties: "Properties",
      summary: "{nodes} nodes, {gpus} GPUs, {vms} VMs, allocation units {units_used}/{units_total} ({units_free} free)",
      units: "units {used}/{total}",
      st_loading: "Loading...",
      st_checking: "Checking...",
      st_saving: "Saving...",
      st_ok: "No problems",
      st_problems: "Problems: {n}",
      st_dirty: "Unsaved changes",
      st_saved: "Saved",
      load_failed: "Could not load the topology: {error}",
      retry: "Retry",
      conn_error: "Cannot reach the server.",
      pal_nodes: "Nodes",
      pal_gpus: "GPU models",
      pal_vm: "VM",
      pal_hint: "Drag a node onto the canvas, a GPU model onto a node and a VM onto a GPU. Right-click a node, GPU or VM for more, and press Delete to remove the selected one.",
      node_VGPU: "vGPU node",
      node_MIG: "MIG node",
      node_PASSTHROUGH: "Passthrough node",
      node_title: "New GPUs on this node default to {mode}. Each GPU's type can be changed in its properties.",
      mode_VGPU: "vGPU",
      mode_MIG: "MIG",
      mode_PASSTHROUGH: "Passthrough",
      vm_item: "VM",
      trash: "Drop here to delete",
      canvas_empty: "Drag a node here from the palette.",
      node_empty: "Drag a GPU model here or use + Add GPU below.",
      seat_empty: "free",
      mig_free: "{n} free",
      mig_none: "No MIG instances. Drop a VM here or add instances in Properties.",
      problems_global: "Problems",
      r_same: "Already here",
      r_full_pt: "A passthrough GPU takes one VM",
      r_full_vgpu: "All {max} vGPU slots are used",
      r_no_profile: "Pick a vGPU profile first",
      r_slot_used: "This GPU instance is used by {vm}",
      r_gi_full: "All {max} vGPU seats of this GPU instance are taken",
      r_no_slices: "No MIG slices left ({used}/{max})",
      r_no_kind: "The MIG kinds that fit the free slices are at their limit per GPU ({used}/{max} slices)",
      r_no_mig_profile: "No MIG profiles for this GPU model",
      r_mode_model: "{model} has no GPU type to run in",
      r_unknown: "Cannot drop here",
      p_none: "Select a node, GPU or VM on the canvas.",
      p_project: "Project",
      p_node: "Node",
      p_gpu: "GPU",
      p_vm: "VM",
      f_region: "Region",
      f_domain_id: "Domain ID",
      f_project_name: "Project name",
      f_user_name: "User name",
      f_hostname: "Host name",
      f_mode: "Default type for new GPUs",
      f_mode_hint: "The type a GPU added to this node gets. Change all GPUs of the node at once from its right-click menu, which changes this too.",
      f_gpu_mode: "Type",
      f_gpu_mode_hint: "Changing it keeps the VMs and fits them to the new type. VMs that do not fit are deleted.",
      f_model_hint: "Changing it keeps the VMs and fits them to the new model, in the same type when the model has it. VMs that do not fit are deleted.",
      mode_removed: "Changed GPU {gpu} to {mode} and deleted {n} VM(s): {names}",
      node_mode_done: "Changed {n} GPU(s) of {node} to {mode}.",
      node_mode_default: "New GPUs on {node} now get {mode}.",
      node_mode_kept: "GPU {gpus} kept their type: the model does not run in {mode}.",
      node_mode_removed: "Deleted {n} VM(s): {names}",
      node_mode_all: "Change type of all GPUs",
      node_mode_note: "{n} GPU(s) stay",
      vgpu_removed: "Changed GPU instance {gi} to {vgpu} and deleted {n} VM(s): {names}",
      vgpu_option: "{name} · {gb} GB · {n} VMs",
      vgpu_option_one: "{name} · {gb} GB · 1 VM",
      f_id: "ID",
      f_uuid: "UUID",
      f_host_ip: "Host IP",
      f_vcpus: "vCPUs",
      f_memory_mb: "Memory (MB)",
      f_local_gb: "Local disk (GB)",
      f_disk_gb: "Disk (GB)",
      f_entity_id: "OTel entity_id",
      f_entity_hint: "Empty means the default derived from the name: {id}",
      f_index: "Index",
      f_model: "Model",
      f_bus_id: "Bus ID",
      f_memory_mib: "Memory (MiB)",
      f_vgpu_profile: "vGPU profile",
      f_max_instances: "Max VMs",
      f_mig_instances: "MIG instances ({used}/{max} slices)",
      f_name: "Name",
      f_instance_name: "Instance name",
      f_ip: "IP",
      f_flavor: "Flavor",
      f_mig_instance: "MIG instance",
      auto: "filled automatically",
      custom_profile: "{name} (custom)",
      col_gi: "GI",
      col_profile: "Profile",
      col_vgpu: "vGPU",
      col_vm: "VM",
      add_gpu: "Add GPU",
      add_gpu_btn: "+ Add GPU",
      change_gpu: "Change GPU",
      current_model: "current",
      gpu_change_tip: "{model}: changes to it as {mode}",
      gpu_change_as: "Change to {model} as {mode}",
      model_removed: "Changed GPU {gpu} to {model} ({mode}) and deleted {n} VM(s): {names}",
      gpu_add_tip: "{model}: adds as {mode}",
      gpu_add_as: "Add {model} as {mode}",
      add_vm: "Add VM",
      add_instance: "Add instance",
      remove: "Remove",
      delete_node: "Delete node",
      delete_gpu: "Delete GPU",
      delete_vm: "Delete VM",
      instance_used: "Used by a VM. Move or delete the VM first.",
      json_help: "Edit the topology as JSON. Empty ids, addresses and flavors are filled in when you apply.",
      json_apply: "Apply",
      json_invalid: "Invalid JSON: {error}",
      json_applied: "Applied. Not saved yet.",
      ent_help: "entity_id each node sends with OpenTelemetry metrics. Edit it in Properties.",
      ent_kind: "Kind",
      ent_name: "Name",
      ent_id: "entity_id",
      ent_source: "Source",
      ent_default: "default",
      ent_custom: "custom",
      ent_node: "node",
      ent_vm: "VM",
      ent_copy: "Copy all",
      copied: "Copied",
      saved: "Topology saved",
      not_saved_problems: "Not saved. Fix the problems first ({n}).",
      save_failed: "Save failed: {error}",
      revert_confirm: "Discard unsaved changes and reload the saved topology?",
      reverted: "Reloaded the saved topology",
      reset_confirm: "Replace the saved topology with the seven-node default? This saves immediately.",
      reset_done: "Topology reset to the default",
      leave_confirm: "The topology has unsaved changes."
    },
    ko: {
      save: "저장",
      revert: "되돌리기",
      reset: "기본값으로",
      view_canvas: "편집기",
      view_json: "JSON",
      view_entities: "Entity ID",
      palette: "팔레트",
      properties: "속성",
      summary: "노드 {nodes}개, GPU {gpus}개, VM {vms}개, 할당 단위 {units_used}/{units_total} (빈 {units_free})",
      units: "할당 {used}/{total}",
      st_loading: "불러오는 중...",
      st_checking: "검사 중...",
      st_saving: "저장 중...",
      st_ok: "문제 없음",
      st_problems: "문제 {n}개",
      st_dirty: "저장 안 한 변경 있음",
      st_saved: "저장됨",
      load_failed: "토폴로지를 불러오지 못했습니다: {error}",
      retry: "다시 시도",
      conn_error: "서버에 연결할 수 없습니다.",
      pal_nodes: "노드",
      pal_gpus: "GPU 모델",
      pal_vm: "VM",
      pal_hint: "노드는 캔버스에, GPU 모델은 노드에, VM 은 GPU 에 끌어다 놓습니다. 노드, GPU, VM 을 우클릭하면 메뉴가 열리고, 선택한 것은 Delete 키로 지웁니다.",
      node_VGPU: "vGPU 노드",
      node_MIG: "MIG 노드",
      node_PASSTHROUGH: "Passthrough 노드",
      node_title: "이 노드에 새로 넣는 GPU 는 기본으로 {mode} 유형이 됩니다. GPU 마다 속성에서 유형을 바꿀 수 있습니다.",
      mode_VGPU: "vGPU",
      mode_MIG: "MIG",
      mode_PASSTHROUGH: "Passthrough",
      vm_item: "VM",
      trash: "여기에 놓으면 삭제",
      canvas_empty: "팔레트에서 노드를 끌어다 놓으세요.",
      node_empty: "GPU 모델을 끌어다 놓거나 아래 + GPU 추가를 누르세요.",
      seat_empty: "빈 자리",
      mig_free: "{n} 남음",
      mig_none: "MIG 인스턴스가 없습니다. VM 을 놓거나 속성에서 인스턴스를 추가하세요.",
      problems_global: "문제",
      r_same: "이미 여기에 있습니다",
      r_full_pt: "Passthrough GPU 에는 VM 하나만 붙습니다",
      r_full_vgpu: "vGPU 자리 {max}개가 다 찼습니다",
      r_no_profile: "vGPU 프로필을 먼저 고르세요",
      r_slot_used: "이 GPU 인스턴스는 {vm} 이(가) 쓰고 있습니다",
      r_gi_full: "이 GPU 인스턴스의 vGPU 자리 {max}개가 다 찼습니다",
      r_no_slices: "남은 MIG slice 가 없습니다 ({used}/{max})",
      r_no_kind: "남은 slice 에 들어가는 MIG 종류는 GPU 하나에 만들 수 있는 수가 다 찼습니다 ({used}/{max} slice)",
      r_no_mig_profile: "이 GPU 모델의 MIG 프로필이 없습니다",
      r_mode_model: "{model} 은(는) 쓸 수 있는 GPU 유형이 없습니다",
      r_unknown: "여기에는 놓을 수 없습니다",
      p_none: "캔버스에서 노드, GPU, VM 을 고르세요.",
      p_project: "프로젝트",
      p_node: "노드",
      p_gpu: "GPU",
      p_vm: "VM",
      f_region: "리전",
      f_domain_id: "도메인 ID",
      f_project_name: "프로젝트 이름",
      f_user_name: "사용자 이름",
      f_hostname: "호스트 이름",
      f_mode: "새 GPU 기본 유형",
      f_mode_hint: "이 노드에 넣는 GPU 가 받는 유형. 노드 우클릭 메뉴의 GPU 유형 일괄 변경으로 GPU 를 한 번에 바꾸면 이 값도 같이 바뀝니다.",
      f_gpu_mode: "유형",
      f_gpu_mode_hint: "바꾸면 VM 은 남기고 새 유형에 맞게 고칩니다. 자리가 모자라면 넘치는 VM 은 지웁니다.",
      f_model_hint: "바꾸면 VM 은 남기고 새 모델에 맞게 고칩니다. 새 모델이 지금 유형을 쓰면 유형도 그대로입니다. 자리가 모자라면 넘치는 VM 은 지웁니다.",
      mode_removed: "GPU {gpu} 유형을 {mode}(으)로 바꾸면서 VM {n}개를 지웠습니다: {names}",
      node_mode_done: "{node} 의 GPU {n}개를 {mode}(으)로 바꿨습니다.",
      node_mode_default: "{node} 에 새로 넣는 GPU 는 이제 {mode} 를 받습니다.",
      node_mode_kept: "GPU {gpus} 은(는) 모델이 {mode} 를 쓰지 못해 그대로 둡니다.",
      node_mode_removed: "VM {n}개를 지웠습니다: {names}",
      node_mode_all: "GPU 유형 일괄 변경",
      node_mode_note: "GPU {n}개는 그대로",
      vgpu_removed: "GPU 인스턴스 {gi} 의 vGPU 를 {vgpu}(으)로 바꾸면서 VM {n}개를 지웠습니다: {names}",
      vgpu_option: "{name} · {gb}GB · VM {n}대",
      vgpu_option_one: "{name} · {gb}GB · VM 1대",
      f_id: "ID",
      f_uuid: "UUID",
      f_host_ip: "호스트 IP",
      f_vcpus: "vCPU",
      f_memory_mb: "메모리 (MB)",
      f_local_gb: "로컬 디스크 (GB)",
      f_disk_gb: "디스크 (GB)",
      f_entity_id: "OTel entity_id",
      f_entity_hint: "비우면 이름에서 만든 기본값을 씁니다: {id}",
      f_index: "인덱스",
      f_model: "모델",
      f_bus_id: "Bus ID",
      f_memory_mib: "메모리 (MiB)",
      f_vgpu_profile: "vGPU 프로필",
      f_max_instances: "최대 VM 수",
      f_mig_instances: "MIG 인스턴스 ({used}/{max} slice)",
      f_name: "이름",
      f_instance_name: "인스턴스 이름",
      f_ip: "IP",
      f_flavor: "Flavor",
      f_mig_instance: "MIG 인스턴스",
      auto: "자동으로 채움",
      custom_profile: "{name} (직접 지정)",
      col_gi: "GI",
      col_profile: "프로필",
      col_vgpu: "vGPU",
      col_vm: "VM",
      add_gpu: "GPU 추가",
      add_gpu_btn: "+ GPU 추가",
      change_gpu: "GPU 변경",
      current_model: "지금 모델",
      gpu_change_tip: "{model}: {mode}(으)로 바꿈",
      gpu_change_as: "{model} {mode}(으)로 바꾸기",
      model_removed: "GPU {gpu} 을(를) {model} {mode}(으)로 바꾸면서 VM {n}개를 지웠습니다: {names}",
      gpu_add_tip: "{model}: {mode}(으)로 추가",
      gpu_add_as: "{model} 을(를) {mode}(으)로 추가",
      add_vm: "VM 추가",
      add_instance: "인스턴스 추가",
      remove: "제거",
      delete_node: "노드 삭제",
      delete_gpu: "GPU 삭제",
      delete_vm: "VM 삭제",
      instance_used: "VM 이 쓰고 있습니다. VM 을 먼저 옮기거나 지우세요.",
      json_help: "토폴로지를 JSON 으로 고칩니다. 적용하면 비어 있는 id, 주소, flavor 를 채웁니다.",
      json_apply: "적용",
      json_invalid: "JSON 이 잘못됐습니다: {error}",
      json_applied: "적용했습니다. 아직 저장하지 않았습니다.",
      ent_help: "노드마다 OpenTelemetry 지표에 붙는 entity_id 입니다. 속성 칸에서 바꿉니다.",
      ent_kind: "종류",
      ent_name: "이름",
      ent_id: "entity_id",
      ent_source: "출처",
      ent_default: "기본값",
      ent_custom: "직접 지정",
      ent_node: "노드",
      ent_vm: "VM",
      ent_copy: "모두 복사",
      copied: "복사했습니다",
      saved: "토폴로지를 저장했습니다",
      not_saved_problems: "저장하지 않았습니다: 문제 {n}개를 먼저 고치세요",
      save_failed: "저장 실패: {error}",
      revert_confirm: "저장 안 한 변경을 버리고 저장된 토폴로지를 다시 불러올까요?",
      reverted: "저장된 토폴로지를 다시 불러왔습니다",
      reset_confirm: "저장된 토폴로지를 7노드 기본값으로 바꿀까요? 바로 저장됩니다.",
      reset_done: "토폴로지를 기본값으로 되돌렸습니다",
      leave_confirm: "토폴로지에 저장 안 한 변경이 있습니다."
    }
  };

  // Which payloads each kind of drop target takes.
  var HANDLES = {
    canvas: ["new-node"],
    node: ["new-gpu"],
    gpu: ["new-vm", "vm"],
    slot: ["new-vm", "vm"],
    free: ["new-vm", "vm"],
    trash: ["vm", "gpu", "node"]
  };

  // VIEWS are the views of the editor. VIEW_KEY keeps the last one in the browser.
  var VIEWS = ["canvas", "json", "entities"];
  var VIEW_KEY = "gmrg.topology.view";

  function savedView() {
    var v = null;
    try { v = localStorage.getItem(VIEW_KEY); } catch (e) { /* storage may be blocked */ }
    return VIEWS.indexOf(v) >= 0 ? v : "canvas";
  }

  var S = {
    root: null,
    els: {},
    catalog: null,
    topo: null,
    baseline: "",
    fromServer: new WeakSet(),
    sel: null,
    view: savedView(),
    problems: [],
    rev: 0,
    fillTimer: null,
    filling: false,
    busy: "",
    loadError: "",
    jsonEdited: false,
    jsonError: "",
    drag: null,
    pdrag: null,
    open: { palette: false, props: false }
  };

  function gm() { return root.GMRG || null; }
  function lang() { var g = gm(); return g && g.lang === "ko" ? "ko" : "en"; }
  function tr(key, params) {
    var s = DICT[lang()][key];
    if (s === undefined) s = DICT.en[key];
    if (s === undefined) s = key;
    return format(s, params);
  }
  function toast(msg, kind) { var g = gm(); if (g && g.toast) g.toast(msg, kind); }
  function api(path, opt) {
    var g = gm();
    if (g && g.api) return g.api(path, opt);
    return Promise.reject(new Error("GMRG.api missing"));
  }
  function errText(res) {
    if (res && res.data && res.data.error) return res.data.error;
    return "HTTP " + (res ? res.status : "?");
  }

  function el(tag, cls, text, attrs) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = text;
    if (attrs) Object.keys(attrs).forEach(function (k) {
      if (attrs[k] !== undefined && attrs[k] !== null) n.setAttribute(k, attrs[k]);
    });
    return n;
  }
  function btn(text, cls, onClick) {
    var b = el("button", "btn tp-btn" + (cls ? " " + cls : ""), text, { type: "button" });
    if (onClick) b.addEventListener("click", onClick);
    return b;
  }
  function clear(n) { while (n.firstChild) n.removeChild(n.firstChild); }
  function modeLabel(mode) { return DICT.en["mode_" + mode] ? tr("mode_" + mode) : String(mode || "?"); }
  function shortModel(name) { return String(name || "?").replace(/^(NVIDIA|Tesla|GRID) /, ""); }
  // vgpuOption names a vGPU type in a list: short name, framebuffer and how many VMs it seats.
  function vgpuOption(name, mb, n) {
    return tr(n === 1 ? "vgpu_option_one" : "vgpu_option", { name: vgpuShort(name), gb: Math.round((mb || 0) / 102.4) / 10, n: n });
  }

  function nodes() { return arr(S.topo && S.topo.hypervisors); }
  function node(h) { return nodes()[h] || null; }
  function gpu(h, g) { var n = node(h); return n ? arr(n.gpus)[g] || null : null; }
  function flavorByID(id) {
    return arr(S.topo && S.topo.flavors).filter(function (f) { return f && f.id === id; })[0] || null;
  }
  function dirty() { return !!S.topo && JSON.stringify(S.topo) !== S.baseline; }

  // ---- loading and saving ----

  function setSaved(t) {
    S.topo = t;
    S.baseline = JSON.stringify(t);
    S.fromServer = new WeakSet();
    markTree(t, S.fromServer);
    S.jsonEdited = false;
    S.jsonError = "";
  }

  function load() {
    S.loadError = "";
    S.busy = "load";
    renderAll();
    var cat = S.catalog ? Promise.resolve({ ok: true, data: S.catalog }) : api(CATALOG);
    return Promise.all([cat, api(TOPOLOGY)]).then(function (rs) {
      S.busy = "";
      var bad = rs.filter(function (r) { return !r.ok; })[0];
      if (bad) {
        S.loadError = errText(bad);
        renderAll();
        return;
      }
      S.catalog = rs[0].data;
      setSaved(rs[1].data);
      S.sel = null;
      S.problems = [];
      S.rev++;
      renderAll();
      scheduleFill(0);
    }, function () {
      S.busy = "";
      S.loadError = tr("conn_error");
      renderAll();
    });
  }

  function scheduleFill(delay) {
    clearTimeout(S.fillTimer);
    S.fillTimer = setTimeout(runFill, delay === undefined ? FILL_DELAY_MS : delay);
    renderStatus();
  }

  // runFill sends the working copy to the fill endpoint and takes the filled copy back,
  // unless the user changed something meanwhile (then the newer change's own fill wins).
  function runFill() {
    S.fillTimer = null;
    if (!S.topo) return Promise.resolve(false);
    var rev = S.rev;
    S.filling = true;
    renderStatus();
    return api(FILL, { method: "POST", body: S.topo }).then(function (res) {
      if (rev !== S.rev) return false;
      S.filling = false;
      if (res.ok && res.data && res.data.topology) {
        carryMarks(S.topo, res.data.topology, S.fromServer);
        S.topo = res.data.topology;
        S.problems = arr(res.data.problems);
      } else {
        S.problems = res.data && res.data.problems ? [errText(res)].concat(res.data.problems) : [errText(res)];
      }
      renderAfterData();
      return res.ok;
    }, function () {
      if (rev !== S.rev) return false;
      S.filling = false;
      S.problems = [tr("conn_error")];
      renderAfterData();
      return false;
    });
  }

  function save() {
    if (!S.topo || S.busy) return;
    clearTimeout(S.fillTimer);
    S.busy = "save";
    renderStatus();
    runFill().then(function (ok) {
      if (!ok || S.problems.length) {
        S.busy = "";
        renderStatus();
        toast(tr("not_saved_problems", { n: S.problems.length || 1 }), "error");
        return;
      }
      var rev = S.rev;
      var sent = new WeakSet();
      markTree(S.topo, sent);
      return api(TOPOLOGY, { method: "PUT", body: S.topo }).then(function (res) {
        S.busy = "";
        if (res.ok) {
          if (rev === S.rev) {
            setSaved(res.data);
            S.problems = [];
          } else {
            S.baseline = JSON.stringify(res.data);
            eachObject(S.topo, function (o) { if (sent.has(o)) S.fromServer.add(o); });
          }
          toast(tr("saved"), "ok");
        } else {
          if (res.status === 400 && res.data && res.data.problems) S.problems = res.data.problems;
          toast(tr("save_failed", { error: errText(res) }), "error");
        }
        renderAfterData();
      });
    }).catch(function () {
      S.busy = "";
      toast(tr("save_failed", { error: tr("conn_error") }), "error");
      renderStatus();
    });
  }

  function revert() {
    if (S.busy) return;
    if (dirty() && !window.confirm(tr("revert_confirm"))) return;
    clearTimeout(S.fillTimer);
    load().then(function () { if (!S.loadError) toast(tr("reverted"), "ok"); });
  }

  function reset() {
    if (S.busy || !window.confirm(tr("reset_confirm"))) return;
    clearTimeout(S.fillTimer);
    S.busy = "save";
    renderStatus();
    api(RESET, { method: "POST" }).then(function (res) {
      S.busy = "";
      if (!res.ok) {
        toast(tr("save_failed", { error: errText(res) }), "error");
        renderStatus();
        return;
      }
      setSaved(res.data);
      S.sel = null;
      S.problems = [];
      S.rev++;
      renderAll();
      toast(tr("reset_done"), "ok");
    }, function () {
      S.busy = "";
      toast(tr("save_failed", { error: tr("conn_error") }), "error");
      renderStatus();
    });
  }

  // changed is called after every edit: redraw, then fill and check after a short pause.
  function changed(keepProps) {
    S.rev++;
    S.jsonEdited = false;
    renderMain();
    if (!keepProps) renderProps();
    renderSummary();
    scheduleFill();
  }

  // ---- edits ----

  function addNode(mode) {
    if (!S.topo.hypervisors) S.topo.hypervisors = [];
    S.topo.hypervisors.push({ hostname: nextNodeName(S.topo, mode), mode: mode, gpus: [] });
    S.sel = { kind: "node", h: S.topo.hypervisors.length - 1 };
  }

  function addGPU(h, modelName, mode) {
    var n = node(h);
    var g = newGPU(S.topo, S.catalog, h, modelName, mode);
    if (!n.gpus) n.gpus = [];
    n.gpus.push(g);
    S.sel = { kind: "gpu", h: h, g: n.gpus.length - 1 };
  }

  function place(gp, verdict, vm) {
    if (verdict.create) {
      var mi = newInstance(gp, verdict.create);
      if (!gp.mig_instances) gp.mig_instances = [];
      gp.mig_instances.push(mi);
      vm.mig_gpu_instance_id = mi.gpu_instance_id;
    } else if (verdict.gi !== undefined) {
      vm.mig_gpu_instance_id = verdict.gi;
    }
  }

  function addVM(h, g, verdict) {
    var n = node(h), gp = gpu(h, g);
    var vm = { name: vmName(S.topo, n, gp), hypervisor: n.hostname, gpu_index: gp.index, mode: gpuMode(n, gp), mig_gpu_instance_id: -1 };
    place(gp, verdict, vm);
    if (!gp.vms) gp.vms = [];
    gp.vms.push(vm);
    S.sel = { kind: "vm", h: h, g: g, v: gp.vms.length - 1 };
  }

  function moveVM(p, h, g, verdict) {
    var src = gpu(p.h, p.g), srcNode = node(p.h);
    var dst = gpu(h, g), dstNode = node(h);
    var srcMode = gpuMode(srcNode, src), dstMode = gpuMode(dstNode, dst);
    var vm = src.vms.splice(p.v, 1)[0];
    var profName = function (x) { return x.profile ? x.profile.name : ""; };
    if (srcMode !== dstMode || src.model_name !== dst.model_name ||
        profName(src) !== profName(dst) || dstMode === "MIG") {
      resetFlavor(S.topo, vm);
    }
    if ((srcMode === "PASSTHROUGH") !== (dstMode === "PASSTHROUGH")) {
      vm.guest_driver_version = "";
      vm.vgpu_uuid = "";
    }
    vm.hypervisor = dstNode.hostname;
    vm.gpu_index = dst.index;
    vm.mode = dstMode;
    vm.mig_gpu_instance_id = -1;
    place(dst, verdict, vm);
    if (!dst.vms) dst.vms = [];
    dst.vms.push(vm);
    S.sel = { kind: "vm", h: h, g: g, v: dst.vms.length - 1 };
  }

  function remove(p) {
    if (p.kind === "vm") gpu(p.h, p.g).vms.splice(p.v, 1);
    if (p.kind === "gpu") node(p.h).gpus.splice(p.g, 1);
    if (p.kind === "node") S.topo.hypervisors.splice(p.h, 1);
    S.sel = null;
  }

  // changeMode changes the type of GPU (h, g) and says which VMs it had to delete.
  function changeMode(h, g, mode) {
    var gp = gpu(h, g);
    if (!gp) return;
    var r = convertGPU(S.topo, S.catalog, h, g, mode);
    if (!r.changed) return;
    S.sel = { kind: "gpu", h: h, g: g };
    changed();
    if (r.removed.length) {
      toast(tr("mode_removed", { gpu: gp.index, mode: modeLabel(mode), n: r.removed.length, names: r.removed.join(", ") }), "warn");
    }
  }

  // changeModel changes GPU (h, g) to another model, in type mode when the model has it, and says which VMs it had to
  // delete.
  function changeModel(h, g, model, mode) {
    var gp = gpu(h, g);
    if (!gp) return;
    var r = changeGPUModel(S.topo, S.catalog, h, g, model, mode);
    if (!r.changed) return;
    S.sel = { kind: "gpu", h: h, g: g };
    changed();
    if (r.removed.length) {
      toast(tr("model_removed", { gpu: gp.index, model: shortModel(model), mode: modeLabel(r.mode), n: r.removed.length, names: r.removed.join(", ") }), "warn");
    }
  }

  // changeNodeMode changes every GPU of node h that can to type mode and says what it deleted or left alone.
  function changeNodeMode(h, mode) {
    var n = node(h);
    if (!n) return;
    var r = convertNodeGPUs(S.topo, S.catalog, h, mode);
    if (!r.changed) return;
    S.sel = { kind: "node", h: h };
    changed();
    var msg = [r.converted.length ?
      tr("node_mode_done", { node: n.hostname || "?", n: r.converted.length, mode: modeLabel(mode) }) :
      tr("node_mode_default", { node: n.hostname || "?", mode: modeLabel(mode) })];
    if (r.kept.length) msg.push(tr("node_mode_kept", { gpus: r.kept.join(", "), mode: modeLabel(mode) }));
    if (r.removed.length) msg.push(tr("node_mode_removed", { n: r.removed.length, names: r.removed.join(", ") }));
    toast(msg.join(" "), r.kept.length || r.removed.length ? "warn" : "ok");
  }

  // ---- drag and drop ----

  function payloadOf(n) {
    var d = n.dataset;
    var p = { kind: d.drag };
    if (d.mode) p.mode = d.mode;
    if (d.model) p.model = d.model;
    if (d.h !== undefined) p.h = +d.h;
    if (d.g !== undefined) p.g = +d.g;
    if (d.v !== undefined) p.v = +d.v;
    return p;
  }

  function dropTarget(n, p) {
    var cur = n && n.closest ? n.closest("[data-drop]") : null;
    while (cur && S.root.contains(cur)) {
      if ((HANDLES[cur.dataset.drop] || []).indexOf(p.kind) >= 0) return cur;
      cur = cur.parentElement ? cur.parentElement.closest("[data-drop]") : null;
    }
    return null;
  }

  function evaluate(t, p) {
    var d = t.dataset;
    switch (d.drop) {
      case "canvas":
      case "trash":
        return { ok: true };
      case "node":
        return acceptGPU(S.topo, S.catalog, +d.h, p.model);
      case "gpu":
      case "slot":
      case "free":
        return acceptVM(S.topo, S.catalog, {
          h: +d.h, g: +d.g,
          slot: d.drop === "slot" ? +d.gi : undefined,
          free: d.drop === "free"
        }, p);
    }
    return { ok: false, reason: "unknown" };
  }

  function perform(t, p, verdict) {
    var d = t.dataset;
    switch (d.drop) {
      case "canvas": addNode(p.mode); break;
      case "node": addGPU(+d.h, p.model); break;
      case "trash": remove(p); break;
      default:
        if (p.kind === "new-vm") addVM(+d.h, +d.g, verdict);
        else moveVM(p, +d.h, +d.g, verdict);
    }
    changed();
  }

  // The refusal hint stays this long after a release on a refused target, then fades out (.tp-hint-out in topology.css).
  var HINT_LINGER_MS = 2500, HINT_FADE_MS = 300, HINT_GAP = 8;
  // hintTimer runs while the hint lingers after a release; leaveTimer hides the hint a moment after a dragleave
  // with no related target, unless dragend comes first: browsers send that dragleave on a refused release too.
  var hintTimer = 0, leaveTimer = 0;

  function hintReset() {
    clearTimeout(hintTimer);
    clearTimeout(leaveTimer);
    hintTimer = leaveTimer = 0;
    S.els.hint.classList.remove("tp-hint-out");
  }

  function hideHint() {
    hintReset();
    S.els.hint.hidden = true;
  }

  function lingerHint() {
    hintReset();
    hintTimer = setTimeout(function () {
      S.els.hint.classList.add("tp-hint-out");
      hintTimer = setTimeout(hideHint, HINT_FADE_MS);
    }, HINT_LINGER_MS);
  }

  // placeHint puts the hint below the pointer, clear of the drag ghost above it, and keeps it in the viewport: left of
  // the pointer past the right edge, above the ghost past the bottom edge.
  function placeHint(hint, x, y) {
    // Measure at the corner, where the width is not squeezed by the right edge of the last position.
    hint.style.left = "0px";
    hint.style.top = "0px";
    var w = hint.offsetWidth, h = hint.offsetHeight;
    var vw = document.documentElement.clientWidth, vh = document.documentElement.clientHeight;
    var left = x + 16, top = y + 24;
    if (left + w > vw - HINT_GAP) left = x - 16 - w;
    if (top + h > vh - HINT_GAP) {
      var ghost = S.pdrag && S.pdrag.ghost;
      // The ghost spans from 120% to 20% of its height above the pointer (transform in .tp-ghost).
      var above = ghost ? Math.ceil(ghost.offsetHeight * 1.2) : 16;
      top = y - above - HINT_GAP - h;
    }
    hint.style.left = Math.max(HINT_GAP, left) + "px";
    hint.style.top = Math.max(HINT_GAP, top) + "px";
  }

  var hl = null;
  function highlight(t, verdict, x, y) {
    if (hl && hl !== t) hl.classList.remove("tp-drop-ok", "tp-drop-no");
    hl = t;
    var hint = S.els.hint;
    if (!t) {
      hideHint();
      return;
    }
    t.classList.toggle("tp-drop-ok", verdict.ok);
    t.classList.toggle("tp-drop-no", !verdict.ok);
    if (!verdict.ok && verdict.reason !== "same") {
      hintReset();
      hint.textContent = tr("r_" + verdict.reason, verdict.params);
      hint.hidden = false;
      placeHint(hint, x, y);
    } else {
      hideHint();
    }
  }

  // endDrag ends a drag. With linger set (a release, not a cancel) a refusal hint that is showing stays where it is
  // for a while and fades out; a hint that already lingers keeps its timers.
  function endDrag(linger) {
    if (linger && !S.els.hint.hidden) {
      if (hl) hl.classList.remove("tp-drop-ok", "tp-drop-no");
      hl = null;
      if (!hintTimer) lingerHint();
    } else if (!hintTimer) {
      highlight(null);
    }
    S.drag = null;
    S.root.classList.remove("tp-dragging");
  }

  function bindDrag(rootEl) {
    rootEl.addEventListener("dragstart", function (e) {
      var src = e.target.closest ? e.target.closest("[data-drag]") : null;
      if (!src || S.pdrag) { e.preventDefault(); return; }
      hideHint();
      S.drag = payloadOf(src);
      e.dataTransfer.effectAllowed = "copyMove";
      e.dataTransfer.setData("text/plain", src.textContent || S.drag.kind);
      rootEl.classList.add("tp-dragging");
    });
    rootEl.addEventListener("dragover", function (e) {
      if (!S.drag) return;
      var t = dropTarget(e.target, S.drag);
      if (!t) { highlight(null); return; }
      var v = evaluate(t, S.drag);
      highlight(t, v, e.clientX, e.clientY);
      if (v.ok) {
        e.preventDefault();
        e.dataTransfer.dropEffect = S.drag.kind.indexOf("new-") === 0 ? "copy" : "move";
      }
    });
    rootEl.addEventListener("dragleave", function (e) {
      if (!S.drag) return;
      if (!e.relatedTarget) {
        // Leaving the window, or a release or cancel that dragend follows at once.
        clearTimeout(leaveTimer);
        leaveTimer = setTimeout(function () { leaveTimer = 0; highlight(null); }, 100);
      } else if (!rootEl.contains(e.relatedTarget)) {
        highlight(null);
      }
    });
    rootEl.addEventListener("drop", function (e) {
      if (!S.drag) return;
      e.preventDefault();
      var p = S.drag;
      var t = dropTarget(e.target, p);
      var v = t ? evaluate(t, p) : null;
      endDrag(true);
      if (v && v.ok) perform(t, p, v);
    });
    rootEl.addEventListener("dragend", function () { endDrag(true); });

    // Touch and pen: native drag and drop is missing or needs a long press there, so follow the pointer instead.
    rootEl.addEventListener("pointerdown", function (e) {
      if (e.pointerType === "mouse" || e.button !== 0) return;
      var src = e.target.closest ? e.target.closest("[data-drag]") : null;
      if (!src) return;
      S.pdrag = { src: src, id: e.pointerId, x: e.clientX, y: e.clientY, ghost: null, p: payloadOf(src) };
    });
    window.addEventListener("pointermove", function (e) {
      var d = S.pdrag;
      if (!d || e.pointerId !== d.id) return;
      if (!d.ghost) {
        if (Math.abs(e.clientX - d.x) + Math.abs(e.clientY - d.y) < 8) return;
        d.ghost = el("div", "tp-ghost", d.src.textContent);
        document.body.appendChild(d.ghost);
        hideHint();
        S.drag = d.p;
        rootEl.classList.add("tp-dragging");
      }
      e.preventDefault();
      d.ghost.style.left = e.clientX + "px";
      d.ghost.style.top = e.clientY + "px";
      var t = dropTarget(document.elementFromPoint(e.clientX, e.clientY), d.p);
      highlight(t, t ? evaluate(t, d.p) : null, e.clientX, e.clientY);
    }, { passive: false });
    var finish = function (e, drop) {
      var d = S.pdrag;
      if (!d || e.pointerId !== d.id) return;
      S.pdrag = null;
      if (!d.ghost) return;
      d.ghost.remove();
      var t = drop ? dropTarget(document.elementFromPoint(e.clientX, e.clientY), d.p) : null;
      var v = t ? evaluate(t, d.p) : null;
      endDrag(drop);
      if (v && v.ok) perform(t, d.p, v);
    };
    window.addEventListener("pointerup", function (e) { finish(e, true); });
    window.addEventListener("pointercancel", function (e) { finish(e, false); });
  }

  // ---- rendering ----

  function renderAll() {
    if (!S.root) return;
    closeMenu(false);
    renderToolbar();
    renderPalette();
    renderMain();
    renderProps();
    renderSummary();
    renderStatus();
  }

  function renderAfterData() {
    renderMain();
    renderProps(true);
    renderSummary();
    renderStatus();
  }

  function renderToolbar() {
    var bar = S.els.toolbar;
    clear(bar);
    var left = el("div", "tp-tools");
    var ready = !!S.topo && !S.loadError;
    var b;
    left.appendChild(b = btn(tr("save"), "btn-primary", save));
    b.disabled = !ready;
    left.appendChild(b = btn(tr("revert"), "", revert));
    b.disabled = !ready;
    left.appendChild(b = btn(tr("reset"), "", reset));
    b.disabled = !ready;
    var views = el("div", "tp-views", null, { role: "group" });
    VIEWS.forEach(function (v) {
      var vb = btn(tr("view_" + v), "tp-view" + (S.view === v ? " tp-on" : ""), function () {
        if (S.view === v) return;
        closeMenu(false);
        S.view = v;
        try { localStorage.setItem(VIEW_KEY, v); } catch (e) { /* storage may be blocked */ }
        S.jsonEdited = false;
        S.jsonError = "";
        renderToolbar();
        renderMain();
      });
      vb.setAttribute("aria-pressed", String(S.view === v));
      vb.disabled = !ready;
      views.appendChild(vb);
    });
    left.appendChild(views);
    bar.appendChild(left);
    var info = el("div", "tp-info");
    S.els.summary = el("span", "tp-summary");
    S.els.status = el("span", "tp-status", null, { role: "status" });
    info.appendChild(S.els.summary);
    info.appendChild(S.els.status);
    bar.appendChild(info);
    renderSummary();
    renderStatus();
  }

  function renderSummary() {
    if (!S.els.summary) return;
    S.els.summary.textContent = S.topo ? tr("summary", counts(S.topo)) : "";
  }

  function renderStatus() {
    var st = S.els.status;
    if (!st) return;
    var parts = [], cls = "tp-status";
    if (S.busy === "load") parts.push(tr("st_loading"));
    else if (S.busy === "save") parts.push(tr("st_saving"));
    else if (S.topo) {
      if (S.fillTimer || S.filling) parts.push(tr("st_checking"));
      else if (S.problems.length) { parts.push(tr("st_problems", { n: S.problems.length })); cls += " tp-bad-text"; }
      else parts.push(tr("st_ok"));
      parts.push(dirty() ? tr("st_dirty") : tr("st_saved"));
      if (dirty()) cls += " tp-dirty";
    }
    st.className = cls;
    st.textContent = parts.join(" / ");
  }

  function section(key, extra) {
    var s = el("div", "tp-sec" + (extra ? " " + extra : ""));
    s.appendChild(el("h3", "tp-sec-title", tr(key)));
    return s;
  }

  function renderPalette() {
    var pal = S.els.paletteBody;
    clear(pal);
    pal.appendChild(el("p", "tp-hint", tr("pal_hint")));
    var ns = section("pal_nodes");
    MODES.forEach(function (m) {
      var it = el("div", "tp-pal-item tp-mode-" + m, tr("node_" + m),
        { draggable: "true", "data-drag": "new-node", "data-mode": m, title: tr("node_title", { mode: modeLabel(m) }) });
      ns.appendChild(it);
    });
    pal.appendChild(ns);
    var gs = section("pal_gpus");
    arr(S.catalog && S.catalog.gpu_models).forEach(function (m) {
      var it = el("div", "tp-pal-item tp-pal-gpu", null,
        { draggable: "true", "data-drag": "new-gpu", "data-model": m.name, title: m.name });
      it.appendChild(el("span", "tp-pal-name", shortModel(m.name)));
      var meta = el("span", "tp-pal-meta");
      meta.appendChild(el("span", null, Math.round(m.memory_mib / 1024) + " GiB"));
      arr(m.modes).forEach(function (mode) { meta.appendChild(el("span", "tp-tag tp-mode-" + mode, modeLabel(mode))); });
      it.appendChild(meta);
      gs.appendChild(it);
    });
    pal.appendChild(gs);
    var vs = section("pal_vm");
    vs.appendChild(el("div", "tp-pal-item tp-pal-vm", tr("vm_item"), { draggable: "true", "data-drag": "new-vm" }));
    pal.appendChild(vs);
    pal.appendChild(el("div", "tp-trash", tr("trash"), { "data-drop": "trash" }));
  }

  function renderMain() {
    var main = S.els.main;
    if (!main) return;
    if (S.view === "json" && S.jsonEdited && S.els.json && main.contains(S.els.json)) return;
    clear(main);
    if (S.loadError) {
      var box = el("div", "tp-problems");
      box.appendChild(el("p", null, tr("load_failed", { error: S.loadError })));
      box.appendChild(btn(tr("retry"), "", load));
      main.appendChild(box);
      return;
    }
    if (!S.topo) {
      main.appendChild(el("p", "tp-hint", tr("st_loading")));
      return;
    }
    var mapped = mapProblems(S.topo, S.problems);
    if (mapped.global.length) {
      var gp = el("div", "tp-problems");
      gp.appendChild(el("strong", null, tr("problems_global")));
      var ul = el("ul");
      mapped.global.forEach(function (m) { ul.appendChild(el("li", null, m)); });
      gp.appendChild(ul);
      main.appendChild(gp);
    }
    if (S.view === "json") renderJSON(main);
    else if (S.view === "entities") renderEntities(main);
    else renderCanvas(main, mapped);
  }

  function isSel(kind, h, g, v) {
    var s = S.sel;
    return !!s && s.kind === kind && s.h === h && (g === undefined || s.g === g) && (v === undefined || s.v === v);
  }

  function select(sel) {
    S.sel = sel;
    if (S.view === "canvas") renderMain();
    renderProps();
    if (window.matchMedia && window.matchMedia("(max-width: 900px)").matches) {
      S.open.props = true;
      S.els.props.classList.add("tp-open");
    }
  }

  function clickable(n, sel) {
    n.addEventListener("click", function (e) {
      e.stopPropagation();
      select(sel);
    });
    n.addEventListener("keydown", function (e) {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        e.stopPropagation();
        select(sel);
      }
    });
    n.tabIndex = 0;
  }

  // vmChip draws a VM. compact drops the emu-<node>- prefix the default names carry, for the narrow MIG slots.
  function vmChip(h, g, v, vm, mapped, compact) {
    var key = h + "/" + g + "/" + v;
    var label = vm.name || "?";
    var prefix = "emu-" + shortName(node(h).hostname) + "-";
    if (compact && label.indexOf(prefix) === 0 && label.length > prefix.length) label = label.slice(prefix.length);
    var c = el("div", "tp-vm" + (isSel("vm", h, g, v) ? " tp-sel" : "") + (mapped.vms[key] ? " tp-bad" : ""),
      label, { draggable: "true", "data-drag": "vm", "data-h": h, "data-g": g, "data-v": v });
    c.title = mapped.vms[key] ? mapped.vms[key].join("\n") : (vm.name || "") + (vm.ip ? " " + vm.ip : "");
    clickable(c, { kind: "vm", h: h, g: g, v: v });
    return c;
  }

  // renderGPU draws a GPU. tagged puts its type in the head, for a node whose GPUs differ from its default type.
  function renderGPU(h, g, n, gp, mapped, tagged) {
    var key = h + "/" + g;
    var mode = gpuMode(n, gp);
    var slices = maxSlices(S.catalog, gp);
    var cell = el("div", "tp-gpu" + (isSel("gpu", h, g) ? " tp-sel" : "") + (mapped.gpus[key] ? " tp-bad" : ""), null,
      { "data-drop": "gpu", "data-h": h, "data-g": g });
    var head = el("div", "tp-gpu-head", null, { draggable: "true", "data-drag": "gpu", "data-h": h, "data-g": g });
    head.appendChild(el("span", "tp-gpu-idx", "GPU " + gp.index));
    if (tagged) head.appendChild(el("span", "tp-tag tp-mode-" + mode, modeLabel(mode)));
    head.appendChild(el("span", "tp-gpu-model", shortModel(gp.model_name), { title: gp.model_name }));
    var vms = arr(gp.vms);
    if (mode === "VGPU") {
      var max = gp.profile ? gp.profile.max_instances : 0;
      head.appendChild(el("span", "tp-gpu-meta", (gp.profile ? vgpuShort(gp.profile.name) : "-") + " " + vms.length + "/" + max,
        { title: gp.profile ? gp.profile.name : null }));
    } else if (mode === "MIG") {
      head.appendChild(el("span", "tp-gpu-meta", usedSlices(gp) + "/" + slices));
    }
    head.appendChild(el("span", "tp-gpu-meta tp-units", tr("units", gpuUnits(n, gp))));
    clickable(head, { kind: "gpu", h: h, g: g });
    cell.appendChild(head);

    var body = el("div", "tp-gpu-body");
    if (mode === "MIG") {
      var bar = el("div", "tp-mig");
      bar.style.setProperty("--tp-slices", String(slices));
      var byGI = {};
      vms.forEach(function (vm, v) { if (vm) (byGI[vm.mig_gpu_instance_id] = byGI[vm.mig_gpu_instance_id] || []).push(v); });
      arr(gp.mig_instances).forEach(function (mi) {
        if (!mi) return;
        var slot = el("div", "tp-slot", null, { "data-drop": "slot", "data-h": h, "data-g": g, "data-gi": mi.gpu_instance_id });
        slot.style.gridColumn = "span " + Math.max(1, Math.min(slices, mi.slices || 1));
        var hits = byGI[mi.gpu_instance_id] || [];
        var seats = instanceSeats(mi);
        var label = el("div", "tp-slot-head");
        label.appendChild(el("span", "tp-slot-label", mi.profile + " #" + mi.gpu_instance_id));
        if (seats > 1 || hits.length > seats) label.appendChild(el("span", "tp-slot-count", hits.length + "/" + seats));
        slot.appendChild(label);
        if (mi.vgpu_profile && mi.vgpu_profile.name) slot.title = mi.vgpu_profile.name;
        var list = el("div", "tp-slot-vms");
        hits.forEach(function (v) { list.appendChild(vmChip(h, g, v, vms[v], mapped, true)); });
        for (var k = hits.length; k < seats; k++) list.appendChild(el("span", "tp-seat", tr("seat_empty")));
        slot.appendChild(list);
        bar.appendChild(slot);
      });
      var left = slices - usedSlices(gp);
      if (left > 0) {
        var free = el("div", "tp-slot tp-free", tr("mig_free", { n: left }), { "data-drop": "free", "data-h": h, "data-g": g });
        free.style.gridColumn = "span " + left;
        bar.appendChild(free);
      }
      body.appendChild(bar);
      if (!arr(gp.mig_instances).length) body.appendChild(el("p", "tp-hint", tr("mig_none")));
      vms.forEach(function (vm, v) {
        if (!vm) return;
        var ok = arr(gp.mig_instances).some(function (mi) { return mi && mi.gpu_instance_id === vm.mig_gpu_instance_id; });
        if (!ok) body.appendChild(vmChip(h, g, v, vm, mapped));
      });
    } else {
      var seats = el("div", "tp-seats");
      var total = mode === "VGPU" ? Math.max(gp.profile ? gp.profile.max_instances : 0, vms.length) : Math.max(1, vms.length);
      for (var i = 0; i < total; i++) {
        if (vms[i]) seats.appendChild(vmChip(h, g, i, vms[i], mapped));
        else seats.appendChild(el("div", "tp-seat", tr("seat_empty")));
      }
      body.appendChild(seats);
    }
    cell.appendChild(body);
    return cell;
  }

  function renderCanvas(main, mapped) {
    var canvas = el("div", "tp-canvas", null, { "data-drop": "canvas" });
    canvas.addEventListener("click", function (e) { if (e.target === canvas) select(null); });
    var list = nodes();
    if (!list.length) canvas.appendChild(el("p", "tp-hint tp-canvas-empty", tr("canvas_empty")));
    list.forEach(function (n, h) {
      if (!n) {
        canvas.appendChild(el("div", "tp-node tp-bad", "null"));
        return;
      }
      var modes = nodeModes(n);
      var mixed = modes.length > 1;
      var card = el("div", "tp-node tp-mode-" + (mixed ? "MIXED" : modes[0] || n.mode) + (isSel("node", h) ? " tp-sel" : "") +
        (mapped.nodes[h] ? " tp-bad" : ""), null, { "data-drop": "node", "data-h": h });
      var head = el("div", "tp-node-head", null, { draggable: "true", "data-drag": "node", "data-h": h });
      modes.forEach(function (m) { head.appendChild(el("span", "tp-tag tp-mode-" + m, modeLabel(m))); });
      head.appendChild(el("span", "tp-node-name", n.hostname || "?"));
      head.appendChild(el("span", "tp-node-meta", n.host_ip || ""));
      head.appendChild(el("span", "tp-node-meta tp-units", tr("units", nodeUnits(n))));
      clickable(head, { kind: "node", h: h });
      card.appendChild(head);
      var gpus = el("div", "tp-gpus");
      arr(n.gpus).forEach(function (gp, g) {
        if (gp) gpus.appendChild(renderGPU(h, g, n, gp, mapped, mixed || gpuMode(n, gp) !== n.mode));
      });
      if (!arr(n.gpus).length) gpus.appendChild(el("p", "tp-hint", tr("node_empty")));
      card.appendChild(gpus);
      if (mapped.nodes[h]) {
        var ul = el("ul", "tp-node-problems");
        mapped.nodes[h].forEach(function (m) { ul.appendChild(el("li", null, m)); });
        card.appendChild(ul);
      }
      card.appendChild(addGPUButton(h, n));
      canvas.appendChild(card);
    });
    main.appendChild(canvas);
  }

  // addGPUButton is the line at the foot of a node card that opens the Add GPU menu below itself.
  function addGPUButton(h, n) {
    var b = el("button", "tp-node-add", tr("add_gpu_btn"), { type: "button", "aria-haspopup": "menu", "data-h": h });
    b.addEventListener("click", function (e) {
      e.preventDefault();
      e.stopPropagation();
      var r = b.getBoundingClientRect();
      var list = [{ label: n.hostname || "?", title: true }, { label: tr("add_gpu") }].concat(gpuAddItems(h));
      openMenu({ kind: "node", h: h }, r.left, r.bottom, e.detail === 0, {
        list: list, above: r.top,
        refocus: function () { return S.els.main.querySelector('.tp-node-add[data-h="' + h + '"]'); }
      });
    });
    return b;
  }

  function renderJSON(main) {
    var wrap = el("div", "tp-jsonview");
    wrap.appendChild(el("p", "tp-hint", tr("json_help")));
    var ta = el("textarea", "tp-json", null, { spellcheck: "false", "aria-label": "JSON" });
    ta.value = JSON.stringify(S.topo, null, 2);
    ta.addEventListener("input", function () { S.jsonEdited = true; });
    S.els.json = wrap;
    wrap.appendChild(ta);
    var err = el("p", "tp-bad-text", S.jsonError);
    err.hidden = !S.jsonError;
    wrap.appendChild(err);
    var actions = el("div", "tp-actions");
    actions.appendChild(btn(tr("json_apply"), "btn-primary", function () {
      var parsed;
      try {
        parsed = JSON.parse(ta.value);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
      } catch (e) {
        S.jsonError = tr("json_invalid", { error: e.message });
        err.textContent = S.jsonError;
        err.hidden = false;
        return;
      }
      S.jsonError = "";
      markByIDs(parsed, JSON.parse(S.baseline), S.fromServer);
      S.topo = parsed;
      S.sel = null;
      changed();
      toast(tr("json_applied"), "ok");
    }));
    wrap.appendChild(actions);
    main.appendChild(wrap);
  }

  function entityRows() {
    var rows = [];
    nodes().forEach(function (n) {
      if (!n) return;
      rows.push({ kind: tr("ent_node"), name: n.hostname, id: entityID(n.hostname, n.entity_id), custom: !!n.entity_id });
      arr(n.gpus).forEach(function (g) {
        arr(g && g.vms).forEach(function (v) {
          if (v) rows.push({ kind: tr("ent_vm"), name: v.name, id: entityID(v.name, v.entity_id), custom: !!v.entity_id });
        });
      });
    });
    return rows;
  }

  function renderEntities(main) {
    var wrap = el("div", "tp-entities");
    var rows = entityRows();
    var head = el("div", "tp-actions");
    head.appendChild(el("p", "tp-hint", tr("ent_help")));
    head.appendChild(btn(tr("ent_copy"), "btn-small", function () {
      var text = rows.map(function (r) { return r.name + "\t" + r.id; }).join("\n");
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(function () { toast(tr("copied"), "ok"); }, function () {});
      }
    }));
    wrap.appendChild(head);
    var tw = el("div", "table-wrap");
    var table = el("table", "grid tp-table");
    var thr = el("tr");
    ["ent_kind", "ent_name", "ent_id", "ent_source"].forEach(function (k) { thr.appendChild(el("th", null, tr(k))); });
    var thead = el("thead");
    thead.appendChild(thr);
    table.appendChild(thead);
    var tb = el("tbody");
    rows.forEach(function (r) {
      var tr_ = el("tr");
      tr_.appendChild(el("td", null, r.kind));
      tr_.appendChild(el("td", null, r.name));
      var td = el("td");
      td.appendChild(el("code", null, r.id));
      tr_.appendChild(td);
      tr_.appendChild(el("td", r.custom ? "tp-custom" : "tp-muted", tr(r.custom ? "ent_custom" : "ent_default")));
      tb.appendChild(tr_);
    });
    table.appendChild(tb);
    tw.appendChild(table);
    wrap.appendChild(tw);
    main.appendChild(wrap);
  }

  // ---- properties ----

  // field adds one labelled input. get/set read and write the value; set gets a number for type "number".
  function field(box, o) {
    var id = "tp-f-" + o.key;
    var f = el("div", "field tp-field");
    f.appendChild(el("label", null, o.label, { for: id }));
    var input = el("input", null, null, {
      id: id, type: o.type || "text", autocomplete: "off", spellcheck: "false",
      "data-key": o.key, placeholder: o.placeholder || ""
    });
    var v = o.get();
    input.value = v === undefined || v === null ? "" : String(v);
    if (o.ro) input.readOnly = true;
    else input.addEventListener("input", function () {
      var val = input.value;
      if (o.type === "number") {
        val = input.value.trim() === "" ? 0 : Number(input.value);
        if (!isFinite(val)) return;
        val = Math.trunc(val);
      }
      o.set(val);
      changed(true);
    });
    f.appendChild(input);
    if (o.hint) f.appendChild(el("p", "hint", o.hint));
    box.appendChild(f);
    return input;
  }

  function selectField(box, key, label, options, current, onChange) {
    var id = "tp-f-" + key;
    var f = el("div", "field tp-field");
    f.appendChild(el("label", null, label, { for: id }));
    var s = el("select", null, null, { id: id, "data-key": key });
    options.forEach(function (o) {
      var op = el("option", null, o.label, { value: o.value, title: o.title });
      if (o.value === current) op.selected = true;
      s.appendChild(op);
    });
    s.addEventListener("change", function () { onChange(s.value); });
    f.appendChild(s);
    box.appendChild(f);
    return s;
  }

  function entityField(box, name, obj) {
    field(box, {
      key: "entity_id", label: tr("f_entity_id"),
      placeholder: entityID(name, ""),
      hint: tr("f_entity_hint", { id: entityID(name, "") }),
      get: function () { return obj.entity_id || ""; },
      set: function (v) {
        if (v.trim()) obj.entity_id = v.trim();
        else delete obj.entity_id;
      }
    });
  }

  function renderProps(keepFocus) {
    var box = S.els.propsBody;
    if (!box) return;
    var focus = null;
    var ae = document.activeElement;
    if (keepFocus && ae && box.contains(ae) && ae.dataset.key) {
      focus = { key: ae.dataset.key, start: ae.selectionStart, end: ae.selectionEnd };
    }
    clear(box);
    if (!S.topo) return;
    var s = S.sel;
    var n = s ? node(s.h) : null;
    var gp = s && s.g !== undefined ? gpu(s.h, s.g) : null;
    var vm = s && s.kind === "vm" && gp ? arr(gp.vms)[s.v] : null;
    if (!s || !n || (s.kind !== "node" && !gp) || (s.kind === "vm" && !vm)) {
      S.sel = null;
      renderProject(box);
    } else if (s.kind === "node") renderNodeProps(box, s.h, n);
    else if (s.kind === "gpu") renderGPUProps(box, s.h, s.g, n, gp);
    else renderVMProps(box, s, n, gp, vm);
    if (focus) {
      var f = box.querySelector('[data-key="' + focus.key + '"]');
      if (f) {
        f.focus();
        try { f.setSelectionRange(focus.start, focus.end); } catch (e) { /* not a text input */ }
      }
    }
  }

  function renderProject(box) {
    box.appendChild(el("p", "tp-hint", tr("p_none")));
    box.appendChild(el("h3", "tp-sec-title", tr("p_project")));
    var t = S.topo;
    [["region", "f_region"], ["domain_id", "f_domain_id"], ["project_name", "f_project_name"], ["user_name", "f_user_name"]]
      .forEach(function (k) {
        field(box, { key: k[0], label: tr(k[1]), get: function () { return t[k[0]]; }, set: function (v) { t[k[0]] = v; } });
      });
  }

  function auto(v) { return v ? v : undefined; }

  function renderNodeProps(box, h, n) {
    box.appendChild(el("h3", "tp-sec-title", tr("p_node")));
    field(box, { key: "hostname", label: tr("f_hostname"), get: function () { return n.hostname; }, set: function (v) { renameNode(n, v, S.fromServer.has(n)); } });
    field(box, { key: "mode", label: tr("f_mode"), ro: true, hint: tr("f_mode_hint"), get: function () { return modeLabel(n.mode); } });
    field(box, { key: "id", label: tr("f_id"), ro: true, placeholder: tr("auto"), get: function () { return auto(n.id); } });
    field(box, { key: "uuid", label: tr("f_uuid"), ro: true, placeholder: tr("auto"), get: function () { return n.uuid; } });
    field(box, { key: "host_ip", label: tr("f_host_ip"), placeholder: tr("auto"), get: function () { return n.host_ip; }, set: function (v) { n.host_ip = v.trim(); } });
    [["vcpus", "f_vcpus"], ["memory_mb", "f_memory_mb"], ["local_gb", "f_local_gb"]].forEach(function (k) {
      field(box, { key: k[0], label: tr(k[1]), type: "number", placeholder: tr("auto"), get: function () { return auto(n[k[0]]); }, set: function (v) { n[k[0]] = v; } });
    });
    entityField(box, n.hostname, n);

    var choices = gpuChoices(S.topo, S.catalog, h);
    if (choices.length) {
      var row = el("div", "tp-actions");
      var sel = el("select", null, null, { "aria-label": tr("f_model"), "data-key": "add_model" });
      choices.forEach(function (c) { sel.appendChild(el("option", null, shortModel(c.model), { value: c.model, title: c.model })); });
      var modeSel = el("select", null, null, { "aria-label": tr("f_gpu_mode"), "data-key": "add_mode" });
      var addBtn = btn(tr("add_gpu"), "btn-small", function () {
        addGPU(h, sel.value, modeSel.value);
        changed();
      });
      var fillModes = function () {
        var c = choices[sel.selectedIndex];
        clear(modeSel);
        c.modes.forEach(function (x) { modeSel.appendChild(el("option", null, modeLabel(x), { value: x })); });
        modeSel.value = c.def;
        modeSel.disabled = addBtn.disabled = !c.def;
      };
      sel.addEventListener("change", fillModes);
      fillModes();
      row.appendChild(sel);
      row.appendChild(modeSel);
      row.appendChild(addBtn);
      box.appendChild(row);
    }
    var del = el("div", "tp-actions");
    del.appendChild(btn(tr("delete_node"), "btn-small tp-danger", function () { remove({ kind: "node", h: h }); changed(); }));
    box.appendChild(del);
  }

  function renderGPUProps(box, h, g, n, gp) {
    box.appendChild(el("h3", "tp-sec-title", tr("p_gpu") + " " + gp.index + " (" + n.hostname + ")"));
    var models = arr(S.catalog && S.catalog.gpu_models).map(function (x) { return { value: x.name, label: x.name }; });
    if (!models.some(function (x) { return x.value === gp.model_name; })) models.unshift({ value: gp.model_name, label: gp.model_name || "-" });
    var mdl = selectField(box, "model", tr("f_model"), models, gp.model_name, function (val) { changeModel(h, g, val); });
    mdl.parentNode.appendChild(el("p", "hint", tr("f_model_hint")));
    field(box, { key: "uuid", label: tr("f_uuid"), ro: true, placeholder: tr("auto"), get: function () { return gp.uuid; } });
    field(box, { key: "bus_id", label: tr("f_bus_id"), placeholder: tr("auto"), get: function () { return gp.bus_id; },
      set: function (v) { gp.bus_id = v.trim(); gp.host_bdf = ""; } });
    field(box, { key: "memory_mib", label: tr("f_memory_mib"), ro: true, placeholder: tr("auto"), get: function () { return auto(gp.memory_mib); } });
    var m = modelOf(S.catalog, gp.model_name);
    var mode = gpuMode(n, gp);
    var modes = arr(m && m.modes).slice();
    if (modes.indexOf(mode) < 0) modes.unshift(mode);
    var ms = selectField(box, "gpu_mode", tr("f_gpu_mode"),
      modes.map(function (x) { return { value: x, label: modeLabel(x) }; }), mode, function (val) { changeMode(h, g, val); });
    ms.parentNode.appendChild(el("p", "hint", tr("f_gpu_mode_hint")));

    if (mode === "VGPU") {
      var profs = arr(m && m.vgpu_profiles);
      var cur = gp.profile ? gp.profile.name : "";
      var opts = profs.map(function (p) { return { value: p.name, label: vgpuOption(p.name, p.framebuffer_mb, p.max_instances), title: p.name }; });
      if (cur && !profs.some(function (p) { return p.name === cur; })) opts.unshift({ value: cur, label: tr("custom_profile", { name: vgpuShort(cur) }), title: cur });
      if (!cur) opts.unshift({ value: "", label: "-" });
      selectField(box, "vgpu_profile", tr("f_vgpu_profile"), opts, cur, function (val) {
        var p = profs.filter(function (x) { return x.name === val; })[0];
        if (!p) return;
        gp.profile = profileCopy(p);
        arr(gp.vms).forEach(function (v) { if (v) resetFlavor(S.topo, v); });
        changed();
      });
      if (gp.profile) {
        field(box, { key: "max_instances", label: tr("f_max_instances"), type: "number",
          get: function () { return gp.profile.max_instances; }, set: function (v) { gp.profile.max_instances = v; } });
      }
    }

    if (mode === "MIG") {
      box.appendChild(el("h4", "tp-sub", tr("f_mig_instances", { used: usedSlices(gp), max: maxSlices(S.catalog, gp) })));
      var table = el("table", "grid tp-table tp-mig-table");
      var thr = el("tr");
      ["col_gi", "col_profile", "col_vm", ""].forEach(function (k) { thr.appendChild(el("th", null, k ? tr(k) : "")); });
      var thead = el("thead");
      thead.appendChild(thr);
      table.appendChild(thead);
      var tb = el("tbody");
      arr(gp.mig_instances).forEach(function (mi, i) {
        if (!mi) return;
        var users = instanceVMs(gp, mi.gpu_instance_id);
        var seats = instanceSeats(mi);
        var row = el("tr", "tp-mig-row");
        row.appendChild(el("td", null, String(mi.gpu_instance_id)));
        row.appendChild(el("td", "tp-nowrap", mi.profile));
        var prefix = "emu-" + shortName(n.hostname) + "-";
        var vmCell = el("td", "tp-mig-vms");
        users.forEach(function (u) {
          var name = u.name || "?";
          var short = name.indexOf(prefix) === 0 && name.length > prefix.length ? name.slice(prefix.length) : name;
          vmCell.appendChild(el("div", "tp-nowrap", short, { title: name }));
        });
        if (!users.length) vmCell.appendChild(el("div", null, "-"));
        if (seats > 1 || users.length > seats) vmCell.appendChild(el("div", "tp-muted", users.length + "/" + seats));
        row.appendChild(vmCell);
        var td = el("td", "tp-nowrap");
        var rb = btn(tr("remove"), "btn-small", function () {
          gp.mig_instances.splice(i, 1);
          changed();
        });
        if (users.length) {
          rb.disabled = true;
          rb.title = tr("instance_used");
        }
        td.appendChild(rb);
        row.appendChild(td);
        tb.appendChild(row);
        tb.appendChild(instanceVGPURow(gp, mi));
      });
      table.appendChild(tb);
      box.appendChild(table);
      var fit = fittingProfiles(S.catalog, gp);
      if (fit.length) {
        var row = el("div", "tp-actions");
        var sel = el("select", null, null, { "aria-label": tr("col_profile") });
        fit.forEach(function (p) { sel.appendChild(el("option", null, p.name, { value: p.name })); });
        row.appendChild(sel);
        row.appendChild(btn(tr("add_instance"), "btn-small", function () {
          var p = fit.filter(function (x) { return x.name === sel.value; })[0];
          if (!gp.mig_instances) gp.mig_instances = [];
          gp.mig_instances.push(newInstance(gp, p));
          changed();
        }));
        box.appendChild(row);
      }
    }

    var actions = el("div", "tp-actions");
    var verdict = acceptVM(S.topo, S.catalog, { h: h, g: g }, { kind: "new-vm" });
    var ab = btn(tr("add_vm"), "btn-small", function () {
      addVM(h, g, verdict);
      changed();
    });
    if (!verdict.ok) {
      ab.disabled = true;
      ab.title = tr("r_" + verdict.reason, verdict.params);
    }
    actions.appendChild(ab);
    actions.appendChild(btn(tr("delete_gpu"), "btn-small tp-danger", function () { remove({ kind: "gpu", h: h, g: g }); changed(); }));
    box.appendChild(actions);
  }

  // instanceVGPURow shows the vGPU type of a MIG instance on a line of its own below the instance, as a choice when
  // its kind offers more than one.
  function instanceVGPURow(gp, mi) {
    var row = el("tr", "tp-mig-vgpu");
    var cell = el("td", null, null, { colspan: "4" });
    var line = el("div", "tp-mig-vgpu-line");
    row.appendChild(cell);
    cell.appendChild(line);
    line.appendChild(el("span", "tp-mig-vgpu-label", tr("col_vgpu")));
    var value = el("span", "tp-mig-vgpu-value");
    line.appendChild(value);
    var cur = mi.vgpu_profile ? mi.vgpu_profile.name : "";
    var list = migVGPUs(migKind(S.catalog, gp, mi));
    var known = list.some(function (p) { return p && p.name === cur; });
    if (list.length < 2) {
      value.textContent = cur ? (known || !list.length ? vgpuShort(cur) : tr("custom_profile", { name: vgpuShort(cur) })) : "-";
      value.title = cur;
      return row;
    }
    var sel = el("select", null, null, { "aria-label": tr("col_vgpu") + " " + mi.profile + " #" + mi.gpu_instance_id,
      "data-key": "mig_vgpu_" + mi.gpu_instance_id });
    if (!cur) sel.appendChild(el("option", null, "-", { value: "" }));
    else if (!known) sel.appendChild(el("option", null, tr("custom_profile", { name: vgpuShort(cur) }), { value: cur, title: cur }));
    list.forEach(function (p) {
      sel.appendChild(el("option", null, vgpuOption(p.name, p.framebuffer_mb, p.per_gpu_instance || 1), { value: p.name, title: p.name }));
    });
    sel.value = cur;
    sel.title = cur;
    sel.addEventListener("change", function () {
      var r = setInstanceVGPU(S.catalog, gp, mi.gpu_instance_id, sel.value);
      if (!r.changed) return;
      changed();
      if (r.removed.length) {
        toast(tr("vgpu_removed", { gi: mi.profile + " #" + mi.gpu_instance_id, vgpu: vgpuShort(sel.value),
          n: r.removed.length, names: r.removed.join(", ") }), "warn");
      }
    });
    value.appendChild(sel);
    return row;
  }

  function renderVMProps(box, s, n, gp, vm) {
    box.appendChild(el("h3", "tp-sec-title", tr("p_vm")));
    field(box, { key: "name", label: tr("f_name"), get: function () { return vm.name; }, set: function (v) { renameVM(vm, v, S.fromServer.has(vm)); } });
    field(box, { key: "id", label: tr("f_id"), ro: true, placeholder: tr("auto"), get: function () { return vm.id; } });
    field(box, { key: "instance_name", label: tr("f_instance_name"), ro: true, placeholder: tr("auto"), get: function () { return vm.instance_name; } });
    field(box, { key: "ip", label: tr("f_ip"), placeholder: tr("auto"), get: function () { return vm.ip; }, set: function (v) { vm.ip = v.trim(); } });
    var fl = flavorByID(vm.flavor_id);
    field(box, { key: "flavor", label: tr("f_flavor"), ro: true, placeholder: tr("auto"), get: function () { return fl ? fl.name : vm.flavor_id; } });
    [["vcpus", "f_vcpus"], ["memory_mb", "f_memory_mb"], ["disk_gb", "f_disk_gb"]].forEach(function (k) {
      field(box, { key: k[0], label: tr(k[1]), type: "number", placeholder: tr("auto"), get: function () { return auto(vm[k[0]]); }, set: function (v) { vm[k[0]] = v; } });
    });
    if (gpuMode(n, gp) === "MIG") {
      var opts = instanceChoices(gp, vm)
        .map(function (mi) { return { value: String(mi.gpu_instance_id), label: mi.profile + " #" + mi.gpu_instance_id }; });
      if (!opts.some(function (o) { return o.value === String(vm.mig_gpu_instance_id); })) {
        opts.unshift({ value: String(vm.mig_gpu_instance_id), label: "-" });
      }
      selectField(box, "mig", tr("f_mig_instance"), opts, String(vm.mig_gpu_instance_id), function (val) {
        vm.mig_gpu_instance_id = +val;
        resetFlavor(S.topo, vm);
        changed();
      });
    }
    entityField(box, vm.name, vm);
    var actions = el("div", "tp-actions");
    actions.appendChild(btn(tr("delete_vm"), "btn-small tp-danger", function () { remove({ kind: "vm", h: s.h, g: s.g, v: s.v }); changed(); }));
    box.appendChild(actions);
  }

  // ---- context menu and Delete key ----

  // menu is the open context menu: { el, rows (the buttons, a row per line: an action alone, or a GPU model and its
  // type chips), byKey (opened from the keyboard), refocus (finds what gets the focus back, the selection when unset) }.
  var menu = null;
  // kbMenuAt is when the keyboard last opened the menu. The ContextMenu key also sends a contextmenu event.
  var kbMenuAt = 0;
  var MENU_GAP = 8;

  function selValid(s) {
    if (!s || !node(s.h)) return false;
    if (s.kind === "node") return true;
    var gp = gpu(s.h, s.g);
    if (!gp) return false;
    return s.kind === "gpu" || (s.kind === "vm" && !!arr(gp.vms)[s.v]);
  }

  // selAt answers what a right click on n is about: the VM chip, else the GPU, else the node card.
  function selAt(n) {
    if (!n || !n.closest || !S.root.contains(n)) return null;
    var c = n.closest(".tp-vm");
    if (c && c.dataset.v !== undefined) return { kind: "vm", h: +c.dataset.h, g: +c.dataset.g, v: +c.dataset.v };
    c = n.closest(".tp-gpu");
    if (c && c.dataset.g !== undefined) return { kind: "gpu", h: +c.dataset.h, g: +c.dataset.g };
    c = n.closest(".tp-node");
    if (c && c.dataset.h !== undefined) return { kind: "node", h: +c.dataset.h };
    return null;
  }

  function selElement(s) {
    if (!s || !S.els.main) return null;
    if (s.kind === "node") return S.els.main.querySelector('.tp-node-head[data-h="' + s.h + '"]');
    if (s.kind === "gpu") return S.els.main.querySelector('.tp-gpu-head[data-h="' + s.h + '"][data-g="' + s.g + '"]');
    return S.els.main.querySelector('.tp-vm[data-h="' + s.h + '"][data-g="' + s.g + '"][data-v="' + s.v + '"]');
  }

  function focusSel() {
    var n = selElement(S.sel);
    if (n) n.focus({ preventScroll: true });
  }

  // gpuAddItems lists the GPU models node h takes, each with a chip per type it runs in. A click on the model adds
  // it in the type whose chip is marked default, a chip adds it in that type.
  function gpuAddItems(h) {
    return gpuChoices(S.topo, S.catalog, h).map(function (c) {
      var v = acceptGPU(S.topo, S.catalog, h, c.model);
      var name = shortModel(c.model);
      if (!v.ok) return { text: name, indent: true, tip: c.model, note: tr("r_" + v.reason, v.params), disabled: true, run: function () {} };
      return {
        text: name, indent: true, tip: tr("gpu_add_tip", { model: c.model, mode: modeLabel(c.def) }),
        run: function () { addGPU(h, c.model, c.def); changed(); },
        chips: c.modes.map(function (mode) {
          return {
            mode: mode, def: mode === c.def, text: modeLabel(mode), tip: tr("gpu_add_as", { model: name, mode: modeLabel(mode) }),
            run: function () { addGPU(h, c.model, mode); changed(); }
          };
        })
      };
    });
  }

  // gpuSwapItems lists the GPU models GPU (h, g) can change to, each with a chip per type it runs in. A click on the
  // model keeps the GPU's type when the model has it (the chip marked default), a chip changes to that type.
  // The GPU's own model is listed, marked and not clickable.
  function gpuSwapItems(h, g) {
    var n = node(h), gp = gpu(h, g), cur = gpuMode(n, gp);
    return arr(S.catalog && S.catalog.gpu_models).map(function (m) {
      var name = shortModel(m.name);
      var modes = arr(m.modes);
      var def = modes.indexOf(cur) >= 0 ? cur : newGPUMode(n, m);
      if (m.name === gp.model_name) return { text: name, indent: true, tip: m.name, note: tr("current_model"), disabled: true, run: function () {} };
      if (!def) return { text: name, indent: true, tip: m.name, note: tr("r_mode_model", { model: m.name }), disabled: true, run: function () {} };
      return {
        text: name, indent: true, tip: tr("gpu_change_tip", { model: m.name, mode: modeLabel(def) }),
        run: function () { changeModel(h, g, m.name, def); },
        chips: modes.map(function (mode) {
          return {
            mode: mode, def: mode === def, text: modeLabel(mode), tip: tr("gpu_change_as", { model: name, mode: modeLabel(mode) }),
            run: function () { changeModel(h, g, m.name, mode); }
          };
        })
      };
    });
  }

  // menuItems lists the entries of the menu for s. An entry is a label (text only), a separator (sep) or an action
  // (run) that may be disabled with a reason in note. An action with chips draws them after it on its line.
  function menuItems(s) {
    var items = [];
    var n = node(s.h);
    if (s.kind === "node") {
      items.push({ label: n.hostname || "?", title: true });
      items.push({ label: tr("node_mode_all") });
      var all = nodeModes(n);
      MODES.forEach(function (x) {
        var stay = arr(n.gpus).filter(function (gp) {
          return gp && gpuMode(n, gp) !== x && arr((modelOf(S.catalog, gp.model_name) || {}).modes).indexOf(x) < 0;
        }).length;
        items.push({
          text: modeLabel(x), indent: true, radio: true, checked: all.length === 1 && all[0] === x, mode: x,
          note: stay ? tr("node_mode_note", { n: stay }) : "",
          run: function () { changeNodeMode(s.h, x); }
        });
      });
      items.push({ sep: true });
      items.push({ label: tr("add_gpu") });
      items = items.concat(gpuAddItems(s.h));
      items.push({ sep: true });
      items.push({ text: tr("delete_node"), danger: true, run: function () { remove({ kind: "node", h: s.h }); changed(); } });
      return items;
    }
    var gp = gpu(s.h, s.g);
    if (s.kind === "gpu") {
      var mode = gpuMode(n, gp);
      items.push({ label: "GPU " + gp.index + " - " + shortModel(gp.model_name), title: true });
      var verdict = acceptVM(S.topo, S.catalog, { h: s.h, g: s.g }, { kind: "new-vm" });
      var reason = verdict.ok ? "" : tr("r_" + verdict.reason, verdict.params);
      items.push({
        text: tr("add_vm"), disabled: !verdict.ok, note: reason, tip: reason,
        run: function () { addVM(s.h, s.g, verdict); changed(); }
      });
      items.push({ sep: true });
      items.push({ label: tr("f_gpu_mode") });
      var m = modelOf(S.catalog, gp.model_name);
      var modes = arr(m && m.modes).slice();
      if (modes.indexOf(mode) < 0) modes.unshift(mode);
      modes.forEach(function (x) {
        items.push({
          text: modeLabel(x), indent: true, radio: true, checked: x === mode, mode: x,
          run: function () { if (x !== mode) changeMode(s.h, s.g, x); }
        });
      });
      items.push({ sep: true });
      items.push({ label: tr("change_gpu") });
      items = items.concat(gpuSwapItems(s.h, s.g));
      items.push({ sep: true });
      items.push({ text: tr("delete_gpu"), danger: true, run: function () { remove({ kind: "gpu", h: s.h, g: s.g }); changed(); } });
      return items;
    }
    var vm = arr(gp.vms)[s.v];
    items.push({ label: vm.name || "?", title: true });
    items.push({ text: tr("delete_vm"), danger: true, run: function () { remove({ kind: "vm", h: s.h, g: s.g, v: s.v }); changed(); } });
    return items;
  }

  // placeMenu opens the menu at the pointer and keeps it in the viewport: left of the pointer past the right edge,
  // above it past the bottom edge. above is where the menu ends when it goes up, the top of the button it opened
  // from; the pointer when unset.
  function placeMenu(box, x, y, above) {
    box.style.left = "0px";
    box.style.top = "0px";
    var w = box.offsetWidth, h = box.offsetHeight;
    var vw = document.documentElement.clientWidth, vh = document.documentElement.clientHeight;
    var left = x, top = y;
    if (left + w > vw - MENU_GAP) left = x - w;
    if (top + h > vh - MENU_GAP) top = (above === undefined ? y : above) - h;
    left = Math.max(MENU_GAP, Math.min(left, vw - MENU_GAP - w));
    top = Math.max(MENU_GAP, Math.min(top, vh - MENU_GAP - h));
    box.style.left = left + "px";
    box.style.top = top + "px";
  }

  function closeMenu(refocus) {
    if (!menu) return;
    var back = refocus && menu.refocus ? menu.refocus() : null;
    menu.el.remove();
    menu = null;
    if (back) back.focus({ preventScroll: true });
    else if (refocus) focusSel();
  }

  function runMenu(it) {
    var byKey = menu && menu.byKey;
    closeMenu(false);
    it.run();
    if (byKey) focusSel();
  }

  // menuKey moves the focus a line down or up with the arrows, to its first button, and along a line's chips with
  // left and right.
  function menuKey(e) {
    var rows = menu ? menu.rows : [];
    if (!rows.length) return;
    var r = -1, c = 0;
    rows.forEach(function (row, i) {
      var j = row.indexOf(document.activeElement);
      if (j >= 0) { r = i; c = j; }
    });
    switch (e.key) {
      case "ArrowDown": r = (r + 1) % rows.length; c = 0; break;
      case "ArrowUp": r = r <= 0 ? rows.length - 1 : r - 1; c = 0; break;
      case "ArrowRight":
      case "ArrowLeft":
        if (r < 0) return;
        c = Math.max(0, Math.min(rows[r].length - 1, c + (e.key === "ArrowRight" ? 1 : -1)));
        break;
      case "Home": r = 0; c = 0; break;
      case "End": r = rows.length - 1; c = 0; break;
      case "Escape":
      case "Tab":
        e.preventDefault();
        e.stopPropagation();
        closeMenu(true);
        return;
      case "Enter":
      case " ":
        e.preventDefault();
        e.stopPropagation();
        if (r >= 0) rows[r][c].click();
        return;
      default:
        return;
    }
    e.preventDefault();
    e.stopPropagation();
    rows[r][c].focus({ preventScroll: true });
  }

  function menuButton(it, cls) {
    var b = el("button", cls, null, { type: "button", tabindex: "-1", role: it.radio ? "menuitemradio" : "menuitem", title: it.tip || null });
    if (it.disabled) b.setAttribute("aria-disabled", "true");
    b.addEventListener("click", function (e) {
      e.preventDefault();
      e.stopPropagation();
      if (!it.disabled) runMenu(it);
    });
    b.addEventListener("pointermove", function () {
      if (document.activeElement !== b) b.focus({ preventScroll: true });
    });
    return b;
  }

  // openMenu opens the menu for s at (x, y). opt.list replaces the entries of menuItems, opt.above and opt.refocus
  // are as in placeMenu and menu.
  function openMenu(s, x, y, byKey, opt) {
    opt = opt || {};
    closeMenu(false);
    if (!selValid(s)) return;
    select(s);
    var list = opt.list || menuItems(s);
    var title = list.filter(function (it) { return it.title; })[0];
    var box = el("div", "tp-menu", null, { role: "menu", "aria-label": title ? title.label : "" });
    var rows = [];
    list.forEach(function (it) {
      if (it.sep) {
        box.appendChild(el("div", "tp-menu-sep", null, { role: "separator" }));
        return;
      }
      if (!it.run) {
        box.appendChild(el("div", "tp-menu-label" + (it.title ? " tp-menu-title" : ""), it.label, { role: "presentation" }));
        return;
      }
      var b = menuButton(it, "tp-menu-item" + (it.indent ? " tp-menu-indent" : "") + (it.danger ? " tp-menu-danger" : ""));
      if (it.radio) {
        b.setAttribute("aria-checked", String(!!it.checked));
        b.appendChild(el("span", "tp-menu-dot tp-mode-" + it.mode, null, { "aria-hidden": "true" }));
      }
      b.appendChild(el("span", "tp-menu-text", it.text));
      if (it.note) b.appendChild(el("small", "tp-menu-note", it.note));
      var row = [b];
      if (arr(it.chips).length) {
        var line = el("div", "tp-menu-row", null, { role: "group", "aria-label": it.text });
        line.appendChild(b);
        it.chips.forEach(function (c) {
          var cb = menuButton(c, "tp-menu-chip tp-mode-" + c.mode + (c.def ? " tp-chip-def" : ""));
          cb.setAttribute("aria-label", c.tip);
          cb.textContent = c.text;
          line.appendChild(cb);
          row.push(cb);
        });
        box.appendChild(line);
      } else {
        box.appendChild(b);
      }
      rows.push(row);
    });
    box.addEventListener("keydown", menuKey);
    box.addEventListener("contextmenu", function (e) { e.preventDefault(); });
    // Outside the glass panel, as the drag hint: its backdrop-filter would make it the containing block.
    document.body.appendChild(box);
    menu = { el: box, rows: rows, byKey: byKey, refocus: opt.refocus };
    placeMenu(box, x, y, opt.above);
    // The focus starts on the checked type when there is one, so the focus band and the check mark are on the same
    // line; otherwise on the first line that can be used.
    var heads = rows.map(function (r) { return r[0]; });
    var first = heads.filter(function (b) { return b.getAttribute("aria-checked") === "true"; })[0] ||
      heads.filter(function (b) { return b.getAttribute("aria-disabled") !== "true"; })[0] ||
      (rows[0] && rows[0][0]);
    if (first) first.focus({ preventScroll: true });
  }

  function textEntry(n) {
    return !!n && (n.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(n.tagName));
  }

  // visible tells whether the editor is on screen: app.js hides the Topology tab with the hidden attribute.
  function visible() {
    return !!S.root && S.root.getClientRects().length > 0;
  }

  function bindMenu(rootEl) {
    document.addEventListener("contextmenu", function (e) {
      if (!rootEl.contains(e.target)) return;
      if (Date.now() - kbMenuAt < 500) {
        e.preventDefault();
        return;
      }
      var s = S.view === "canvas" && S.topo ? selAt(e.target) : null;
      if (!s) {
        closeMenu(false);
        return;
      }
      e.preventDefault();
      openMenu(s, e.clientX, e.clientY, false);
    });
    rootEl.addEventListener("keydown", function (e) {
      if (e.key !== "ContextMenu" && !(e.shiftKey && e.key === "F10")) return;
      var t = e.target;
      if (!t.matches || !t.matches(".tp-node-head, .tp-gpu-head, .tp-vm")) return;
      var s = selAt(t);
      if (!s) return;
      e.preventDefault();
      kbMenuAt = Date.now();
      var r = t.getBoundingClientRect();
      openMenu(s, r.left, r.bottom, true, { above: r.top });
    });
    document.addEventListener("pointerdown", function (e) {
      if (menu && !menu.el.contains(e.target)) closeMenu(false);
    }, true);
    // A scroll of the page or of a box around the canvas moves what the menu points at. Other boxes do not.
    document.addEventListener("scroll", function (e) {
      if (!menu) return;
      var t = e.target;
      if (t === document || (t.contains && t.contains(rootEl))) closeMenu(false);
    }, true);
    window.addEventListener("resize", function () { closeMenu(false); });
    document.addEventListener("keydown", function (e) {
      if (menu) {
        if (e.key === "Escape") {
          e.preventDefault();
          closeMenu(true);
        }
        return;
      }
      if (e.key !== "Delete" || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      if (!visible() || !S.topo || S.view !== "canvas" || S.drag) return;
      var ae = document.activeElement;
      if (textEntry(ae) || (ae && ae.closest && ae.closest("dialog"))) return;
      var s = S.sel;
      if (!selValid(s)) return;
      e.preventDefault();
      remove(s);
      changed();
    });
  }

  // ---- mount ----

  function pane(cls, titleKey, openKey) {
    var p = el("aside", "tp-pane " + cls);
    var head = el("div", "tp-pane-head");
    var title = el("h2", "tp-pane-title", tr(titleKey));
    var toggle = btn(tr(titleKey), "btn-small tp-toggle", function () {
      S.open[openKey] = !S.open[openKey];
      p.classList.toggle("tp-open", S.open[openKey]);
      toggle.setAttribute("aria-expanded", String(S.open[openKey]));
    });
    toggle.setAttribute("aria-expanded", "false");
    head.appendChild(title);
    head.appendChild(toggle);
    p.appendChild(head);
    var body = el("div", "tp-pane-body");
    p.appendChild(body);
    p._title = title;
    p._toggle = toggle;
    p._key = titleKey;
    return p;
  }

  function relabelPanes() {
    [S.els.palette, S.els.props].forEach(function (p) {
      p._title.textContent = tr(p._key);
      p._toggle.textContent = tr(p._key);
    });
  }

  function mount(rootEl) {
    if (!rootEl || S.root) return;
    S.root = rootEl;
    rootEl.classList.add("tp");
    clear(rootEl);
    S.els.toolbar = el("div", "tp-toolbar");
    var body = el("div", "tp-body");
    S.els.palette = pane("tp-palette", "palette", "palette");
    S.els.paletteBody = S.els.palette.lastChild;
    S.els.main = el("div", "tp-main");
    S.els.props = pane("tp-props", "properties", "props");
    S.els.propsBody = S.els.props.lastChild;
    body.appendChild(S.els.palette);
    body.appendChild(S.els.main);
    body.appendChild(S.els.props);
    S.els.hint = el("div", "tp-drag-hint", null, { role: "status" });
    S.els.hint.hidden = true;
    rootEl.appendChild(S.els.toolbar);
    rootEl.appendChild(body);
    // Outside the glass panel: its backdrop-filter would make it the containing block of this fixed element.
    document.body.appendChild(S.els.hint);
    bindDrag(rootEl);
    bindMenu(rootEl);
    var g = gm();
    if (g && g.onLangChange) g.onLangChange(function () {
      relabelPanes();
      renderAll();
    });
    window.addEventListener("beforeunload", function (e) {
      if (dirty()) {
        e.preventDefault();
        e.returnValue = tr("leave_confirm");
      }
    });
    load();
  }

  root.GMRG_TOPOLOGY = { mount: mount };
})(typeof window !== "undefined" ? window : globalThis);
