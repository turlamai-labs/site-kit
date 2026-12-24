#!/usr/bin/env python3
"""check-site.py — lint one family site directory against the kit contract.

Usage: check-site.py <site-dir> [repo-name]

Fails (exit 1) on contract violations; warns on softer issues.
"""
import json
from collections import Counter
from html.parser import HTMLParser
import pathlib
import re
import sys

KIT_ROOT = pathlib.Path(__file__).resolve().parent
KIT_VERSION = (KIT_ROOT / "VERSION").read_text().strip()

FAILS = []
WARNS = []


def fail(msg):
    FAILS.append(msg)


def warn(msg):
    WARNS.append(msg)


class DocumentStructure(HTMLParser):
    """Inspect source tags, before the browser silently repairs invalid nesting."""
    def __init__(self):
        super().__init__()
        self.starts = Counter()
        self.ends = Counter()
        self.doctypes = 0

    def handle_decl(self, decl):
        if decl.lower().startswith("doctype "):
            self.doctypes += 1

    def handle_starttag(self, tag, attrs):
        self.starts[tag] += 1

    def handle_endtag(self, tag):
        self.ends[tag] += 1


def check_document_structure(source):
    parser = DocumentStructure()
    parser.feed(source)
    parser.close()
    if parser.doctypes != 1:
        fail(f"index.html: expected one doctype; found {parser.doctypes}")
    for tag in ("html", "head", "body"):
        if parser.starts[tag] != 1 or parser.ends[tag] != 1:
            fail(f"index.html: expected one complete {tag}; found "
                 f"{parser.starts[tag]} opening and {parser.ends[tag]} closing tags")


