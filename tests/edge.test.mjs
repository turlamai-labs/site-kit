// Unit tests for the pure parts of edge/worker.js (no Workers runtime needed).
// Run: node --test tests/edge.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';

import worker, { buildRelease, cors, listingFromApi, parseAssetListing, parsePath, releaseFromApi, releaseFromManifest } from '../edge/worker.js';

const ORIGIN = 'https://dl.jrtx.site';

function signedManifest(payload) {
    return { payload: Buffer.from(JSON.stringify(payload)).toString('base64') };
}

const FULCRUM = signedManifest({
    application_id: 'site.jrtx.fulcrum',
    channel: 'stable',
    version: '0.20.0',
    published_at: '2026-12-22T14:31:26Z',
    artifacts: [
        {
            platform: 'windows', architecture: 'x64', installer: 'msi', size: 58825578,
            sha256: 'c0f5'.repeat(16),
            url: 'https://github.com/turlamai-labs/fulcrum/releases/download/v0.20.0/fulcrum-0.20.0-windows-x64.msi'
        },
        {
            // Updater artifacts only: the macOS installer (dmg) is not in it.
            platform: 'macos', architecture: 'arm64', installer: 'zip', size: 33827539,
            sha256: 'e150'.repeat(16),
            url: 'https://github.com/turlamai-labs/fulcrum/releases/download/v0.20.0/fulcrum-0.20.0-macos-arm64.zip'
        },
        // Foreign owner: never republished through this edge.
        {
            platform: 'linux', architecture: 'x64', installer: 'appimage', size: 1,
            url: 'https://github.com/other/fulcrum/releases/download/v0.20.0/x.AppImage'
        }
    ]
});

test('parsePath accepts the three supported shapes', () => {
    assert.deepEqual(parsePath('/turlamai-labs/fulcrum/releases/latest.json'), { kind: 'latest', repo: 'fulcrum' });
    assert.deepEqual(
        parsePath('/turlamai-labs/fulcrum/releases/download/v0.20.0/a.msi'),
        { kind: 'asset', repo: 'fulcrum', tag: 'v0.20.0', file: 'a.msi' }
    );
    assert.deepEqual(
        parsePath('/turlamai-labs/fulcrum/releases/latest/download/update-manifest.json'),
        { kind: 'asset', repo: 'fulcrum', tag: null, file: 'update-manifest.json' }
    );
});

test('parsePath rejects the retired owner namespace', () => {
    // No alias: a previous GitHub owner slug is not served under any shape.
    assert.equal(parsePath('/turlamai/fulcrum/releases/latest.json'), null);
    assert.equal(parsePath('/turlamai/fulcrum/releases/download/v0.20.0/a.msi'), null);
    assert.equal(parsePath('/turlamai/fulcrum/releases/latest/download/update-manifest.json'), null);
});

test('parsePath rejects everything that is not an owner release asset', () => {
    for (const path of [
        '/', '/other/fulcrum/releases/download/v1/a.msi', '/turlamai-labs/fulcrum/archive/refs/heads/main.zip',
        '/turlamai-labs/fulcrum/releases/download/../a.msi', '/turlamai-labs/fulcrum/releases/download/a/..',
        '/turlamai-labs/../releases/latest.json', '/turlamai-labs/fulcrum/releases/download/v1/a b.msi',
        '/turlamai-labs/fulcrum/raw/main/x.md', '/turlamai'
    ]) {
        assert.equal(parsePath(path), null, path);
    }
});

test('releaseFromManifest maps the signed manifest to the GitHub API release shape', () => {
    const release = releaseFromManifest(FULCRUM, 'fulcrum', ORIGIN);
    assert.equal(release.tag_name, 'v0.20.0');
    assert.equal(release.draft, false);
    assert.equal(release.prerelease, false);
    assert.deepEqual(release.assets.map((a) => a.name), [
        'fulcrum-0.20.0-windows-x64.msi', 'fulcrum-0.20.0-macos-arm64.zip'
    ]);
    assert.equal(
        release.assets[0].browser_download_url,
        'https://dl.jrtx.site/turlamai-labs/fulcrum/releases/download/v0.20.0/fulcrum-0.20.0-windows-x64.msi'
    );
    assert.equal(release.assets[0].size, 58825578);
    assert.equal(release.assets[0].sha256, 'c0f5'.repeat(16));
});

test('releaseFromManifest refuses unusable or non-stable manifests', () => {
    assert.equal(releaseFromManifest({ payload: '***' }, 'fulcrum', ORIGIN), null);
    assert.equal(releaseFromManifest({ schema: 1 }, 'fulcrum', ORIGIN), null);
    assert.equal(releaseFromManifest(signedManifest({ channel: 'beta', artifacts: [] }), 'fulcrum', ORIGIN), null);
    // A manifest of another repository must not be republished under this one.
    assert.equal(releaseFromManifest(FULCRUM, 'taskly', ORIGIN), null);
});

