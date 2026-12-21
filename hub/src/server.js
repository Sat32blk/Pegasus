// Pegasus Hub: hosts Unfolded Circle integration drivers in a container and serves them to the
// Pegasus Bridge on the remote over one fast multiplexed link.
//
//   http://<host>:9600/          management page
//   http://<host>:9600/api/...   REST API used by the page
//   ws://<host>:9600/link        the link (Bridge connects here)

import "./env.js"; // PEGASIS_* settings from before the rename
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { Store } from "./store.js";
import { Supervisor } from "./supervisor.js";
import { Manager } from "./manager.js";
import { LinkServer } from "./linkserver.js";
import { BatteryStore, summarize } from "./battery.js";
import { registerMoveHandlers } from "./moves.js";
import { publicAddress } from "./linkserver.js";
import { WebPages } from "./webpages.js";
import { NetUsage } from "./netusage.js";
import { estimateSavings, mergeModel, defaultModel } from "./batterymodel.js";
import { buildHubInfo } from "./hubinfo.js";
import { InstallError } from "./installer.js";
import { hostArch, readJson, writeJson } from "./util.js";
import { Resources, batteryComparison } from "./resources.js";
import { Artwork } from "./artwork.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
// PEGASUS_VERSION is set by the image build (release tag, or dev-<commit> for main-branch builds)
const VERSION = process.env.PEGASUS_VERSION || readJson(path.join(HERE, "..", "package.json"), {}).version || "0.0.0";
const PORT = Number(process.env.PEGASUS_PORT || 9600);
const DATA = process.env.PEGASUS_DATA || "/data";
const PASSWORD = process.env.PEGASUS_PASSWORD || "";
const UPDATE_CHECK_MS = 6 * 3600 * 1000;

const log = (...a) => console.log(new Date().toISOString(), "[hub]", ...a);

