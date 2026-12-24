// Which updates the hub shows: git installs (also at a fixed version) and archive installs whose
// GitHub repository is known from driver.json or the catalog.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Manager, githubUrl } from "../hub/src/manager.js";
import { _setCatalog } from "../hub/src/catalog.js";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pg-upd-"));
const metas = new Map();
const store = { dataDir, list: () => [...metas.values()], get: (id) => metas.get(id) || null, put: (m) => metas.set(m.id, { ...m }) };
const mgr = new Manager({ store, supervisor: {}, log: () => {} });
const tags = { "https://github.com/a/follows": "v2.0.0", "https://github.com/a/pinned": "v2.0.2", "https://github.com/a/self": "v1.6.5", "https://github.com/a/fromcat": "v3.0.0", "https://github.com/a/same": "v1.0.0" };
const asked = [];
mgr.installer.latest = async (src) => (asked.push(src.url), tags[src.url] || null);
let installed = null;
mgr.install = (req) => ((installed = req), { id: "job" });
_setCatalog({ cat_driver: "https://github.com/a/fromcat" });

metas.set("follows", { id: "follows", driverId: "follows", version: "1.0.0", source: { type: "git", url: "https://github.com/a/follows", ref: "v1.0.0", followLatest: true } });
metas.set("pinned", { id: "pinned", driverId: "samsungtv_driver", version: "1.5.2", source: { type: "git", url: "https://github.com/a/pinned", ref: "v1.5.2", followLatest: false } });
metas.set("self", { id: "self", driverId: "self_control", version: "1.6.5-dev1", homePage: "https://github.com/a/self", source: { type: "archive", filename: "x.tar.gz" } });
metas.set("cat", { id: "cat", driverId: "cat_driver", version: "2.0.0", homePage: "https://example.com", source: { type: "archive", filename: "y.tar.gz" } });
metas.set("same", { id: "same", driverId: "same", version: "1.0.0", homePage: "https://github.com/a/same/issues", source: { type: "archive", filename: "z.tar.gz" } });
metas.set("nowhere", { id: "nowhere", driverId: "nowhere", version: "1.0.0", source: { type: "archive", filename: "w.tar.gz" } });

await mgr.checkUpdates();
assert.equal(metas.get("follows").latest, "v2.0.0");
assert.equal(metas.get("pinned").latest, "v2.0.2", "an update for one installed at a fixed version wasn't shown");
assert.equal(metas.get("self").latest, "v1.6.5", "a release newer than the installed dev archive wasn't shown");
assert.equal(metas.get("self").latestFrom, "https://github.com/a/self");
assert.equal(metas.get("cat").latest, "v3.0.0", "the catalog's repository wasn't used");
assert.equal(metas.get("same").latest ?? null, null, "same version shown as an update");
assert.equal(metas.get("nowhere").latest ?? null, null);
console.log("  ✓ shown: following, fixed version, archive (home page / catalog); not: same version, unknown repository");

mgr.update("pinned");
assert.deepEqual(installed, { git: "https://github.com/a/pinned", ref: "v2.0.2" });
mgr.update("self");
assert.deepEqual(installed, { git: "https://github.com/a/self", ref: "v1.6.5" });
assert.throws(() => mgr.update("nowhere"), /upload the new archive/);
console.log("  ✓ Update installs the newer release (an archive install from its GitHub repository)");

assert.equal(githubUrl("https://github.com/JackJPowell/uc-intg-plex.git"), "https://github.com/JackJPowell/uc-intg-plex");
assert.equal(githubUrl("https://github.com/a/b/tree/main"), "https://github.com/a/b");
assert.equal(githubUrl("https://example.com/a/b"), null);
fs.rmSync(dataDir, { recursive: true, force: true });
console.log("updates-test: ok");
