// Installs Unfolded Circle integration drivers into the hub, unmodified, from:
//   - a git repository (GitHub URL; newest release tag by default, or a branch / tag you name)
//   - a custom-integration archive (the same .tar.gz you would upload to the remote)
//   - a local folder (development)
//
// It works out how to run the driver (Node.js, Python or a native binary), installs its
// dependencies in its own folder (node_modules / venv), and returns the run command.
// The hub's supervisor then starts it with UC_INTEGRATION_HTTP_PORT etc. so it listens only
// on 127.0.0.1 inside the container, where the link reaches it.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { run, walk, readJson, cleanId, latestTag, elfArch, hostArch } from "./util.js";
import { pyinstallerEntry } from "./buildentry.js";

// reads pyproject.toml / uv.lock for projects without a requirements.txt (Python has a TOML reader)
const PYPROJECT_DEPS = new URL("./pyproject_deps.py", import.meta.url).pathname;

export class InstallError extends Error {}

export class Installer {
  constructor({ dataDir }) {
    this.dataDir = dataDir;
    this.tmpRoot = path.join(dataDir, "tmp");
  }

  #tmp() {
    const d = path.join(this.tmpRoot, crypto.randomBytes(6).toString("hex"));
    fs.mkdirSync(d, { recursive: true });
    return d;
  }

  /** Fetches a git repo into a temp folder. Returns { dir, source }. */
  async fetchGit(url, ref, log) {
    url = String(url || "").trim();
    if (!/^(https?:\/\/|git@)[^\s]+$/.test(url)) throw new InstallError("Enter a git URL such as https://github.com/owner/repo");
    if (/^https:\/\/github\.com\/[^/]+\/[^/]+\/?$/.test(url) && !url.endsWith(".git")) url = url.replace(/\/$/, "") + ".git";
    let useRef = String(ref || "").trim();
    if (!useRef) {
      useRef = (await latestTag(url, log)) || "";
      log(useRef ? `newest release tag: ${useRef}` : "no release tags, using the default branch");
    }
    const tmp = this.#tmp();
    const dir = path.join(tmp, "src");
    const args = ["clone", "--depth", "1", "--recurse-submodules", "--shallow-submodules"];
    if (useRef) args.push("--branch", useRef);
    args.push(url, dir);
    try {
      await run("git", args, { log, env: { GIT_TERMINAL_PROMPT: "0" } });
    } catch (e) {
      const sub = /clone of '([^']+)' into submodule path/.exec(e.out || "");
      if (sub) throw new InstallError(`Part of this integration (the git submodule ${sub[1]}) couldn't be downloaded; it is probably private, so the integration can't be installed from its source.`);
      if (/Repository not found|could not read Username/i.test(e.out || "")) throw new InstallError("GitHub didn't find that repository (it may be private or renamed).");
      throw e;
    }
    const { out } = await run("git", ["log", "-1", "--format=%h %cI"], { cwd: dir, log: () => {} });
    const [commit, committedAt] = out.trim().split(" ");
    return { dir, tmp, source: { type: "git", url, ref: useRef || null, followLatest: !ref, commit, committedAt: committedAt || null } };
  }

  /** Extracts an uploaded archive (.tar.gz / .tgz) into a temp folder. */
  async fetchArchive(buf, filename, log) {
    if (!buf?.length) throw new InstallError("The uploaded file is empty");
    const tmp = this.#tmp();
    const file = path.join(tmp, "upload.tar.gz");
    fs.writeFileSync(file, buf);
    const dir = path.join(tmp, "src");
    fs.mkdirSync(dir);
    await run("tar", ["-xzf", file, "-C", dir, "--no-same-owner"], { log });
    fs.rmSync(file);
    return { dir, tmp, source: { type: "archive", filename: filename || "upload.tar.gz" } };
  }

  async fetchLocal(p, log) {
    if (!p || !fs.existsSync(p)) throw new InstallError(`Folder not found: ${p}`);
    const tmp = this.#tmp();
    const dir = path.join(tmp, "src");
    log(`copying ${p}`);
    fs.cpSync(p, dir, { recursive: true, filter: (s) => !/[\\/](node_modules|\.git|venv|\.venv)$/.test(s) });
    return { dir, tmp, source: { type: "local", path: p } };
  }

  /**
   * Reads driver.json and prepares the runtime inside `dir` (which becomes the app folder).
   * Returns { id, driver, runtime, command, cwd } with command paths relative to the app folder.
   */
  /**
   * depsBefore (ISO date, usually the release's commit date): dependencies are taken as they were
   * then, like the archive built for the remote at release time. Newer library versions sometimes
   * break an integration that doesn't pin them; if nothing installs that way, the newest are used.
   */
  async prepare(dir, log, opts = {}) {
    const r = await this.#prepare(dir, log, opts);
    // integrations that decide "am I in Docker?" from UC_CONFIG_HOME starting with /config (and
    // otherwise assume they run on the remote: Integration Manager then only serves its page while
    // the remote charges) are told they run in a container
    if (dockerByConfigPath(dir)) {
      r.dockerConfigPath = true;
      log("it checks for Docker by its settings folder; it gets one under /config");
    }
    r.settingsInWorkingDir = settingsInWorkingDir(dir);
    if (r.settingsInWorkingDir.length) log(`it keeps ${r.settingsInWorkingDir.join(", ")} in the folder it runs in (outside the remote's build): linked to its settings folder`);
    return r;
  }

  async #prepare(dir, log, { venvPath, depsBefore, source } = {}) {
    const files = walk(dir, 4);
    const driverJsonPath = pickDriverJson(dir, files);
    if (!driverJsonPath) throw new InstallError("No driver.json found: this does not look like an Unfolded Circle integration");
    const driver = readJson(driverJsonPath);
    if (!driver?.driver_id) throw new InstallError("driver.json has no driver_id");
    const id = cleanId(driver.driver_id);
    log(`driver: ${driver.driver_id} ${driver.version || ""} (${nameOf(driver)})`);

    // 1. Custom-integration archive layout: driver.json + bin/
    const bin = path.join(path.dirname(driverJsonPath), "bin");
    if (fs.existsSync(bin) && fs.statSync(bin).isDirectory()) {
      const r = await this.#prepareBin(dir, bin, log);
      if (r) return { id, driver, ...r };
    }

    // 2. Node.js source
    const pkgPath = pickNearest(dir, files, "package.json", driverJsonPath);
    // 3. Python source
    const pyMarker = pickNearest(dir, files, "requirements.txt", driverJsonPath) || pickNearest(dir, files, "pyproject.toml", driverJsonPath);

    // Both a package.json and Python files: the one that goes with driver.json (same folder or
    // above it) is the integration; the other is something else in the repository (a companion
    // plugin, a web page, lint tooling). A package.json that names nothing to run is tooling too.
    const jsonDir = path.dirname(driverJsonPath);
    const with_ = (f) => !!f && (jsonDir + path.sep).startsWith(path.dirname(f) + path.sep);
    let node = pkgPath && (!pyMarker || depth(dir, pkgPath) <= depth(dir, pyMarker));
    if (pkgPath && pyMarker) {
      if (with_(pyMarker) && !with_(pkgPath)) node = false;
      else if (with_(pkgPath) && !with_(pyMarker)) node = true;
      else if (node && !nodeRunnable(path.dirname(pkgPath))) {
        log("its package.json names nothing to run (tooling only): treating it as a Python integration");
        node = false;
      }
    }
    if (node) {
      return { id, driver, ...(await this.#prepareNode(dir, path.dirname(pkgPath), log, depsBefore)) };
    }
    if (pyMarker) {
      return { id, driver, ...(await this.#preparePython(dir, path.dirname(pyMarker), files, log, venvPath, path.dirname(driverJsonPath), depsBefore)) };
    }
    // other languages (.NET, Go, Rust): the hub has no compilers for them, but their release
    // archive for the remote runs on a hub with the same processor (arm64, e.g. a Raspberry Pi)
    const lang = files.some((f) => /\.(csproj|sln|slnx)$/.test(f)) ? ".NET" : files.some((f) => path.basename(f) === "go.mod") ? "Go" : files.some((f) => path.basename(f) === "Cargo.toml") ? "Rust" : null;
    if (source?.type === "git" && /github\.com\//.test(source.url)) {
      const r = await this.#fromRelease(dir, source, log).catch((e) => {
        log(`release archive: ${e.message}`);
        return null;
      });
      if (r) return { id, driver, ...r };
    }
    if (lang) throw new InstallError(`This integration is written in ${lang}, which the hub can't build. Its release archive is compiled for the remote's processor (aarch64), so it runs on a hub on an arm64 computer (e.g. a Raspberry Pi), but not on this ${hostArch()} hub.`);
    throw new InstallError("Could not tell how to run this integration (no package.json, requirements.txt, pyproject.toml or bin/ folder)");
  }

  /** Uses the GitHub release archive (the one made for the remote) when it can run here. */
  async #fromRelease(dir, source, log) {
    const repo = /github\.com\/([^/]+\/[^/.]+)/.exec(source.url)?.[1];
    if (!repo || !source.ref) return null;
    const headers = { Accept: "application/vnd.github+json", "User-Agent": "pegasus-hub" };
    const res = await fetch(`https://api.github.com/repos/${repo}/releases/tags/${encodeURIComponent(source.ref)}`, { headers, signal: AbortSignal.timeout(20000) });
    if (!res.ok) throw new Error(`no GitHub release for ${source.ref}`);
    const rel0 = await res.json();
    const assets = (rel0.assets || []).filter((a) => /\.(tar\.gz|tgz)$/i.test(a.name));
    const want = hostArch() === "aarch64" ? /aarch64|arm64/i : /x86_64|amd64|x64/i;
    const pick = assets.find((a) => want.test(a.name)) || (hostArch() === "aarch64" ? assets.find((a) => !/x86|amd64|x64/i.test(a.name)) : null);
    if (!pick) throw new Error(`no archive for ${hostArch()} in release ${source.ref}`);
    log(`using the release archive ${pick.name}`);
    const r = await fetch(pick.browser_download_url, { signal: AbortSignal.timeout(300000) });
    if (!r.ok) throw new Error(`download failed (HTTP ${r.status})`);
    const out = path.join(dir, ".release");
    fs.mkdirSync(out, { recursive: true });
    const file = path.join(out, "release.tar.gz");
    fs.writeFileSync(file, Buffer.from(await r.arrayBuffer()));
    await run("tar", ["-xzf", file, "-C", out, "--no-same-owner"], { log });
    fs.rmSync(file);
    const dj = walk(out, 3).filter((f) => path.basename(f) === "driver.json").sort((a, b) => depth(out, a) - depth(out, b))[0];
    const bin = dj && path.join(path.dirname(dj), "bin");
    if (!bin || !fs.existsSync(bin)) throw new Error("the archive has no bin/ folder");
    return this.#prepareBin(dir, bin, log);
  }

  async #prepareBin(root, bin, log) {
    const entries = fs.readdirSync(bin);
    if (entries.includes("driver.js")) {
      if (fs.existsSync(path.join(bin, "package.json")) && !fs.existsSync(path.join(bin, "node_modules"))) {
        await run("npm", ["install", "--omit=dev", "--no-audit", "--no-fund"], { cwd: bin, log });
      }
      // the remote's archive has driver.json beside bin/; a driver that reads it next to itself
      // (bin/driver.json) gets a copy there
      const up = path.join(path.dirname(bin), "driver.json");
      if (!entries.includes("driver.json") && fs.existsSync(up)) fs.copyFileSync(up, path.join(bin, "driver.json"));
      log("runtime: Node.js (custom-integration archive)");
      return { runtime: "node", command: ["node", "driver.js"], cwd: rel(root, bin) };
    }
    // A native executable (often a PyInstaller build for the remote's aarch64 CPU)
    for (const name of ["driver", ...entries]) {
      const f = path.join(bin, name);
      if (!fs.existsSync(f) || !fs.statSync(f).isFile()) continue;
      const arch = elfArch(f);
      if (!arch) continue;
      if (arch !== hostArch()) {
        throw new InstallError(
          `This archive contains a compiled ${arch} program, but this hub runs on ${hostArch()}. ` +
            `Install the integration from its source repository instead (paste its GitHub URL).`
        );
      }
      fs.chmodSync(f, 0o755);
      log(`runtime: native ${arch} executable bin/${name}`);
      return { runtime: "binary", command: [`./${name}`], cwd: rel(root, bin) };
    }
    return null;
  }

  async #prepareNode(root, pkgDir, log, depsBefore) {
    const pkg = readJson(path.join(pkgDir, "package.json"), {});
    const hasLock = fs.existsSync(path.join(pkgDir, "package-lock.json"));
    const needsBuild = !!pkg.scripts?.build && (fs.existsSync(path.join(pkgDir, "tsconfig.json")) || /tsc|esbuild|rollup|webpack/.test(pkg.scripts.build));
    const npmArgs = [hasLock ? "ci" : "install", "--no-audit", "--no-fund"];
    // a build needs the dev dependencies (TypeScript etc.), which NODE_ENV=production would leave out
    npmArgs.push(needsBuild ? "--include=dev" : "--omit=dev");
    const before = !hasLock && dayAfter(depsBefore);
    if (before) {
      log(`dependencies as of ${before.slice(0, 10)} (the release date)`);
      const ok = await run("npm", [...npmArgs, `--before=${before}`], { cwd: pkgDir, log, allowFail: true });
      if (ok?.code !== 0) {
        log("that didn't work; using the newest dependencies");
        await run("npm", npmArgs, { cwd: pkgDir, log });
      }
    } else await run("npm", npmArgs, { cwd: pkgDir, log });
    if (needsBuild) await run("npm", ["run", "build"], { cwd: pkgDir, log });

    const candidates = [pkg.main, "dist/driver.js", "dist/src/driver.js", "build/driver.js", "build/src/driver.js", "src/driver.js", "driver.js", "dist/index.js", "dist/src/index.js", "index.js", "src/index.js"].filter(Boolean);
    const startScript = pkg.scripts?.start;
    let entry = candidates.find((c) => fs.existsSync(path.join(pkgDir, c)));
    // TypeScript builds put the output where tsconfig says (e.g. dist/src/driver.js when tests are
    // compiled too): look for driver.js in the build folders
    if (!entry) {
      const built = walk(pkgDir, 4).filter((f) => /[\\/](dist|build|out|lib)[\\/]/.test("/" + rel(pkgDir, f)) && path.basename(f) === "driver.js" && !/node_modules|[\\/]tests?[\\/]/.test(f));
      built.sort((a, b) => depth(pkgDir, a) - depth(pkgDir, b));
      if (built[0]) entry = rel(pkgDir, built[0]);
    }
    if (!entry && !startScript) throw new InstallError("Node.js project without an entry file (main / driver.js) or a start script");
    log(`runtime: Node.js (${entry ? entry : "npm start"})`);
    return { runtime: "node", command: entry ? ["node", entry] : ["npm", "start", "--silent"], cwd: rel(root, pkgDir) };
  }

  /**
   * Creates the virtual environment with this machine's Python 3, or, when the project asks for a
   * newer one (Samsung TV 1.6.4 is written for Python 3.14; the hub image has 3.13), with that
   * version fetched by uv and kept under the hub's data folder.
   */
  async #makeVenv(venv, projDir, root, log) {
    const want = wantedPython(projDir, root);
    const sys = await run("python3", ["-c", "import sys;print(sys.version_info[0], sys.version_info[1])"], { allowFail: true }).catch(() => null);
    const have = String(sys?.out || "").trim().split(/\s+/).map(Number);
    if (want && have.length === 2 && older(have, want)) {
      const v = `${want[0]}.${want[1]}`;
      const env = { UV_PYTHON_INSTALL_DIR: path.join(this.dataDir, "python"), UV_PYTHON_PREFERENCE: "only-managed", UV_NO_CONFIG: "1" };
      const uv = await run("uv", ["--version"], { allowFail: true }).catch(() => null);
      if (uv?.code === 0) {
        log(`it is written for Python ${v} (this hub has ${have.join(".")}): using Python ${v}`);
        const r = await run("uv", ["venv", "--seed", "--allow-existing", "--python", v, venv], { log, env, allowFail: true });
        if (r?.code === 0) return;
        log(`Python ${v} could not be set up; trying this hub's Python ${have.join(".")}`);
      } else log(`it is written for Python ${v}, but this hub has ${have.join(".")} and no uv to fetch ${v} (update the hub image); trying anyway`);
    }
    await run("python3", ["-m", "venv", venv], { log });
  }

  async #preparePython(root, projDir, files, log, venvPath, jsonDir, depsBefore) {
    const venv = venvPath || path.join(root, ".venv");
    await this.#makeVenv(venv, projDir, root, log);
    const pip = path.join(venv, "bin", "pip");
    const py = path.join(venv, "bin", "python");
    await run(pip, ["install", "--no-cache-dir", "--disable-pip-version-check", "-q", "--upgrade", "pip", "wheel"], { log, allowFail: true });
    // What to install: requirements.txt; else the project itself (pyproject.toml). A project that
    // only lists its dependencies in pyproject.toml, with no [build-system] (an application, built
    // with uv: Integration Manager 3.4+, Plex 1.6+, Samsung TV 1.6+), is not a package pip can
    // build; its dependencies are installed instead, at the versions its uv.lock fixes.
    const hasReq = fs.existsSync(path.join(projDir, "requirements.txt"));
    let what = hasReq ? ["-r", "requirements.txt"] : ["."];
    let depsOnly = null; // [-r file] with the dependencies of pyproject.toml
    let pinned = null; // [-c file] with the versions of uv.lock
    if (!hasReq && fs.existsSync(path.join(projDir, "pyproject.toml"))) {
      const info = await pyprojectDeps(py, projDir);
      if (info?.dependencies?.length) {
        const req = path.join(venv, "pegasus-requirements.txt");
        fs.writeFileSync(req, info.dependencies.join("\n") + "\n");
        depsOnly = ["-r", req];
        if (!info.build_system) {
          what = depsOnly;
          log("pyproject.toml lists the dependencies of an application (no build system): installing those");
        }
      }
      if (info?.pins?.length) {
        const c = path.join(venv, "pegasus-uv-lock.txt");
        fs.writeFileSync(c, info.pins.join("\n") + "\n");
        pinned = ["-c", c];
      }
    }
    // wheels shipped in the repository (a library that isn't on PyPI)
    const wheelDirs = [...new Set(files.filter((f) => f.endsWith(".whl") && f.startsWith(projDir)).map((f) => path.dirname(f)))];
    const base = ["install", "--no-cache-dir", "--disable-pip-version-check", ...wheelDirs.flatMap((d) => ["--find-links", d])];
    const pipArgs = [...base, ...what];
    const before = dayAfter(depsBefore);
    let done = false;
    // 1. the exact versions of the integration's uv.lock (what its own release build used)
    if (pinned && what === depsOnly) {
      log("dependencies at the versions in uv.lock");
      const r = await run(pip, [...pipArgs, ...pinned], { cwd: projDir, log, allowFail: true });
      done = r?.code === 0;
      if (!done) log("that didn't work (a locked version may not install on this Python); trying without the lock");
    }
    // 2. as they were on the release date
    if (!done && before) {
      log(`dependencies as of ${before.slice(0, 10)} (the release date)`);
      const r = await run(pip, [...pipArgs, "--uploaded-prior-to", before], { cwd: projDir, log, allowFail: true });
      done = r?.code === 0;
      if (!done) log("that didn't work (an old package may not build on this Python); using the newest dependencies");
    }
    // 3. the newest; a package that pip can't build falls back to its listed dependencies
    if (!done) {
      const r = await run(pip, pipArgs, { cwd: projDir, log, allowFail: !!(depsOnly && what !== depsOnly) });
      done = r?.code === 0;
      if (!done) {
        log("the project itself can't be built here: installing the dependencies pyproject.toml lists");
        await run(pip, [...base, ...depsOnly, ...(pinned || [])], { cwd: projDir, log, allowFail: !!pinned }).then(async (r2) => {
          if (r2?.code !== 0) await run(pip, [...base, ...depsOnly], { cwd: projDir, log });
        });
      }
    }
    // Modules Python 3.13 dropped from its standard library (the remote's builds use an older
    // Python that still has them): if the integration imports one, add its drop-in package
    const gone = removedStdlib(files.filter((x) => x.endsWith(".py") && x.startsWith(projDir) && !/[\\/](tests?|\.venv|node_modules)[\\/]/.test(x)).slice(0, 600));
    if (gone.length) {
      const ver = await run(py, ["-c", "import sys;print(sys.version_info >= (3, 13))"], { log: () => {}, allowFail: true, capture: true }).catch(() => null);
      if (!ver || !/False/.test(String(ver.stdout || ver.out || ""))) {
        log(`it uses ${gone.map((g) => g.module).join(", ")}, which newer Python no longer includes: adding ${gone.map((g) => g.pkg).join(", ")}`);
        await run(pip, ["install", "--no-cache-dir", "--disable-pip-version-check", ...gone.map((g) => g.pkg)], { cwd: projDir, log, allowFail: true });
      }
    }
    await this.#buildFrontends(root, files, log);

    // Find the entry point, most reliable first:
    //  1. the integration's own Dockerfile command (how its author runs it)
    //  2. a package that runs as a whole (has __main__.py)
    //  3. a driver.py that runs when started (has an `if __name__ == "__main__"` block)
    //  4. any driver.py (prefer intg-*/, src/, uc_intg_*/ folders)
    // Drivers usually open "driver.json" relative to the working folder and are started from the
    // folder that holds it (e.g. `python src/driver.py` from the repo root), so run from there.
    let cwd = jsonDir && jsonDir.startsWith(projDir) ? jsonDir : projDir;
    // a driver that opens "some-folder/driver.json" expects to start in the folder above it
    for (const f of files.filter((x) => x.endsWith(".py") && x.startsWith(projDir) && !/[\\/](tests?|\.venv)[\\/]/.test(x)).slice(0, 400)) {
      const t = fs.readFileSync(f, "utf8");
      let moved = false;
      for (const m of t.matchAll(/["']((?:[\w-][\w.-]*\/)+driver\.json)["']/g)) {
        if (fs.existsSync(path.join(cwd, m[1]))) break;
        const hit = [projDir, root].find((d) => fs.existsSync(path.join(d, m[1])));
        if (hit) {
          cwd = hit;
          moved = true;
          break;
        }
      }
      if (moved) break;
    }
    const inProj = (f) => f.startsWith(projDir) && !/[\\/](tests?|docs?|examples?)[\\/]/.test(rel(projDir, f));
    const asModule = (pkgDir, sub) => ({ command: [py, "-m", sub ? `${path.basename(pkgDir)}.${sub}` : path.basename(pkgDir)], pythonPath: [rel(root, path.dirname(pkgDir))] });
    const asScript = (f) => ({ command: [py, rel(cwd, f)], pythonPath: [rel(root, projDir), rel(root, path.dirname(f))] });
    // a folder can only run as a package (python -m) if its name is a Python name and its modules
    // import each other as a package, not as plain "import setup_flow" (then it runs as a script)
    const isIdent = (d) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(path.basename(d));
    const bareSiblingImports = (dir) => {
      const mods = new Set(fs.readdirSync(dir).filter((n) => n.endsWith(".py")).map((n) => n.slice(0, -3)));
      for (const n of fs.readdirSync(dir).filter((x) => x.endsWith(".py"))) {
        const t = fs.readFileSync(path.join(dir, n), "utf8");
        for (const m of t.matchAll(/^\s*(?:import\s+([\w]+)|from\s+([\w]+)\s+import)/gm)) if (mods.has(m[1] || m[2]) && (m[1] || m[2]) !== "__init__") return true;
      }
      return false;
    };
    /** How to run one entry file the way the release build runs it. */
    const runEntry = (f) => {
      const dir = path.dirname(f);
      const base = path.basename(f);
      const isPkg = fs.existsSync(path.join(dir, "__init__.py")) && isIdent(dir) && !bareSiblingImports(dir);
      if (base === "__main__.py" && isPkg) return asModule(dir);
      if (base === "__init__.py" && isPkg) {
        if (fs.existsSync(path.join(dir, "__main__.py"))) return asModule(dir);
        // the package's own __init__ has the "if __name__ == '__main__'" block
        return { command: [py, "-c", `import runpy; runpy.run_module("${path.basename(dir)}.__init__", run_name="__main__", alter_sys=True)`], pythonPath: [rel(root, path.dirname(dir))] };
      }
      if (isPkg && base.endsWith(".py")) return asModule(dir, base.slice(0, -3));
      return asScript(f);
    };
    const runsItself = (f) => /if\s+__name__\s*==\s*["']__main__["']/.test(fs.readFileSync(f, "utf8"));
    let pick = null;
    let why = "";

    const built = pyinstallerEntry(projDir) || (projDir !== root ? pyinstallerEntry(root) : null);
    if (built) {
      const f = path.resolve(fs.existsSync(path.join(projDir, built)) ? projDir : root, built);
      pick = runEntry(f);
      why = `its release build (${built})`;
    }
    const dockerfile = path.join(projDir, "Dockerfile");
    if (!pick && fs.existsSync(dockerfile)) {
      const cmd = dockerCommand(fs.readFileSync(dockerfile, "utf8"));
      const i = cmd ? cmd.findIndex((a) => /^python[0-9.]*$/.test(path.basename(a))) : -1;
      if (i >= 0) {
        const rest = cmd.slice(i + 1).filter((a) => !/^-[uBOI]+$/.test(a));
        if (rest[0] === "-m" && rest[1]) {
          const parts = rest[1].split(".");
          const pkgDir = files.map((f) => path.dirname(f)).find((d) => path.basename(d) === parts[0] && inProj(path.join(d, "x")) && fs.existsSync(path.join(d, "__init__.py")));
          if (pkgDir) {
            pick = { command: [py, "-m", rest[1], ...rest.slice(2)], pythonPath: [rel(root, path.dirname(pkgDir))] };
            why = "its Dockerfile";
          }
        } else if (rest[0] && /\.py$/.test(rest[0])) {
          const f = path.resolve(projDir, rest[0]);
          if (fs.existsSync(f)) {
            // in Docker the project folder is the working folder, so its own packages import
            pick = { command: [py, rel(cwd, f), ...rest.slice(1)], pythonPath: [rel(root, projDir)] };
            why = "its Dockerfile";
          }
        }
      }
    }
    if (!pick) {
      const mains = files.filter((f) => path.basename(f) === "__main__.py" && inProj(f)).sort((a, b) => depth(projDir, a) - depth(projDir, b));
      const withDriver = mains.find((f) => fs.existsSync(path.join(path.dirname(f), "driver.py"))) || mains[0];
      if (withDriver && fs.existsSync(path.join(path.dirname(withDriver), "__init__.py")) && isIdent(path.dirname(withDriver))) {
        pick = asModule(path.dirname(withDriver));
        why = "its package entry point";
      }
    }
    if (!pick) {
      const drivers = files.filter((f) => path.basename(f) === "driver.py" && inProj(f));
      const score = (f) => (runsItself(f) ? 0 : 1000) + (/[\\/](intg[-_][^\\/]*|src|uc_intg[^\\/]*)[\\/]driver\.py$/.test(f) ? 0 : 100) + depth(projDir, f);
      drivers.sort((a, b) => score(a) - score(b));
      const d = drivers[0];
      if (d) {
        const pkgDir = path.dirname(d);
        pick = fs.existsSync(path.join(pkgDir, "__init__.py")) && !/[\\/]src$/.test(pkgDir) && isIdent(pkgDir) && !bareSiblingImports(pkgDir) ? asModule(pkgDir, "driver") : asScript(d);
        why = runsItself(d) ? "its driver.py" : "its driver.py (it may need a start command in Settings)";
      }
    }
    if (!pick) throw new InstallError("Python project without driver.py or __main__.py; set its start command in Settings");
    const { command, pythonPath } = pick;
    log(`entry point from ${why}`);
    log(`runtime: Python (${command.slice(1).join(" ")} in ${rel(root, cwd) || "."})`);
    return { runtime: "python", command: command.map((c) => (c === py ? "$VENV/bin/python" : c)), cwd: rel(root, cwd), pythonPath };
  }

  /**
   * A web page that's a separate JavaScript app (e.g. Integration Manager's React UI in ui/, built
   * into its Python package by "npm run build"): release archives ship it built, the source
   * doesn't, so build it here. A failure only costs the page, so it doesn't stop the install.
   */
  async #buildFrontends(root, files, log) {
    const workflows = readWorkflows(root);
    const dirs = files
      .filter((f) => path.basename(f) === "package.json" && path.dirname(f) !== root && !/node_modules/.test(f))
      .map((f) => path.dirname(f))
      .filter((d) => {
        const pkg = readJson(path.join(d, "package.json"), {});
        if (!pkg.scripts?.build) return false;
        const relDir = rel(root, d);
        return /^(ui|web|webui|frontend|client|www|dashboard)$/i.test(path.basename(d)) || new RegExp(`(--prefix\\s+|cd\\s+)\\.?/?${relDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b[^\\n]*\\n?[^\\n]*run build`).test(workflows);
      })
      .slice(0, 3);
    for (const d of dirs) {
      try {
        log(`building its web page (${rel(root, d)}: npm run build)`);
        const hasLock = fs.existsSync(path.join(d, "package-lock.json"));
        // --include=dev: the build tools are dev dependencies, and the hub runs with NODE_ENV=production
        await run("npm", [hasLock ? "ci" : "install", "--include=dev", "--no-audit", "--no-fund"], { cwd: d, log });
        await run("npm", ["run", "build"], { cwd: d, log });
        fs.rmSync(path.join(d, "node_modules"), { recursive: true, force: true }); // only the output is needed
      } catch (e) {
        log(`its web page didn't build (${e.message}); the integration works, its page may not`);
      }
    }
  }

  /** Newest tag for a git source, for update checks. */
  latest(source, log) {
    return source?.type === "git" ? latestTag(source.url, log) : Promise.resolve(null);
  }
}

