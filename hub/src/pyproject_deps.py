"""Reads a Python project's dependencies for the hub's installer, as JSON on stdout.

Used for projects without a requirements.txt. Prints:
  build_system   true when pyproject.toml has a [build-system] table (an installable package)
  dependencies   [project].dependencies as written
  pins           "name==version" for every package uv.lock resolved to one version (the
                 versions the integration's own release build used); packages from git, a path
                 or the project itself are left out

Usage: python3 -I pyproject_deps.py <project folder>
"""

import json
import os
import sys

try:
    import tomllib
except ImportError:  # Python before 3.11: no reader, so nothing is known
    print(json.dumps({"build_system": True, "dependencies": [], "pins": []}))
    sys.exit(0)


def read(path):
    try:
        with open(path, "rb") as f:
            return tomllib.load(f)
    except (OSError, tomllib.TOMLDecodeError):
        return None


def main(folder):
    pyproject = read(os.path.join(folder, "pyproject.toml")) or {}
    project = pyproject.get("project") or {}
    deps = [d for d in project.get("dependencies") or [] if isinstance(d, str)]
    own = str(project.get("name") or "").lower().replace("_", "-")

    pins = []
    lock = read(os.path.join(folder, "uv.lock")) or {}
    versions = {}
    for pkg in lock.get("package") or []:
        name = str(pkg.get("name") or "").lower().replace("_", "-")
        version = pkg.get("version")
        source = pkg.get("source") or {}
        if not name or not version or name == own:
            continue
        if not ("registry" in source or not source):
            continue  # git, path, editable or virtual: not something to pin by version
        versions.setdefault(name, set()).add(str(version))
    for name, vs in sorted(versions.items()):
        if len(vs) == 1:  # resolved differently per Python version: leave it to pip
            pins.append(f"{name}=={next(iter(vs))}")

    print(json.dumps({"build_system": "build-system" in pyproject, "dependencies": deps, "pins": pins}))


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else ".")
