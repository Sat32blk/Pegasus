// What the Bridge does on the remote for a move: list integrations, snapshot every place an
// integration's entities are used, put those references back, check them, install archives.
//
// Deleting an integration driver makes the remote remove every reference to its entities
// (activity entities, sequences, buttons, pages, macros, home screen). A move has to delete the
// installed copy to free its slot, so everything that refers to it is saved first and restored
// afterwards, and the result is checked against the saved copy.

const LIMIT = 100;

/** home_page and developer of installed integrations, per driver_id@version (kept across requests). */
const DETAILS = new Map();

export class RemoteOps {
  constructor(core, log = () => {}) {
    this.core = core;
    this.log = log;
  }

  /** All items of a paged list endpoint. */
  async all(path) {
    const out = [];
    for (let page = 1; page <= 50; page++) {
      const part = await this.core.get(`${path}${path.includes("?") ? "&" : "?"}limit=${LIMIT}&page=${page}`);
      const list = Array.isArray(part) ? part : [];
      out.push(...list);
      if (list.length < LIMIT) break;
    }
    return out;
  }

  async getOrNull(path) {
    try {
      return await this.core.get(path);
    } catch (e) {
      if (e.status === 404) return null;
      throw e;
    }
  }

  /** Installed integrations with their instance (for the hub's list). */
  async integrations() {
    const drivers = await this.all("/intg/drivers");
    const instances = await this.all("/intg/instances");
    // the list is a summary without home pages (firmware 2.x): read installed ones in full, once
    // per version (the details only change when the integration does)
    const full = new Map(
      await Promise.all(
        drivers
          .filter((d) => d.driver_type === "CUSTOM" && !d.home_page)
          .map(async (d) => {
            const key = `${d.driver_id}@${d.version}`;
            if (!DETAILS.has(key)) {
              const det = await this.driver(d.driver_id).catch(() => null);
              if (det) DETAILS.set(key, { home_page: det.home_page, developer: det.developer });
              return [d.driver_id, det];
            }
            return [d.driver_id, DETAILS.get(key)];
          })
      )
    );
    return drivers.map((d0) => {
      const d = { ...d0, ...(full.get(d0.driver_id) || {}) };
      const inst = instances.find((i) => i.driver_id === d.driver_id) || null;
      return {
        driver_id: d.driver_id,
        name: text(d.name) || d.driver_id,
        version: d.version || "",
        type: d.driver_type || "",
        state: d.driver_state || "",
        developer: d.developer?.name || (typeof d.developer === "string" ? d.developer : "") || d.developer_name || "",
        home_page: d.home_page || d.developer?.url || "",
        instance: inst ? { integration_id: inst.integration_id, name: text(inst.name), state: inst.device_state || "" } : null
      };
    });
  }

  async driver(id) {
    return this.getOrNull(`/intg/drivers/${enc(id)}`);
  }

  async instancesOf(driverId) {
    return (await this.all("/intg/instances")).filter((i) => i.driver_id === driverId);
  }