/** The command of a Dockerfile's last CMD (or ENTRYPOINT + CMD), as an argument list, or null. */
export function dockerCommand(text) {
  const lines = text.replace(/\\\r?\n/g, " ").split(/\r?\n/);
  const last = (kw) => lines.filter((l) => new RegExp(`^\\s*${kw}\\s`, "i").test(l)).map((l) => l.replace(new RegExp(`^\\s*${kw}\\s+`, "i"), "").trim()).at(-1);
  const parse = (v) => {
    if (!v) return [];
    if (v.startsWith("[")) {
      try {
        return JSON.parse(v).map(String);
      } catch {
        return [];
      }
    }
    return v.split(/\s+/);
  };
  const cmd = [...parse(last("ENTRYPOINT")), ...parse(last("CMD"))].filter((a) => !/^(\/usr\/bin\/)?(tini|dumb-init|--)$/.test(a));
  return cmd.length ? cmd : null;
}

function nameOf(driver) {
  const n = driver.name;
  return typeof n === "string" ? n : n?.en || Object.values(n || {})[0] || driver.driver_id;
}
export { nameOf };

/** The text of a repository's GitHub workflows (to see how its release is built). */
function readWorkflows(root) {
  const wf = path.join(root, ".github", "workflows");
  try {
    return fs.readdirSync(wf).filter((f) => /\.ya?ml$/i.test(f)).map((f) => fs.readFileSync(path.join(wf, f), "utf8")).join("\n");
  } catch {
    return "";
  }
}

