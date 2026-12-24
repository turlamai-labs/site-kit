"""Regression coverage for byte-exact kit sync checks."""
import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
VERSION = (ROOT / "VERSION").read_text().strip()
STAMP = (
    f"/* site-kit v{VERSION} — generated from github.com/turlamai-labs/site-kit; "
    "do not edit per-site. */\n"
).encode("utf-8")


class AssetContractTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.site = pathlib.Path(self.tmp.name)
        (self.site / "index.html").write_text(
            '<!DOCTYPE html><html data-kit-id="fixture" lang="en"><head>'
            '<link rel="stylesheet" href="family.css">'
            '<script src="family.js" defer></script></head><body>'
            '<h1 data-i18n="title">Example</h1>'
            '<script type="application/json" id="kit-i18n">'
            '{"zh":{"title":"示例"},"en":{"title":"Example"}}'
            '</script></body></html>', encoding="utf-8"
        )
        for name in ("family.css", "family.js"):
            (self.site / name).write_bytes(STAMP + (ROOT / "dist" / name).read_bytes())
        shutil.copytree(ROOT / "dist" / "fonts", self.site / "fonts")
        (self.site / "site-kit.version").write_bytes((VERSION + "\n").encode())

    def check(self):
        return subprocess.run(
            [sys.executable, str(ROOT / "check-site.py"), str(self.site), "fixture"],
            capture_output=True, text=True, encoding="utf-8",
        )

    def test_exact_assets_pass(self):
        result = self.check()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_missing_doctype_fails(self):
        path = self.site / "index.html"
        source = path.read_text(encoding="utf-8")
        path.write_text(source.replace("<!DOCTYPE html>", "", 1), encoding="utf-8")
        result = self.check()
        self.assertEqual(result.returncode, 1)
        self.assertIn("expected one doctype; found 0", result.stdout)

    def test_concatenated_legacy_shell_fails(self):
        path = self.site / "index.html"
        source = path.read_text(encoding="utf-8")
        legacy = '<html><head></head><body><nav>Legacy</nav>'
        path.write_text(source.replace("<!DOCTYPE html>", "<!DOCTYPE html>" + legacy, 1),
                        encoding="utf-8")
        result = self.check()
        self.assertEqual(result.returncode, 1)
        self.assertIn("expected one complete html; found 2 opening", result.stdout)
        self.assertIn("expected one complete head; found 2 opening", result.stdout)
        self.assertIn("expected one complete body; found 2 opening", result.stdout)

    def test_tag_text_in_comments_and_scripts_is_inert(self):
        path = self.site / "index.html"
        source = path.read_text(encoding="utf-8")
        inert = '<!-- <html><head><body> --><script>const markup = "<html><body>";</script>'
        path.write_text(source.replace("</body>", inert + "</body>", 1), encoding="utf-8")
        result = self.check()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_stamped_but_modified_css_fails(self):
        with (self.site / "family.css").open("ab") as out:
            out.write(b"\n/* accidental local override */\n")
        result = self.check()
        self.assertEqual(result.returncode, 1)
        self.assertIn("family.css: differs", result.stdout)

    def test_missing_italic_font_fails(self):
        (self.site / "fonts" / "newsreader-latin-var-italic.woff2").unlink()
        result = self.check()
        self.assertEqual(result.returncode, 1)
        self.assertIn("newsreader-latin-var-italic.woff2 missing", result.stdout)

    def test_modified_font_fails(self):
        (self.site / "fonts" / "inter-latin-var.woff2").write_bytes(b"not a font")
        result = self.check()
        self.assertEqual(result.returncode, 1)
        self.assertIn("inter-latin-var.woff2: differs", result.stdout)

    def test_missing_version_marker_fails(self):
        (self.site / "site-kit.version").unlink()
        result = self.check()
        self.assertEqual(result.returncode, 1)
        self.assertIn("site-kit.version: missing or stale", result.stdout)


    def write_subpage(self, dictionary):
        path = self.site / "articles"
        path.mkdir()
        (path / "index.html").write_text(
            '<html lang="en"><script src="../family.js" defer></script>'
            '<h1 data-i18n="article.title">Article</h1>'
            '<script type="application/json" id="kit-i18n">'
            + dictionary + '</script></html>', encoding="utf-8"
        )

    def test_independent_subpage_dictionary_passes(self):
        self.write_subpage('{"zh":{"article.title":"文章"},"en":{"article.title":"Article"}}')
        result = self.check()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_subpage_missing_key_fails_with_path(self):
        self.write_subpage('{"zh":{"article.title":"文章"},"en":{}}')
        result = self.check()
        self.assertEqual(result.returncode, 1)
        self.assertIn("articles/index.html: i18n[en] missing or invalid key: article.title", result.stdout)

    def test_subpage_cannot_inherit_index_dictionary(self):
        (self.site / "other.html").write_text(
            '<script src="family.js"></script><h1 data-i18n="title">Example</h1>',
            encoding="utf-8"
        )
        result = self.check()
        self.assertEqual(result.returncode, 1)
        self.assertIn("other.html: missing", result.stdout)

    def test_subpage_without_translation_keys_is_inert(self):
        (self.site / "other.html").write_text(
            '<script src="family.js"></script><h1>Example</h1>', encoding="utf-8"
        )
        result = self.check()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

if __name__ == "__main__":
    unittest.main()
