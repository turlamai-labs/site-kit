"""Compare deployed kit assets to the exact sync.sh distribution."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parents[1]


def expected_assets(root):
    version = (root / "VERSION").read_text().strip()
    stamp = (
        f"/* site-kit v{version} — generated from github.com/turlamai-labs/site-kit; "
        "do not edit per-site. */\n"
    ).encode("utf-8")
    assets = {
        name: stamp + (root / "dist" / name).read_bytes()
        for name in ("family.css", "family.js")
    }
    assets["site-kit.version"] = (version + "\n").encode("utf-8")
    for path in sorted((root / "dist" / "fonts").glob("*.woff2")):
        assets[f"fonts/{path.name}"] = path.read_bytes()
    return version, assets


def download(url):
    request = urllib.request.Request(url, headers={
        "User-Agent": "Mozilla/5.0 (compatible; site-kit-drift-check)",
        "Cache-Control": "no-cache",
        "Accept-Encoding": "identity",
    })
    with urllib.request.urlopen(request, timeout=15) as response:
        return response.read()


def audit(sites, assets, fetch=download):
    result = {"verified": [], "drift": [], "blocked": [], "skipped": []}
    for site in sites:
        repo = site["repo"]
        if site.get("kit") is False:
            result["skipped"].append(repo)
            continue
        base = site["url"].rstrip("/")
        ok = True
        for name, expected in assets.items():
            url = f"{base}/{name}"
            try:
                actual = fetch(url)
            except (OSError, urllib.error.URLError) as exc:
                ok = False
                if isinstance(exc, urllib.error.HTTPError) and exc.code in (403, 429):
                    result["blocked"].append(f"{repo} {name}: HTTP {exc.code}")
                elif isinstance(exc, urllib.error.HTTPError) and exc.code in (404, 410):
                    result["drift"].append(f"{repo} {name}: HTTP {exc.code} (missing asset)")
                else:
                    result["blocked"].append(f"{repo} {name}: unavailable ({exc})")
                continue
            # Line endings differ between a Windows checkout (CRLF) and the
            # sites built from a git fetch on Linux (LF); compare content only.
            if actual.replace(b"\r\n", b"\n") != expected.replace(b"\r\n", b"\n"):
                ok = False
                result["drift"].append(
                    f"{repo} {name}: SHA-256 {hashlib.sha256(actual).hexdigest()} "
                    f"!= {hashlib.sha256(expected).hexdigest()}"
                )
        if ok:
            result["verified"].append(repo)
    return result


def report(version, result):
    lines = [f"## Deployed site-kit v{version}",
             f"Verified sites: {len(result['verified'])}; "
             f"drift findings: {len(result['drift'])}; "
             f"unverified assets: {len(result['blocked'])}; "
             f"exempt sites: {len(result['skipped'])}."]
    for key in ("verified", "drift", "blocked", "skipped"):
        if result[key]:
            lines += ["", f"### {key.capitalize()}", *("- " + x for x in result[key])]
    if not result["drift"] and not result["blocked"]:
        lines += ["", "All applicable sites match the exact distribution."]
    else:
        lines += ["", "Full deployed verification did not pass."]
    return "\n".join(lines) + "\n"


def notify(version, findings):
    label = "site-kit-drift"
    subprocess.run(["gh", "label", "create", label, "--color", "D93F0B",
                    "--description", "Deployed family site kit assets diverge",
                    "--force"], check=True)
    existing = json.loads(subprocess.check_output(
        ["gh", "issue", "list", "--state", "open", "--label", label,
         "--json", "number"], text=True))
    body = (f"Drift detected against site-kit v{version}:\n\n"
            + "\n".join("- " + x for x in findings)
            + "\n\nSync the affected repositories, verify Pages deployment, and re-run this audit.")
    if existing:
        subprocess.run(["gh", "issue", "comment", str(existing[0]["number"]),
                        "--body", body], check=True)
    else:
        subprocess.run(["gh", "issue", "create", "--title",
                        f"Family sites drift from site-kit v{version}",
                        "--body", body, "--label", label], check=True)


def main():
    version, assets = expected_assets(ROOT)
    sites = json.loads((ROOT / "family.json").read_text())["sites"]
    result = audit(sites, assets)
    summary = report(version, result)
    print(summary)
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as output:
            output.write(summary)
    if result["drift"]:
        notify(version, result["drift"])
    # A blocked request is not confirmed drift, but neither is it a pass.
    return int(bool(result["drift"] or result["blocked"]))


if __name__ == "__main__":
    raise SystemExit(main())