  /**
   * Everything that refers to the entities of one integration instance:
   * the instance itself, its configured entities (with names and icons), and the activities,
   * macros, home-screen pages and groups that use them (as the remote returns them).
   */
  async snapshot(instanceId) {
    const prefix = instanceId + ".";
    const uses = (o) => JSON.stringify(o).includes(prefix);
    const snap = { kind: "pegasis-move-snapshot", format: 1, created: new Date().toISOString(), instanceId };
    snap.instance = await this.getOrNull(`/intg/instances/${enc(instanceId)}`);
    // which entities are selected: asked from the instance (only works while the integration is
    // running), and also read from the remote's entity list (works always); merged in entityIdsOf()
    snap.configured = (await this.all(`/intg/instances/${enc(instanceId)}/entities?filter=CONFIGURED`).catch((e) => {
      snap.configuredError = e.message;
      return [];
    }))
      .map((e) => e.entity_id)
      .filter(Boolean);
    snap.entities = (await this.all("/entities"))
      .filter((e) => e.integration_id === instanceId || String(e.entity_id || "").startsWith(prefix))
      .map((e) => ({ entity_id: e.entity_id, name: e.name, icon: e.icon }));
    snap.activities = [];
    for (const a of await this.all("/activities")) {
      const full = (await this.getOrNull(`/activities/${enc(a.entity_id)}`)) || a;
      if (uses(full)) snap.activities.push(full);
    }
    snap.macros = [];
    for (const m of await this.all("/macros")) {
      const full = (await this.getOrNull(`/macros/${enc(m.entity_id)}`)) || m;
      if (uses(full)) snap.macros.push(full);
    }
    snap.profilePages = [];
    snap.profileGroups = [];
    const profiles = await this.core.get("/profiles").catch(() => []);
    for (const p of Array.isArray(profiles) ? profiles : profiles?.profiles || []) {
      const pid = p.profile_id || p.id;
      if (!pid) continue;
      for (const page of (await this.core.get(`/profiles/${enc(pid)}/pages`).catch(() => [])) || []) if (uses(page)) snap.profilePages.push({ profileId: pid, page });
      for (const group of (await this.core.get(`/profiles/${enc(pid)}/groups`).catch(() => [])) || []) if (uses(group)) snap.profileGroups.push({ profileId: pid, group });
    }
    // what the integration itself offers right now: entities still selected on the remote but not
    // offered (left over from an older version, or a device that's gone) may not come back after
    // the move; they're then left out instead of stopping it (they didn't work before either)
    if (snap.configured.length) {
      const offered = await this.all(`/intg/instances/${enc(instanceId)}/entities?filter=ALL&reload=true`).catch(() => null);
      if (Array.isArray(offered) && offered.length) {
        const have = new Set(offered.map((e) => String(e.entity_id || "")).map((x) => (x.startsWith(prefix) ? x.slice(prefix.length) : x)));
        snap.notOfferedBefore = entityIdsOf(snap).filter((x) => !have.has(x));
      }
    }
    snap.references = countRefs(snap, prefix);
    return snap;
  }

  /**
   * Puts the snapshot's references back. If the instance got a different ID, every reference is
   * rewritten from the old ID to the new one first. Only the parts that refer to the integration
   * are written. Returns a list of what was done.
   */
  /** The integration's own IDs of the entities an instance offers now (reloaded from it). */
  async offeredIds(instanceId) {
    const prefix = instanceId + ".";
    const list = await this.all(`/intg/instances/${enc(instanceId)}/entities?filter=ALL&reload=true`);
    return new Set(list.map((e) => String(e.entity_id || "")).map((x) => (x.startsWith(prefix) ? x.slice(prefix.length) : x)));
  }