test('releaseFromApi rewrites GitHub asset URLs to the edge', () => {
    const release = releaseFromApi({
        tag_name: 'v0.19.0', draft: false, prerelease: false, name: 'Glaze 0.19.0',
        assets: [
            { name: 'glaze-0.19.0-windows-x64.msi', size: 10,
              browser_download_url: 'https://github.com/turlamai-labs/glaze/releases/download/v0.19.0/glaze-0.19.0-windows-x64.msi' },
            { name: 'foreign.zip', size: 10, browser_download_url: 'https://example.com/foreign.zip' }
        ]
    }, 'glaze', ORIGIN);
    assert.equal(release.tag_name, 'v0.19.0');
    assert.deepEqual(release.assets, [{
        name: 'glaze-0.19.0-windows-x64.msi', size: 10,
        browser_download_url: 'https://dl.jrtx.site/turlamai-labs/glaze/releases/download/v0.19.0/glaze-0.19.0-windows-x64.msi'
    }]);
});

test('listingFromApi keeps this repository\'s assets with their ids', () => {
    const listing = listingFromApi({
        tag_name: 'v0.4.0',
        assets: [
            { name: 'gptp-studio-0.4.0-linux-x64.zip', size: 10, id: 736021606,
              browser_download_url: 'https://github.com/turlamai-labs/gptp-studio/releases/download/v0.4.0/gptp-studio-0.4.0-linux-x64.zip' },
            { name: 'foreign.zip', size: 10, id: 1, browser_download_url: 'https://example.com/foreign.zip' }
        ]
    }, 'gptp-studio');
    assert.deepEqual(listing, [{ name: 'gptp-studio-0.4.0-linux-x64.zip', size: 10, id: 736021606 }]);
    assert.deepEqual(listingFromApi({ tag_name: 'x' }, 'gptp-studio'), []);
});

// Shape of GitHub's releases/expanded_assets fragment, with the parts that
// must be ignored (source archive, another tag) mixed in.
const LISTING_HTML = [
    '<a href="/turlamai-labs/fulcrum/archive/refs/tags/v0.20.0.zip">Source code</a>',
    '<li><div><a href="/turlamai-labs/fulcrum/releases/download/v0.20.0/fulcrum-0.20.0-macos-arm64.dmg" rel="nofollow">',
    '<span class="text-bold">fulcrum-0.20.0-macos-arm64.dmg</span></a></div>',
    '<div><span class="color-fg-muted text-right">36.3 MB</span></div></li>',
    '<li><div><a href="/turlamai-labs/fulcrum/releases/download/v0.20.0/fulcrum-0.20.0-windows-x64.msi" rel="nofollow">',
    '</a></div><div><span class="color-fg-muted text-right">56.1 MB</span></div></li>',
    '<li><div><a href="/turlamai-labs/fulcrum/releases/download/v0.20.0/SHA256SUMS" rel="nofollow"></a></div>',
    '<div><span class="color-fg-muted text-right">1.2 KB</span></div></li>',
    '<li><div><a href="/turlamai-labs/fulcrum/releases/download/v0.20.0/update-manifest.json" rel="nofollow"></a></div></li>',
    '<a href="/turlamai-labs/fulcrum/releases/download/v0.19.0/fulcrum-0.19.0-windows-x64.msi">old</a>'
].join('');

test('parseAssetListing keeps only this release, in order, with displayed sizes', () => {
    assert.deepEqual(parseAssetListing(LISTING_HTML, 'fulcrum', 'v0.20.0'), [
        { name: 'fulcrum-0.20.0-macos-arm64.dmg', size: 36300000 },
        { name: 'fulcrum-0.20.0-windows-x64.msi', size: 56100000 },
        { name: 'SHA256SUMS', size: 1200 },
        { name: 'update-manifest.json', size: 0 }
    ]);
});

test('buildRelease lists every asset and prefers manifest metadata where present', () => {
    const manifestRelease = releaseFromManifest(FULCRUM, 'fulcrum', ORIGIN);
    const release = buildRelease('v0.20.0', parseAssetListing(LISTING_HTML, 'fulcrum', 'v0.20.0'),
        manifestRelease, 'fulcrum', ORIGIN);
    assert.equal(release.tag_name, 'v0.20.0');
    assert.equal(release.published_at, '2026-12-22T14:31:26Z');
    assert.deepEqual(release.assets.map((a) => a.name), [
        'fulcrum-0.20.0-macos-arm64.dmg', 'fulcrum-0.20.0-windows-x64.msi', 'SHA256SUMS', 'update-manifest.json'
    ]);
    const msi = release.assets[1];
    assert.equal(msi.size, 58825578); // exact manifest size beats the rounded listing value
    assert.equal(msi.sha256, 'c0f5'.repeat(16));
    assert.equal(msi.platform, 'windows');
    assert.equal(
        msi.browser_download_url,
        'https://dl.jrtx.site/turlamai-labs/fulcrum/releases/download/v0.20.0/fulcrum-0.20.0-windows-x64.msi'
    );
    const dmg = release.assets[0]; // not an updater artifact: listed, no manifest metadata
    assert.equal(dmg.size, 36300000);
    assert.equal(dmg.sha256, undefined);
});

