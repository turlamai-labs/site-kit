"""Run source and browser checks on explicitly pinned public rollout candidates."""
import json
from pathlib import Path
import re
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
MANIFEST = json.loads((ROOT / "rollout-candidates.json").read_text(encoding="utf-8"))
OUT = ROOT / "browser-evidence"
OUT.mkdir(exist_ok=True)
results = []

def run(*args, cwd=ROOT):
    return subprocess.run(args, cwd=cwd, check=False).returncode

for entry in MANIFEST["sites"]:
    repo, ref, directory = entry["repo"], entry["ref"], entry["dir"]
    if not re.fullmatch(r"turlamai-labs/[A-Za-z0-9_.-]+", repo):
        raise ValueError("Unexpected repository " + repo)
    if not re.fullmatch(r"[a-f0-9]{40}", ref) or directory not in (".", "site", "docs"):
        raise ValueError("Candidate must be pinned to an exact commit and known site directory")
    name = repo.split("/")[1]
    out = OUT / name
    out.mkdir(exist_ok=True)
    row = {"repo": repo, "ref": ref, "dir": directory}
    with tempfile.TemporaryDirectory(prefix="site-candidate-") as tmp:
        checkout = Path(tmp)
        try:
            subprocess.run(["git", "init", "-q", str(checkout)], check=True)
            subprocess.run(["git", "-C", str(checkout), "fetch", "--depth=1",
                            "https://github.com/" + repo + ".git", ref], check=True)
            subprocess.run(["git", "-C", str(checkout), "checkout", "--detach", "FETCH_HEAD"], check=True)
            actual = subprocess.check_output(["git", "-C", str(checkout), "rev-parse", "HEAD"], text=True).strip()
            if actual != ref:
                raise RuntimeError("Candidate SHA mismatch")
            site = checkout / directory
            row["static_exit"] = run(sys.executable, str(ROOT / "check-site.py"), str(site), name)
            row["browser_exit"] = run("node", str(ROOT / "scripts/browser-smoke.mjs"), str(site), str(out), *entry.get("theme_pages", []))
        except (OSError, subprocess.CalledProcessError, RuntimeError) as exc:
            row["error"] = str(exc)
    print(json.dumps(row), flush=True)
    results.append(row)
    (OUT / "summary.json").write_text(json.dumps(results, indent=2) + "\n", encoding="utf-8")
sys.exit(1 if any(r.get("static_exit") != 0 or r.get("browser_exit") != 0 for r in results) else 0)
