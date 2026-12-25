"""Audit actual Chromium 200% tab zoom against pinned public consumer commits."""
import json
from pathlib import Path
import re
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "zoom-evidence"
OUT.mkdir(exist_ok=True)
manifest = json.loads((ROOT / "rollout-candidates.json").read_text(encoding="utf-8"))
results = []
for entry in manifest["sites"]:
    repo, ref, directory = entry["repo"], entry["ref"], entry["dir"]
    if not re.fullmatch(r"turlamai-labs/[A-Za-z0-9_.-]+", repo):
        raise ValueError("Unexpected repository")
    if not re.fullmatch(r"[a-f0-9]{40}", ref) or directory not in (".", "site", "docs"):
        raise ValueError("Expected an exact public commit and known site directory")
    row = {"repo": repo, "ref": ref, "dir": directory}
    with tempfile.TemporaryDirectory(prefix="kit-zoom-site-") as tmp:
        checkout = Path(tmp)
        try:
            subprocess.run(["git", "init", "-q", str(checkout)], check=True)
            subprocess.run(["git", "-C", str(checkout), "fetch", "--depth=1",
                            "https://github.com/" + repo + ".git", ref], check=True)
            subprocess.run(["git", "-C", str(checkout), "checkout", "--detach", "FETCH_HEAD"], check=True)
            actual = subprocess.check_output(["git", "-C", str(checkout), "rev-parse", "HEAD"], text=True).strip()
            if actual != ref:
                raise RuntimeError("Candidate SHA mismatch")
            row["exit"] = subprocess.run(["node", str(ROOT / "scripts/browser-zoom.mjs"),
                                           str(checkout / directory), str(OUT / repo.split("/")[1])],
                                          check=False, timeout=180).returncode
        except (OSError, subprocess.SubprocessError, RuntimeError) as exc:
            row["error"] = str(exc)
    print(json.dumps(row), flush=True)
    results.append(row)
    (OUT / "summary.json").write_text(json.dumps(results, indent=2) + "\n", encoding="utf-8")
sys.exit(1 if len(results) != len(manifest["sites"]) or any(r.get("exit") != 0 for r in results) else 0)