export async function startHub({ port = PORT, dataDir = DATA, password = PASSWORD, quiet = false, moveSources, fetchRemoteStatus } = {}) {
  const say = quiet ? () => {} : log;
  const store = new Store(dataDir);
  // what an integration can learn about running on the hub (see DEVELOPERS.md): environment at
  // start, a file kept up to date, and GET /api/hubinfo from the hub's own machine
  const infoFile = path.join(dataDir, "hubinfo.json");
  let link = null;
  let serverRef = null;
  const hubInfo = () => buildHubInfo({ version: VERSION, port: serverRef?.address()?.port || port, remotes: link ? link.status() : [], battery });
  const sup = new Supervisor({
    store,
    log: say,
    extraEnv: (id) => {
      const info = hubInfo();
      const r = info.remotes[0];
      const host = link?.hubHost() || null;
      const meta = store.get(id) || {};
      // Integration Manager 3.4+ adds a web view entity: a page the remote opens at an address the
      // manager works out for itself, which on the hub comes out as 127.0.0.1 (the remote itself).
      // Point it at the hub, unless the integration's own settings say otherwise.
      const webview = host && meta.driverId === "intg_manager_driver" && !meta.env?.UC_INTG_MANAGER_WEBVIEW_URL ? { UC_INTG_MANAGER_WEBVIEW_URL: `http://${host.includes(":") ? `[${host}]` : host}:${Number(meta.env?.UC_INTG_MANAGER_HTTP_PORT) || 9999}/manager/remote` } : {};
      return {
        ...webview,
        PEGASUS_HUB: "1",
        PEGASUS_HUB_VERSION: String(VERSION),
        PEGASUS_HUB_INFO: infoFile,
        PEGASUS_HUB_API: `http://127.0.0.1:${info.port}/api/hubinfo`,
        PEGASUS_LIMITS: "relaxed",
        PEGASUS_CPU_CORES: String(info.host.cores),
        PEGASUS_MEM_MB: String(info.host.memTotalMB),
        ...(r?.address ? { PEGASUS_REMOTE_ADDRESS: r.address } : {}),
        ...(host ? { PEGASUS_HUB_ADDRESS: host } : {})
      };
    }
  });
  const scrubbed = sup.scrubLogs();
  if (scrubbed) say(`masked API keys, passwords and tokens in ${scrubbed} older log file(s)`);
  const mgr = new Manager({ store, supervisor: sup, log: say });
  const battery = new BatteryStore(dataDir);
  const artwork = new Artwork({ store, log: say });
  link = new LinkServer({ store, supervisor: sup, version: VERSION, log: say, battery, artwork });

  registerMoveHandlers({ link, store, sup, mgr, log: say, sources: moveSources });
  const webPages = new WebPages({ sup, store });
  const netUsage = new NetUsage({ sup, store, remoteAddresses: () => (link ? link.status().map((r) => r.address).filter(Boolean) : []) });
  const writeInfo = () => {
    try {
      writeJson(infoFile, hubInfo());
    } catch {
      /* the page still works */
    }
  };
  const infoTimer = setInterval(writeInfo, 60000);
  infoTimer.unref?.();
  setTimeout(writeInfo, 2000).unref?.();
  let pageSeenAt = 0; // last request from the hub page (or a tool using its API)
  const resources = new Resources({ sup, store, remotes: () => link.status(), watching: () => Date.now() - pageSeenAt < 3 * 60000, ...(fetchRemoteStatus ? { fetchStatus: fetchRemoteStatus } : {}) });

  // One copy of each remote's integration list for every open page. Reading it costs the remote
  // work and Wi-Fi time, so: at most once a minute (every 4 s while a move runs), never while
  // the remote sleeps, and with the last hash so an unchanged list isn't sent again.
  const lists = new Map(); // remote -> { at, list, hash, pending }
  async function remoteList(remote, fresh) {
    const st = link.status().find((r) => r.remote === remote);
    if (!st) throw new InstallError(`${remote} is not linked`);
    const c = lists.get(remote) || {};
    const moving = Object.values(st.moves || {}).some((mv) => mv.status === "running");
    const ttl = moving ? 4000 : 60000;
    if (c.list && (st.standby || (!fresh && Date.now() - c.at < ttl))) return c.list;
    if (c.pending) return c.pending;
    c.pending = (async () => {
      try {
        const r = await link.call(remote, "remote.integrations", { hash: c.hash || "" }, 30000);
        if (Array.isArray(r)) Object.assign(c, { list: r, hash: null }); // Bridge before 0.3.7
        else if (!r.same) Object.assign(c, { list: r.list, hash: r.hash });
        c.at = Date.now();
        lists.set(remote, c);
        return c.list;
      } finally {
        c.pending = null;
      }
    })();
    lists.set(remote, c);
    return c.pending;
  }
  // a move, a catalog change or a new registration makes the next read fetch again
  const listStale = (remote) => { const c = lists.get(remote); if (c) c.at = 0; };
  link.onRemoteChange = listStale;

  /** The hub's address on the home network, as the remotes reach it. */
  function lanAddress() {
    // best: the address a linked remote actually connected to
    for (const l of link.links) {
      const a = String(l.ws?._socket?.localAddress || "").replace(/^::ffff:/, "");
      if (l.ready && a && !a.startsWith("127.")) return a;
    }
    const nets = os.networkInterfaces();
    const cands = [];
    for (const [name, list] of Object.entries(nets)) {
      if (/^(docker|veth|br-|hassio|lo)/.test(name)) continue;
      for (const n of list || []) if (n.family === "IPv4" && !n.internal) cands.push(n.address);
    }
    // 172.16-31 is usually a Docker network, not the LAN
    return cands.find((a) => /^(192\.168|10\.)/.test(a)) || cands.find((a) => !/^172\.(1[6-9]|2\d|3[01])\./.test(a)) || cands[0] || null;
  }

  /**
   * The hub address to type into the Bridge: PEGASUS_ADDRESS when set; else what a linked Bridge
   * dialed; else the address this page was opened at (right even in a Docker bridge network with
   * the port published under another number); else a guess from the network interfaces.
   */
  function pairingAddress(req) {
    const split = (hp) => {
      const m = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(hp || "");
      return m ? { address: m[1].replace(/^\[|\]$/g, ""), port: Number(m[2] || 80) } : null;
    };
    const fixed = publicAddress();
    if (fixed) return { ...split(fixed), source: "PEGASUS_ADDRESS" };
    for (const l of link.links) if (l.ready && l.host && !/^(127\.|localhost|\[::1\])/i.test(l.host)) return { ...split(l.host), source: "link" };
    const host = String(req.headers["x-forwarded-host"] ? "" : req.headers.host || "");
    const fromPage = split(host);
    // opened on the server itself (localhost) or through a proxy: guess instead
    if (fromPage && !/^(127\.|localhost$|::1$)/i.test(fromPage.address) && !req.headers["x-forwarded-for"]) return { ...fromPage, source: "page" };
    const guess = lanAddress();
    return { address: guess, port: server.address().port, source: "guess", dockerBridge: /^172\.(1[6-9]|2\d|3[01])\./.test(guess || "") };
  }

  /**
   * Estimated battery saving for one remote: what the integrations on the hub would cost it if
   * they ran on it (batterymodel.js), from the last day's measurements on the hub.
   */
  function batteryEstimate(remote) {
    const now = Date.now();
    const snap = resources.snapshot();
    const net = link.net.snapshot({}, {});
    const netById = new Map((net?.integrations || []).map((x) => [x.id, x]));
    const st = link.status().find((r) => r.remote === remote) || null;
    const shown = (m) => link.shownAs(m.id).some((x) => x.remote === remote && x.id);
    const rows = store.list().filter((m) => shown(m) || !st).map((m) => {
      const hist = snap.integrations.find((x) => x.id === m.id)?.history || [];
      const cpu = hist.length ? hist.reduce((a, x) => a + (x.cpu || 0), 0) / hist.length : sup.usage(m.id)?.cpu || 0;
      const dev = netUsage.rate(m.id);
      const n = netById.get(m.id);
      const nSec = n ? Math.max(60, (now - (n.since || now)) / 1000) : null;
      const shaped = n ? Object.values(n.shaped || {}).reduce((a, v) => a + v, 0) : 0;
      return {
        id: m.id,
        name: m.name,
        cpu,
        memMB: sup.usage(m.id)?.memMB ?? null,
        netBytesPerSec: dev ? dev.bytesPerSec : null,
        sendsPerSec: dev ? dev.packetsPerSec : null,
        remoteApiBytesPerSec: dev ? dev.remoteBytesPerSec : 0,
        remoteApiPacketsPerSec: dev ? dev.remotePacketsPerSec : 0,
        linkBytesPerSec: n ? (n.totals.bytesIn + n.totals.bytesOut) / nSec : 0,
        linkMsgsPerSec: n ? Math.max(0, n.totals.msgsIn + n.totals.msgsOut - shaped) / nSec : 0
      };
    });
    const samples = battery.samples(remote);
    const all = summarize(samples, { from: now - 30 * 864e5 });
    const hrs = (all.hours.awake || 0) + (all.hours.asleep || 0);
    const rem = snap.remotes.find((x) => x.remote === remote)?.last || {};
    return {
      remote,
      at: now,
      networkMeasured: netUsage.available !== false,
      ...estimateSavings(
        rows,
        {
          awakeShare: hrs >= 24 ? all.hours.awake / hrs : null,
          drainPerDay: all.drainPerHour.overall != null ? all.drainPerHour.overall * 24 : null,
          memTotalMB: rem.memTotalMB ?? null,
          memUsedMB: rem.memUsedMB ?? null
        },
        st?.bridgeCpu != null ? { cpu: st.bridgeCpu } : null,
        mergeModel(store.hub.batteryModel, hostArch())
      )
    };
  }

  /** When this remote's first integration finished moving to the hub (kept on the hub). */
  function firstMoveAt(remote) {
    const st = link.status().find((r) => r.remote === remote);
    const seen = Object.values(st?.moves || {}).filter((m) => m.dir === "toHub" && m.status === "done" && m.started).map((m) => m.started);
    store.hub.firstMoveAt ||= {};
    const known = store.hub.firstMoveAt[remote];
    const earliest = Math.min(known || Infinity, ...seen);
    if (isFinite(earliest) && earliest !== known) {
      store.hub.firstMoveAt[remote] = earliest;
      store.saveHub();
    }
    return isFinite(earliest) ? earliest : null;
  }

  sup.on("change", (id, state) => {
    if (state === "crashed" || state === "stopped") link.dropDriver(id);
    link.catalogChanged();
  });
  mgr.on("changed", () => link.catalogChanged());

  const page = () => fs.readFileSync(path.join(HERE, "web", "index.html"));

  const server = (serverRef = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://x");
      // artwork links are signed: the remote fetches them without the page password
      if (req.method === "GET" && url.pathname.startsWith("/img/")) return await artwork.serve(req, res, url.pathname.slice(5).split("/"));
      // integrations on this machine may read the hub's info without the page password
      const fromHere = /^(127\.|::1$|::ffff:127\.)/.test(req.socket.remoteAddress || "") && !req.headers["x-forwarded-for"];
      if (req.method === "GET" && url.pathname === "/api/hubinfo") {
        if (!fromHere && password && !authOk(req, password)) return send(res, 401, { error: "login required" });
        return send(res, 200, hubInfo());
      }
      if (password && !authOk(req, password)) {
        res.writeHead(401, { "WWW-Authenticate": 'Basic realm="Pegasus Hub"' });
        return res.end("Login required");
      }
      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        return res.end(page());
      }
      if (url.pathname.startsWith("/api/")) {
        pageSeenAt = Date.now();
        return await api(req, res, url);
      }
      send(res, 404, { error: "not found" });
    } catch (e) {
      send(res, e instanceof InstallError ? 400 : 500, { error: e.message });
    }
  }));

  async function api(req, res, url) {
    const p = url.pathname.slice(4).split("/").filter(Boolean).map(decodeURIComponent);
    const m = req.method;

    if (m === "GET" && p[0] === "status") {
      return send(res, 200, {
        version: VERSION,
        arch: hostArch(),
        pairing: { token: store.hub.token, ...pairingAddress(req) },
        remotes: link.status(),
        hubMemMB: Math.round(process.memoryUsage().rss / 1048576),
        integrations: store.list().length
      });
    }
    if (m === "GET" && p[0] === "network") {
      const live = Object.fromEntries(link.status().map((r) => [r.remote, r]));
      const names = Object.fromEntries(store.list().map((x) => [x.id, x.name]));
      const snap = link.net.snapshot(live, names);
      if (url.searchParams.get("brief") === "1") for (const r of snap.remotes) delete r.history;
      return send(res, 200, snap);
    }
    // ?brief=1: without the per-minute histories (for tools that poll)
    if (m === "GET" && p[0] === "resources") {
      const r = resources.snapshot();
      if (url.searchParams.get("brief") === "1") {
        delete r.host.history;
        delete r.hub.history;
        for (const x of [...r.integrations, ...r.remotes]) delete x.history;
      }
      return send(res, 200, r);
    }
    if (p[0] === "artwork") {
      if (m === "GET" && !p[1]) return send(res, 200, artwork.summary());
      if (m === "PATCH" && !p[1]) {
        const before = JSON.stringify(artwork.settings);
        artwork.setSettings(JSON.parse((await readBody(req, 4096)).toString() || "{}"));
        if (JSON.stringify(artwork.settings) !== before) artwork.clearCache();
        return send(res, 200, artwork.summary());
      }
      if (m === "POST" && p[1] === "clear") {
        artwork.clearCache();
        return send(res, 200, artwork.summary());
      }
    }
    if (m === "GET" && p[0] === "remotes" && p[1] && p[2] === "battery" && p[3] === "estimate") {
      return send(res, 200, batteryEstimate(p[1]));
    }
    if (p[0] === "battery" && p[1] === "model") {
      if (m === "PATCH") {
        const b = JSON.parse((await readBody(req, 8 * 1024)).toString() || "{}");
        store.hub.batteryModel = b.reset ? {} : { ...(store.hub.batteryModel || {}), ...b };
        store.saveHub();
      }
      if (m === "GET" || m === "PATCH") return send(res, 200, { model: mergeModel(store.hub.batteryModel, hostArch()), defaults: defaultModel(hostArch()) });
    }
    if (m === "GET" && p[0] === "remotes" && p[1] && p[2] === "battery" && p[3] === "compare") {
      const split = Number(url.searchParams.get("split")) || firstMoveAt(p[1]);
      return send(res, 200, batteryComparison(summarize, battery.samples(p[1]), split));
    }
    if (m === "GET" && p[0] === "remotes" && p[1] && p[2] === "battery") {
      const days = Math.min(90, Math.max(1, Number(url.searchParams.get("days")) || 7));
      const all = battery.samples(p[1]);
      const now = Date.now();
      const from = now - days * 24 * 3600 * 1000;
      return send(res, 200, {
        days,
        samples: all.filter((x) => x.t >= from),
        summary: summarize(all, { from }),
        previous: summarize(all, { from: from - days * 24 * 3600 * 1000, to: from })
      });
    }
    if (p[0] === "remotes" && p[1] && p[2] === "integrations" && m === "GET") {
      return send(res, 200, await remoteList(p[1], url.searchParams.get("fresh") === "1"));
    }
    if (p[0] === "remotes" && p[1] && p[2] === "move" && m === "POST") {
      const b = JSON.parse((await readBody(req, 16 * 1024)).toString() || "{}");
      const driverId = String(b.driverId || "");
      if (!driverId) throw new InstallError("driverId missing");
      const method = b.retry ? "move.retry" : b.to === "remote" ? "move.toRemote" : "move.toHub";
      const leaveOut = Array.isArray(b.leaveOut) ? b.leaveOut.map(String).slice(0, 200) : undefined;
      return send(res, 202, await link.call(p[1], method, { driverId, keepSlot: !!b.keepSlot, ...(leaveOut ? { leaveOut } : {}) }, 30000));
    }
    if (m === "GET" && p[0] === "remotes" && p[1] && p[2] === "log") {
      const lines = link.bridgeLog(p[1]);
      return lines ? send(res, 200, { lines }) : send(res, 404, { error: "that remote is not linked" });
    }
    if (m === "POST" && p[0] === "pairing" && p[1] === "regenerate") {
      const token = store.regenerateToken();
      link.disconnectAll(4003, "pairing code changed"); // bridges must re-pair
      return send(res, 200, { token });
    }
    if (p[0] === "jobs" && p[1] && m === "GET") {
      const j = mgr.jobInfo(p[1]);
      return j ? send(res, 200, j) : send(res, 404, { error: "no such job" });
    }
    if (p[0] === "integrations") {
      if (!p[1] && m === "GET") return send(res, 200, store.list().map((meta) => view(meta)));
      if (!p[1] && m === "POST") {
        const body = await readBody(req, 64 * 1024);
        const b = JSON.parse(body.toString() || "{}");
        if (b.local && process.env.PEGASUS_ALLOW_LOCAL !== "1") throw new InstallError("Installing from a local folder is disabled");
        const job = mgr.install({ git: b.url, ref: b.ref, local: b.local });
        return send(res, 202, { job: job.id });
      }
      if (p[1] === "upload" && m === "POST") {
        const buf = await readBody(req, 300 * 1024 * 1024);
        const job = mgr.install({ archive: buf, filename: url.searchParams.get("name") || "upload.tar.gz" });
        return send(res, 202, { job: job.id });
      }
      if (p[1] === "check-updates" && m === "POST") {
        await mgr.checkUpdates();
        return send(res, 200, store.list().map((meta) => view(meta)));
      }
      const id = p[1];
      const meta = store.get(id);
      if (!meta) return send(res, 404, { error: "unknown integration" });
      if (!p[2] && m === "GET") return send(res, 200, view(meta));
      if (!p[2] && m === "PATCH") {
        const b = JSON.parse((await readBody(req, 64 * 1024)).toString() || "{}");
        const updated = await mgr.setOptions(id, b);
        return send(res, 200, view(updated));
      }
      if (!p[2] && m === "DELETE") {
        link.dropDriver(id);
        await mgr.remove(id);
        link.net.forget(id);
        resources.forget(id);
        return send(res, 200, { removed: id });
      }
      if (p[2] === "logs" && m === "GET") return send(res, 200, { lines: sup.logs(id) });
      if (m === "POST" && p[2] === "start") {
        await sup.start(id);
        return send(res, 200, view(meta));
      }
      if (m === "POST" && p[2] === "stop") {
        await sup.stop(id);
        return send(res, 200, view(meta));
      }
      if (m === "POST" && p[2] === "restart") {
        link.dropDriver(id);
        await sup.restart(id);
        return send(res, 200, view(meta));
      }
      if (m === "POST" && p[2] === "update") {
        const job = mgr.update(id);
        return send(res, 202, { job: job.id });
      }
    }
    send(res, 404, { error: "not found" });
  }

  function view(meta) {
    return { ...meta, status: sup.info(meta.id), usage: sup.usage(meta.id), shownAs: link.shownAs(meta.id), pages: webPages.of(meta.id) };
  }

  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url, "http://x");
    if (url.pathname === "/link") return link.handleUpgrade(req, socket, head);
    socket.destroy();
  });

  await new Promise((r) => server.listen(port, "0.0.0.0", r));
  say(`Pegasus Hub ${VERSION} on port ${server.address().port} (${hostArch()}), data in ${dataDir}`);
  say(`pairing code: ${store.hub.token}`);

  for (const meta of store.list()) if (meta.autostart) sup.start(meta.id).catch((e) => say(`start ${meta.id}: ${e.message}`));

  const updTimer = setInterval(() => mgr.checkUpdates().catch(() => {}), UPDATE_CHECK_MS);
  setTimeout(() => mgr.checkUpdates().catch(() => {}), 30000).unref();
  updTimer.unref();

  const stop = async () => {
    clearInterval(updTimer);
    resources.close();
    webPages.close();
    netUsage.close();
    clearInterval(infoTimer);
    link.close();
    await sup.stopAll();
    await new Promise((r) => server.close(r));
  };
  return { server, store, sup, mgr, link, resources, battery, artwork, port: server.address().port, stop };
}

function send(res, code, obj) {
  if (res.headersSent) return;
  res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(obj));
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let n = 0;
    req.on("data", (c) => {
      n += c.length;
      if (n > limit) {
        reject(new InstallError("Upload too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function authOk(req, password) {
  const h = req.headers.authorization || "";
  if (!h.startsWith("Basic ")) return false;
  const pass = Buffer.from(h.slice(6), "base64").toString().split(":").slice(1).join(":");
  const a = crypto.createHash("sha256").update(pass).digest();
  const b = crypto.createHash("sha256").update(password).digest();
  return crypto.timingSafeEqual(a, b);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const hub = await startHub();
  for (const sig of ["SIGTERM", "SIGINT"]) {
    process.once(sig, async () => {
      log("shutting down");
      await hub.stop();
      process.exit(0);
    });
  }
}
