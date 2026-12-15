import json
import re
from pathlib import Path

providers = {
    "SDK_ID_JAVA_LOCAL_PROVIDER": (
        "openfeature-provider/java/src/main/java/com/spotify/confidence/sdk/internal/engine/Engine.java",
        "MODULE_PROFILE",
    ),
    "SDK_ID_GO_LOCAL_PROVIDER": ("openfeature-provider/go/confidence/internal/engine/engine.go", "ModuleProfile"),
    "SDK_ID_JS_LOCAL_SERVER_PROVIDER": ("openfeature-provider/js/src/cdn/fetcher.ts", "PROFILE"),
    "SDK_ID_PYTHON_LOCAL_PROVIDER": ("openfeature-provider/python/src/confidence/_internal/engine/engine.py", "MODULE_PROFILE"),
    "SDK_ID_CLOUDFLARE_RESOLVER": ("confidence-cloudflare-resolver/deploy/module-source.ts", "PROFILE"),
}

manifest = json.loads(Path("module-profiles.json").read_text())
packages = json.loads(Path("release-please-config.json").read_text())["packages"]
for sdk, (path, constant) in providers.items():
    entry = manifest["sdks"][sdk]
    package = next(config for root, config in packages.items() if path.startswith(root + "/"))
    prefix = package["component"] + package.get("tag-separator", "-") + "v"
    if entry["tagPrefix"] != prefix:
        raise SystemExit(f"{sdk}: manifest says {entry['tagPrefix']}, but Release Please uses {prefix}")

    expected = entry["profile"]
    match = re.search(rf'''\b{constant}\s*=\s*["']([^"']+)["']''', Path(path).read_text())
    if not match:
        raise SystemExit(f"Cannot find {constant} in {path}")
    if match[1] != expected:
        raise SystemExit(f"{sdk}: manifest says {expected}, but {path} sets {constant} to {match[1]}")