// The websites call the edge from another origin, so a browser checks CORS on
// every answer and sends a preflight for the Accept header first.
const ctx = { waitUntil() {} };

test('a preflight is answered without touching GitHub', async () => {
    const request = new Request('https://dl.jrtx.site/turlamai-labs/fulcrum/releases/latest.json', {
        method: 'OPTIONS',
        headers: { Origin: 'https://fulcrum.jrtx.site', 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'accept' }
    });
    const response = await worker.fetch(request, {}, ctx);
    assert.equal(response.status, 204);
    assert.equal(response.headers.get('Access-Control-Allow-Origin'), '*');
    assert.match(response.headers.get('Access-Control-Allow-Methods'), /GET/);
    assert.match(response.headers.get('Access-Control-Allow-Headers').toLowerCase(), /accept/);
});

test('every answer carries the CORS header a browser needs', async () => {
    const health = await worker.fetch(new Request('https://dl.jrtx.site/', { headers: { Origin: 'https://fulcrum.jrtx.site' } }), {}, ctx);
    assert.equal(health.status, 200);
    assert.equal(health.headers.get('Access-Control-Allow-Origin'), '*');

    const missing = await worker.fetch(new Request('https://dl.jrtx.site/other/thing'), {}, ctx);
    assert.equal(missing.status, 404);
    assert.equal(missing.headers.get('Access-Control-Allow-Origin'), '*');

    const wrongMethod = await worker.fetch(new Request('https://dl.jrtx.site/turlamai-labs/fulcrum/releases/latest.json', { method: 'POST' }), {}, ctx);
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.headers.get('Access-Control-Allow-Origin'), '*');
});

test('a cached response with read-only headers still gets the CORS header', async () => {
    // A fetched response has immutable headers, like one read from the Workers cache.
    const cached = await fetch('data:application/json,{"tag_name":"v1"}');
    assert.throws(() => cached.headers.set('Access-Control-Allow-Origin', '*'));
    const response = cors(cached);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Access-Control-Allow-Origin'), '*');
    assert.deepEqual(await response.json(), { tag_name: 'v1' });
});

// The download resolver in dist/family.js is a browser script; its release-tag
// parser is pure, so it is lifted out of the source text for a unit test.
const familySrc = await readFile(new URL('../dist/family.js', import.meta.url), 'utf8');
function lift(name) {
    const m = familySrc.match(new RegExp('        function ' + name + '\\([^)]*\\) \\{[\\s\\S]*?\\n        \\}'));
    assert.ok(m, name + ' is defined in family.js');
    return m[0];
}
const VER_RE = /^v?(\d+\.\d+\.\d+)$/;
const parserSource = 'var VER_RE = /' + VER_RE.source + '/;\n' + lift('escapeRe') + '\n' + lift('releaseVersion') + '\nreturn releaseVersion;';
const parser = config => new Function('config', parserSource)(config);

test('without tagPrefix only plain version tags resolve', () => {
    const v = parser({});
    assert.equal(v('v1.2.3'), '1.2.3');
    assert.equal(v('1.2.3'), '1.2.3');
    // A repository that ships several release series must not resolve the
    // "latest" release of another series.
    assert.equal(v('desktop-v0.1.1'), null);
    assert.equal(v('cli-v1.1.0'), null);
    assert.equal(v('v1.2.3-rc1'), null);
    assert.equal(v(''), null);
});

test('tagPrefix pins one release series of a multi-product repository', () => {
    const v = parser({ tagPrefix: 'desktop' });
    assert.equal(v('desktop-v0.1.1'), '0.1.1');
    assert.equal(v('cli-v1.1.0'), null);
    assert.equal(v('server-v0.2.8'), null);
    assert.equal(v('v0.1.1'), null);
    assert.equal(v('desktop-v0.1.1-rc1'), null);
    assert.equal(v('desktopx-v0.1.1'), null);
});

test('a tagPrefix is matched literally', () => {
    const v = parser({ tagPrefix: 'desk.top' });
    assert.equal(v('desk.top-v0.1.0'), '0.1.0');
    assert.equal(v('deskXtop-v0.1.0'), null);
});