  async restore(snapshot, newInstanceId = snapshot.instanceId) {
    const oldP = snapshot.instanceId + ".";
    const newP = newInstanceId + ".";
    const snap = oldP === newP ? snapshot : JSON.parse(JSON.stringify(snapshot).split(oldP).join(newP));
    const uses = (o) => JSON.stringify(o ?? null).includes(newP);
    const done = [];

    for (const e of snap.entities || []) {
      const cur = await this.getOrNull(`/entities/${enc(e.entity_id)}`);
      if (!cur) continue;
      const body = {};
      if (e.name && JSON.stringify(e.name) !== JSON.stringify(cur.name)) body.name = e.name;
      if (e.icon && e.icon !== cur.icon) body.icon = e.icon;
      if (Object.keys(body).length) {
        await this.core.patch(`/entities/${enc(e.entity_id)}`, body);
        done.push(`entity ${e.entity_id}: name/icon`);
      }
    }

    for (const a of snap.activities || []) {
      const id = a.entity_id;
      const o = a.options || {};
      const opts = {};
      if (o.included_entities) opts.entity_ids = o.included_entities.map((x) => x.entity_id).filter(Boolean);
      if (o.sequences && uses(o.sequences)) opts.sequences = o.sequences;
      if (o.touch_slider && uses(o.touch_slider)) opts.touch_slider = o.touch_slider;
      if (o.voice_assistant && uses(o.voice_assistant)) opts.voice_assistant = o.voice_assistant;
      if (Object.keys(opts).length) {
        await this.core.patch(`/activities/${enc(id)}`, { options: opts });
        done.push(`activity ${text(a.name) || id}: entities${opts.sequences ? ", sequences" : ""}`);
      }
      for (const m of o.button_mapping || []) {
        for (const press of ["short_press", "long_press"]) {
          if (m[press] && uses(m[press])) {
            await this.core.patch(`/activities/${enc(id)}/buttons/${enc(m.button)}`, { [press]: m[press] });
            done.push(`activity ${text(a.name) || id}: ${m.button} ${press.replace("_", " ")}`);
          }
        }
      }
      for (const page of o.user_interface?.pages || []) {
        if (!uses(page.items)) continue;
        try {
          await this.core.patch(`/activities/${enc(id)}/ui/pages/${enc(page.page_id)}`, { items: page.items });
        } catch (e) {
          if (e.status !== 404) throw e;
          await this.core.post(`/activities/${enc(id)}/ui/pages`, { name: page.name, grid: page.grid, items: page.items });
        }
        done.push(`activity ${text(a.name) || id}: page ${page.name || page.page_id}`);
      }
    }

    for (const m of snap.macros || []) {
      const o = m.options || {};
      const opts = {};
      if (o.included_entities) opts.entity_ids = o.included_entities.map((x) => x.entity_id).filter(Boolean);
      if (o.sequence) opts.sequence = o.sequence;
      await this.core.patch(`/macros/${enc(m.entity_id)}`, { options: opts });
      done.push(`macro ${text(m.name) || m.entity_id}`);
    }

    for (const { profileId, page } of snap.profilePages || []) {
      const items = (page.items || []).map((i) => (i.entity_id ? { entity_id: i.entity_id } : { group_id: i.group_id }));
      await this.core.patch(`/profiles/${enc(profileId)}/pages/${enc(page.page_id)}`, { items });
      done.push(`home page ${page.name || page.page_id}`);
    }
    for (const { profileId, group } of snap.profileGroups || []) {
      await this.core.patch(`/profiles/${enc(profileId)}/groups/${enc(group.group_id)}`, { entities: group.entities || [] });
      done.push(`home group ${group.name || group.group_id}`);
    }
    return done;
  }

  /** Compares the references now on the remote with the snapshot. Returns what is missing. */
  async verify(snapshot, newInstanceId = snapshot.instanceId) {
    const now = await this.snapshot(newInstanceId);
    const want = snapshot.instanceId === newInstanceId ? snapshot.references : JSON.parse(JSON.stringify(snapshot.references).split(snapshot.instanceId + ".").join(newInstanceId + "."));
    const missing = [];
    for (const [where, n] of Object.entries(want)) {
      const have = now.references[where] || 0;
      if (have < n) missing.push(`${where}: ${n - have} of ${n} missing`);
    }
    return { ok: missing.length === 0, missing, references: now.references };
  }

  /** Creates the instance of a (re)registered driver and selects its entities again. */
  async recreateInstance(driverId, snapshot) {
    let inst = (await this.instancesOf(driverId))[0];
    if (!inst) {
      const body = {};
      if (snapshot.instance?.name) body.name = snapshot.instance.name;
      if (snapshot.instance?.icon) body.icon = snapshot.instance.icon;
      inst = await this.core.post(`/intg/drivers/${enc(driverId)}`, body);
      if (!inst?.integration_id) inst = (await this.instancesOf(driverId))[0];
    }
    if (!inst?.integration_id) throw new Error(`the remote did not create an instance for ${driverId}`);
    const ids = entityIdsOf(snapshot);
    const skipped = ids.length ? await this.configureEntities(inst.integration_id, snapshot.instanceId, ids, { optional: snapshot.notOfferedBefore || [] }) : [];
    return { id: inst.integration_id, skipped };
  }

  /** The integration's own IDs of the entities the remote has configured for an instance. */
  async configuredOf(instanceId) {
    return (await this.all(`/intg/instances/${enc(instanceId)}/entities?filter=CONFIGURED`)).map((e) => e.entity_id);
  }