/** Source that treats UC_CONFIG_HOME under /config as "running in Docker". */
export function dockerByConfigPath(dir) {
  for (const f of walk(dir, 4).filter((x) => /\.(py|js|mjs|ts)$/.test(x) && !/[\\/](node_modules|\.venv|tests?)[\\/]/.test(x)).slice(0, 600)) {
    try {
      const t = fs.readFileSync(f, "utf8");
      if (/UC_CONFIG_HOME/.test(t) && /startsWith\(\s*["']\/config["']|startswith\(\s*["']\/config["']/.test(t)) return true;
    } catch {
      /* unreadable */
    }
  }
  return false;
}

/**
 * Settings files an integration reads from the folder it runs in, because it only uses its
 * settings folder (UC_CONFIG_HOME) in the remote's packaged build (a `sys.frozen` check); e.g.
 * kennymc-c's Sony ADCP, Sony SDCP and HTTP requests integrations: `cfg_path = "config.json"`.
 * On the hub, moved settings land in the settings folder, so these names get linked to it.
 */
export function settingsInWorkingDir(dir) {
  const py = walk(dir, 4).filter((x) => x.endsWith(".py") && !/[\\/](\.venv|node_modules|tests?)[\\/]/.test(x)).slice(0, 600);
  const read = (f) => {
    try {
      return fs.readFileSync(f, "utf8");
    } catch {
      return "";
    }
  };
  const texts = py.map(read);
  if (!texts.some((t) => /UC_CONFIG_HOME/.test(t) && /getattr\(\s*sys\s*,\s*["']frozen["']/.test(t))) return [];
  const names = new Set();
  for (const t of texts) {
    // a settings variable (cfg_path, yaml_path, "cfg_path": ...), not e.g. a download's file name
    for (const m of t.matchAll(/\b\w*(?:path|cfg)\w*["']?\s*(?::\s*str\s*)?[:=]\s*["']([\w.-]+\.(?:json|ya?ml))["']/gi)) {
      if (!/^(driver|package|manifest)\.json$/i.test(m[1])) names.add(m[1]);
    }
  }
  return [...names];
}

/** A day after an ISO date (so packages published on release day count), or null. */
function dayAfter(iso) {
  const t = Date.parse(iso || "");
  return Number.isFinite(t) ? new Date(t + 864e5).toISOString().replace(/\.\d{3}Z$/, "Z") : null;
}

const rel = (root, p) => path.relative(root, p).split(path.sep).join("/");
const depth = (root, p) => rel(root, p).split("/").length;

function pickDriverJson(root, files) {
  const all = files.filter((f) => path.basename(f) === "driver.json");
  all.sort((a, b) => depth(root, a) - depth(root, b));
  return all.find((f) => readJson(f)?.driver_id) || null;
}

/** The file named `name` closest to the root, preferring ones at or above the driver.json folder. */
/**
 * The Python version a project asks for: its .python-version (what its release build uses), or
 * the lowest version requires-python allows. [major, minor], or null.
 */
export function wantedPython(projDir, root) {
  const ver = (t) => {
    const m = /(\d+)\.(\d+)/.exec(String(t || ""));
    return m ? [Number(m[1]), Number(m[2])] : null;
  };
  for (const d of [...new Set([projDir, root])]) {
    try {
      const first = fs.readFileSync(path.join(d, ".python-version"), "utf8").split("\n").find((l) => l.trim() && !l.trim().startsWith("#"));
      const v = ver(first);
      if (v) return v;
    } catch {}
  }
  for (const d of [...new Set([projDir, root])]) {
    try {
      const t = fs.readFileSync(path.join(d, "pyproject.toml"), "utf8");
      const m = /^\s*requires-python\s*=\s*["']([^"']*)["']/m.exec(t);
      const low = m && />=?\s*(\d+\.\d+)/.exec(m[1]);
      if (low) return ver(low[1]);
    } catch {}
  }
  return null;
}
const older = (a, b) => a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]);

/** The dependencies (and uv.lock versions) of a pyproject.toml, or null if they can't be read. */
async function pyprojectDeps(py, projDir) {
  const r = await run(py, ["-I", PYPROJECT_DEPS, projDir], { allowFail: true }).catch(() => null);
  const line = String(r?.out || "").trim().split("\n").pop();
  try {
    const j = JSON.parse(line);
    return { build_system: !!j.build_system, dependencies: (j.dependencies || []).map(String), pins: (j.pins || []).map(String) };
  } catch {
    return null;
  }
}

/** A package.json that can be run: has an entry file or a start script (not just lint tooling). */
function nodeRunnable(pkgDir) {
  const pkg = readJson(path.join(pkgDir, "package.json"), {});
  if (pkg.main || pkg.bin || pkg.scripts?.start || pkg.scripts?.build) return true;
  return ["driver.js", "index.js", "src/driver.js", "src/index.js", "src/driver.ts", "src/index.ts"].some((f) => fs.existsSync(path.join(pkgDir, f)));
}

/** Standard-library modules removed in Python 3.13 that have a drop-in package on PyPI. */
const REMOVED_STDLIB = { telnetlib: "standard-telnetlib", cgi: "standard-cgi", crypt: "standard-crypt", imghdr: "standard-imghdr", sndhdr: "standard-sndhdr", pipes: "standard-pipes", nntplib: "standard-nntplib", audioop: "audioop-lts", chunk: "standard-chunk", aifc: "standard-aifc", sunau: "standard-sunau", uu: "standard-uu", xdrlib: "standard-xdrlib", mailcap: "standard-mailcap", asynchat: "pyasynchat", asyncore: "pyasyncore", smtpd: "aiosmtpd" };
export function removedStdlib(pyFiles) {
  const found = new Map();
  for (const f of pyFiles) {
    let t;
    try {
      t = fs.readFileSync(f, "utf8");
    } catch {
      continue;
    }
    for (const m of t.matchAll(/^\s*(?:import|from)\s+([A-Za-z_][A-Za-z0-9_]*)/gm)) {
      const pkg = REMOVED_STDLIB[m[1]];
      // (not when the repository has its own module of that name)
      if (pkg && m[1] !== "smtpd" && !pyFiles.some((x) => path.basename(x) === `${m[1]}.py`)) found.set(m[1], pkg);
    }
  }
  return [...found].map(([module, pkg]) => ({ module, pkg }));
}

function pickNearest(root, files, name, near) {
  const all = files.filter((f) => path.basename(f) === name);
  if (!all.length) return null;
  const nearDir = path.dirname(near);
  all.sort((a, b) => {
    const ia = nearDir.startsWith(path.dirname(a)) ? 0 : 1;
    const ib = nearDir.startsWith(path.dirname(b)) ? 0 : 1;
    return ia - ib || depth(root, a) - depth(root, b);
  });
  return all[0];
}