def main():
    if len(sys.argv) < 2:
        print("usage: check-site.py <site-dir> [repo-name]", file=sys.stderr)
        return 2
    site = pathlib.Path(sys.argv[1]).resolve()
    repo_name = sys.argv[2] if len(sys.argv) > 2 else site.parent.name
    index = site / "index.html"
    if not index.is_file():
        fail(f"{site}: index.html missing")
        report()
        return 1
    html = index.read_text(encoding="utf-8")

    check_document_structure(html)

    # 1. kit wiring
    m = re.search(r'<html[^>]*data-kit-id="([^"]+)"', html)
    if not m:
        fail("index.html: missing data-kit-id on <html>")
    else:
        if m.group(1) != repo_name:
            warn(f'data-kit-id="{m.group(1)}" != repo name "{repo_name}"')
        theme_key = re.search(r'data-kit-theme-key="([^"]+)"', html)
        theme_key = theme_key.group(1) if theme_key else f"{m.group(1)}-theme"
        if theme_key not in html:
            warn(f"theme pre-paint snippet does not reference '{theme_key}'")
    if not re.search(r'<html[^>]*lang="', html):
        fail("index.html: missing lang attribute on <html>")
    if "dataset.theme" not in html and "localStorage.getItem" not in html:
        warn("index.html: no theme pre-paint script found (flash risk)")

    # 2. Verify the exact distribution, not just a claimed version stamp.
    stamp = (
        f"/* site-kit v{KIT_VERSION} — generated from github.com/turlamai-labs/site-kit; "
        "do not edit per-site. */\n"
    ).encode("utf-8")
    for asset in ("family.css", "family.js"):
        p = site / asset
        if not p.is_file():
            fail(f"{asset} missing from site dir")
            continue
        expected = stamp + (KIT_ROOT / "dist" / asset).read_bytes()
        if p.read_bytes() != expected:
            fail(f"{asset}: differs from site-kit v{KIT_VERSION}; re-run sync.sh")
        if asset not in html:
            fail(f"index.html does not reference {asset}")
    marker = site / "site-kit.version"
    if not marker.is_file() or marker.read_bytes() != (KIT_VERSION + "\n").encode("utf-8"):
        fail(f"site-kit.version: missing or stale (expected {KIT_VERSION}); re-run sync.sh")
    for source in sorted((KIT_ROOT / "dist" / "fonts").glob("*.woff2")):
        font = site / "fonts" / source.name
        if not font.is_file():
            fail(f"fonts/{source.name} missing (family sites self-host fonts)")
        elif font.read_bytes() != source.read_bytes():
            fail(f"fonts/{source.name}: differs from dist; re-run sync.sh")

    # 3. Each document owns its own dictionary. family.js reads the
    # dictionary from the current document, never from the site's index.
    def check_dictionary(page, source):
        name = page.relative_to(site).as_posix()
        keys = set(re.findall(r'data-i18n(?:-key|-placeholder)?="([^"]+)"', source))
        blocks = re.findall(
            r'<script type="application/json" id="kit-i18n">(.*?)</script>',
            source, re.S)
        if not blocks:
            if page == index or keys:
                fail(f'{name}: missing <script id="kit-i18n"> dictionary')
            return
        if len(blocks) != 1:
            fail(f"{name}: expected exactly one kit-i18n dictionary")
            return
        try:
            dicts = json.loads(blocks[0])
        except json.JSONDecodeError as e:
            fail(f"{name}: kit-i18n JSON invalid: {e}")
            return
        if not isinstance(dicts, dict):
            fail(f"{name}: kit-i18n must be an object")
            return
        for lang in ("zh", "en"):
            d = dicts.get(lang)
            if not isinstance(d, dict):
                fail(f"{name}: kit-i18n '{lang}' dictionary missing or invalid")
                continue
            for key in sorted(keys):
                if key not in d or not isinstance(d[key], str):
                    fail(f"{name}: i18n[{lang}] missing or invalid key: {key}")
            for key in sorted(d):
                if key not in keys:
                    warn(f"{name}: i18n[{lang}] key unused in markup: {key}")

    check_dictionary(index, html)
    for page in sorted(site.rglob("*.html")):
        if page == index:
            continue
        source = page.read_text(encoding="utf-8", errors="ignore")
        # Pages with their own non-kit engine are outside this contract.
        if re.search(r'<script\b[^>]*\bsrc="[^"]*family\.js(?:\?[^"]*)?"', source):
            check_dictionary(page, source)

    # 4. download contract
    if re.search(r'id="kit-download"', html):
        m = re.search(
            r'<script type="application/json" id="kit-download">(.*?)</script>',
            html, re.S)
        try:
            cfg = json.loads(m.group(1)) if m else None
        except json.JSONDecodeError as e:
            cfg = None
            fail(f"kit-download JSON invalid: {e}")
        if cfg:
            want = f"turlamai-labs/{repo_name}"
            if cfg.get("repo") != want:
                fail(f'kit-download repo "{cfg.get("repo")}" != "{want}"')
            assets = cfg.get("assets") or {}
            if not any(("{" in p and "}" in p) or p for p in assets.values()):
                fail("kit-download: asset patterns empty")
        if re.search(r'releases/download/v?\d+\.\d+', html):
            fail("index.html hardcodes a versioned release URL; the resolver owns links")
    if "data-kit-dl-primary" in html and not re.search(r'id="kit-download"', html):
        fail("primary download CTA present but kit-download config missing")

    # 5. CNAME
    if not (site / "CNAME").is_file():
        warn("CNAME missing (custom-domain sites need it)")

    # 6. No third-party CDNs or web fonts — mainland-safe self-hosting only.
    blob = html
    for extra in site.glob("*.css"):
        blob += extra.read_text(encoding="utf-8", errors="ignore")
    for extra in site.glob("*.js"):
        blob += extra.read_text(encoding="utf-8", errors="ignore")
    for marker in ("fonts.googleapis", "fonts.gstatic", "cdn.jsdelivr",
                   "unpkg.com", "cdnjs.cloudflare", "google-analytics",
                   "googletagmanager"):
        if marker in blob:
            fail(f"external dependency found: {marker} (self-host instead)")

    # 7. site.css presence (per-site sections)
    if not (site / "site.css").is_file():
        warn("site.css missing (per-site sections should live there)")

    report()
    return 1 if FAILS else 0


def report():
    for w in WARNS:
        print(f"WARN: {w}")
    for f in FAILS:
        print(f"FAIL: {f}")
    if not FAILS:
        print("OK")


if __name__ == "__main__":
    sys.exit(main())