  /**
   * Selects the entities again on a (new) instance and checks the remote really took them.
   * POST /intg/instances/{id}/entities takes the integration's own entity IDs and silently ignores
   * ones it doesn't know yet; it only knows them after asking the driver (reload=true), which only
   * works once the instance is connected. So: wait for it, reload, select, check; stop with a clear
   * error before anything else changes. Returns the optional entities it couldn't select.
   */
  async configureEntities(instanceId, oldInstanceId, ids, { tries = 30, wait = 2000, optional = [], startupMs = 300000 } = {}) {
    const want = ids.map((x) => (x.startsWith(oldInstanceId + ".") ? x.slice(oldInstanceId.length + 1) : x));
    const opt = new Set(optional);
    let missing = want;
    let offered = null;
    let lastError = "";
    // tries x wait (a minute) is the usual limit. An integration that is still starting (not
    // active yet) or still adding entities gets longer, up to startupMs: some check every setting
    // of their device before they answer, 3 s each when it doesn't respond (Sony ADCP: minutes).
    const began = Date.now();
    let grewAt = began;
    let size = -1;
    for (let i = 0; ; i++) {
      try {
        offered = new Set((await this.all(`/intg/instances/${enc(instanceId)}/entities?filter=ALL&reload=true`)).map((e) => e.entity_id));
        if (offered.size > size) {
          if (size >= 0) grewAt = Date.now();
          size = offered.size;
        }
        const toAdd = missing.filter((x) => offered.has(x));
        if (toAdd.length) await this.core.post(`/intg/instances/${enc(instanceId)}/entities`, toAdd);
        const have = new Set(await this.configuredOf(instanceId));
        missing = want.filter((x) => !have.has(x));
        // done when every entity that worked before is back (ones not offered before are a bonus)
        if (!missing.some((x) => !opt.has(x))) return missing;
        lastError = "";
      } catch (e) {
        lastError = e.message; // e.g. "Integration is not active" while it is still connecting
      }
      const spent = Date.now() - began;
      const starting = !offered || Date.now() - grewAt < 15000;
      if (i + 1 >= tries && !(starting && spent < startupMs)) break;
      await new Promise((r) => setTimeout(r, wait));
    }
    const notOffered = offered ? missing.filter((x) => !offered.has(x)) : missing;
    const why = !offered
      ? `the integration never became active on the remote (${lastError || "no answer"})`
      : notOffered.length
        ? `the integration does not offer ${notOffered.length === missing.length ? "them" : notOffered.join(", ")}; is the device on and reachable from the hub?`
        : "the remote did not accept them";
    const err = new Error(`could not select ${missing.length} of ${want.length} entities (${missing.join(", ")}): ${why}`);
    err.missing = missing;
    throw err;
  }

  async deleteDriver(id) {
    try {
      await this.core.delete(`/intg/drivers/${enc(id)}`);
    } catch (e) {
      if (e.status !== 404) throw e;
    }
  }

  /** Installs a custom-integration archive (update=true replaces an installed one, keeping its config files). */
  async install(archive, filename, { update = false } = {}) {
    return this.core.upload(`/intg/install${update ? "?update=true" : ""}`, archive, filename);
  }
}

/**
 * The integration's own IDs of every entity a snapshot needs selected: the ones the instance said
 * were selected, the ones in the remote's entity list, and every one the saved activities, macros
 * and pages refer to (so even a snapshot taken while the integration was down is complete).
 */
export function entityIdsOf(snap) {
  const prefix = snap.instanceId + ".";
  const own = (x) => (String(x).startsWith(prefix) ? String(x).slice(prefix.length) : String(x));
  const ids = new Set((snap.configured || []).map(own));
  for (const e of snap.entities || []) if (e?.entity_id) ids.add(own(e.entity_id));
  const text = JSON.stringify({ a: snap.activities, m: snap.macros, p: snap.profilePages, g: snap.profileGroups });
  const re = new RegExp(`"${prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^"]+)"`, "g");
  for (const m of text.matchAll(re)) ids.add(m[1]);
  return [...ids].filter(Boolean);
}

/**
 * Entities of OTHER integrations (and the remote's own) that the saved places refer to: an
 * activity is written back whole, so the remote checks these too and refuses the lot if one of
 * them no longer exists (a sequence step for an integration that was removed since).
 */
export function foreignIdsOf(snap) {
  const prefix = snap.instanceId + ".";
  const ids = new Set();
  const walk = (o, key) => {
    if (typeof o === "string") {
      if ((key === "entity_id" || key === "entities" || key === "entity_ids") && !o.startsWith(prefix)) ids.add(o);
      return;
    }
    if (Array.isArray(o)) return o.forEach((v) => walk(v, key));
    if (o && typeof o === "object") for (const [k, v] of Object.entries(o)) walk(v, k);
  };
  walk({ a: snap.activities, m: snap.macros, p: snap.profilePages, g: snap.profileGroups });
  for (const a of snap.activities || []) ids.delete(a.entity_id); // the activities themselves
  for (const m of snap.macros || []) ids.delete(m.entity_id);
  return [...ids].filter((x) => x.split(".").length >= 3);
}

/**
 * A copy of a snapshot without some entities (the integration's own IDs): they are not selected
 * again, and every place that used them is written back without them. References are counted
 * again, so the check after the restore expects exactly what is left.
 */
export function leaveOut(snap, ids, why = "left out", { foreign = false } = {}) {
  const prefix = snap.instanceId + ".";
  // foreign: full IDs of other integrations' entities (a step for an integration that's gone)
  const drop = new Set(ids.map((x) => (foreign || String(x).startsWith(prefix) ? String(x) : prefix + x)));
  const own = foreign ? [...drop] : [...drop].map((x) => x.slice(prefix.length));
  const isGone = (v) => typeof v === "string" && drop.has(v);
  const refersGone = (v) => isGone(v) || (v && typeof v === "object" && !Array.isArray(v) && isGone(v.entity_id));
  const clean = (o) => {
    // in a list, an item goes when it is a reference to a dropped entity or names one directly (a
    // sequence step or button press calling it); bigger items (pages, groups) stay, cleaned inside
    const direct = (v) => refersGone(v) || (v && typeof v === "object" && !Array.isArray(v) && Object.values(v).some(refersGone));
    if (Array.isArray(o)) return o.filter((v) => !direct(v)).map(clean);
    if (!o || typeof o !== "object") return o;
    const out = {};
    for (const [k, v] of Object.entries(o)) {
      if (k === "entity_id" ? false : refersGone(v)) continue;
      out[k] = clean(v);
    }
    return out;
  };
  const out = { ...snap };
  out.configured = (snap.configured || []).filter((x) => !drop.has(x) && !drop.has(prefix + x));
  out.entities = (snap.entities || []).filter((e) => !drop.has(e.entity_id));
  for (const k of ["activities", "macros", "profilePages", "profileGroups"]) out[k] = clean(snap[k] || []);
  out.leftOut = [...new Set([...(snap.leftOut || []), ...own.map((id) => ({ id, why }))].map((x) => JSON.stringify(x)))].map((x) => JSON.parse(x));
  out.references = countRefs(out, prefix);
  return out;
}

/** Number of references to the instance in each part of a snapshot (used to check a restore). */
export function countRefs(snap, prefix) {
  const n = (o) => JSON.stringify(o ?? null).split(prefix).length - 1;
  const out = {};
  for (const a of snap.activities || []) out[`activity ${a.entity_id}`] = n(a.options);
  for (const m of snap.macros || []) out[`macro ${m.entity_id}`] = n(m.options);
  for (const { profileId, page } of snap.profilePages || []) out[`home page ${profileId}/${page.page_id}`] = n(page.items);
  for (const { profileId, group } of snap.profileGroups || []) out[`home group ${profileId}/${group.group_id}`] = n(group.entities);
  out.entities = entityIdsOf(snap).length;
  return out;
}

const enc = encodeURIComponent;
const text = (v) => (typeof v === "string" ? v : v?.en || (v && Object.values(v)[0]) || "");
