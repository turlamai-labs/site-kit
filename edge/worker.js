// Download edge for the jrtx.site product family.
//
// Two jobs, both restricted to release assets of one GitHub owner:
//   /turlamai/<repo>/releases/latest.json
//       API-shaped description of the latest stable release, derived from the
//       signed update manifest shipped with every release. Sites use it instead
//       of api.github.com, which is slow or unreachable from mainland China.
//   /turlamai/<repo>/releases/download/<tag>/<file>   (and .../latest/download/<file>)
//       Streams the GitHub release asset and caches it at the Cloudflare edge.
//
// Integrity is not the edge's job: update manifests are Ed25519-signed and
// carry a SHA256 per artifact, so clients verify whatever they download.

const OWNER = 'turlamai';
const GITHUB = 'https://github.com';
const API = 'https://api.github.com';
const ASSET_TTL = 60 * 60 * 24 * 30; // versioned assets are immutable
const LATEST_TTL = 60 * 5; // "latest" pointers move on every release
const MANIFEST_NAMES = ['update-manifest.json', 'update-stable.json'];
const SEGMENT = /^[A-Za-z0-9._+-]+$/;
const METADATA_TIMEOUT_MS = 8000;

// ---- pure helpers (unit-tested in tests/edge.test.mjs) ----

function isSegment(value) {
    return typeof value === 'string' && SEGMENT.test(value) && value !== '.' && value !== '..';
}

// Classifies a request path. Returns null for anything outside the owner's
// release assets, so the edge can never act as an open proxy.
export function parsePath(pathname) {
    const parts = pathname.split('/').filter(Boolean);
    if (parts[0] !== OWNER || !isSegment(parts[1])) return null;
    const repo = parts[1];
    const tail = parts.slice(2);
    if (tail.length === 2 && tail[0] === 'releases' && tail[1] === 'latest.json') {
        return { kind: 'latest', repo };
    }
    if (tail.length === 4 && tail[0] === 'releases' && tail[1] === 'download'
        && isSegment(tail[2]) && isSegment(tail[3])) {
        return { kind: 'asset', repo, tag: tail[2], file: tail[3] };
    }
    if (tail.length === 4 && tail[0] === 'releases' && tail[1] === 'latest'
        && tail[2] === 'download' && isSegment(tail[3])) {
        return { kind: 'asset', repo, tag: null, file: tail[3] };
    }
    return null;
}

function decodePayload(base64) {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return JSON.parse(new TextDecoder().decode(bytes));
}

function mirrorAssetUrl(origin, repo, tag, file) {
    return origin + '/' + OWNER + '/' + repo + '/releases/download/' + tag + '/' + file;
}

function isOwnerRepo(pathname, repo) {
    const parts = pathname.split('/').filter(Boolean);
    return parts.length === 6 && parts[0] === OWNER && parts[1] === repo
        && parts[2] === 'releases' && parts[3] === 'download'
        && isSegment(parts[4]) && isSegment(parts[5]);
}

// Converts a signed update manifest into the GitHub API "release" shape that
// the site-kit download resolver already understands. Returns null when the
// manifest is unusable or is not a stable release.
export function releaseFromManifest(manifest, repo, origin) {
    if (!manifest || typeof manifest.payload !== 'string') return null;
    let payload;
    try {
        payload = decodePayload(manifest.payload);
    } catch (err) {
        return null;
    }
    if (!payload || payload.channel !== 'stable') return null;
    const assets = [];
    let tag = null;
    for (const artifact of Array.isArray(payload.artifacts) ? payload.artifacts : []) {
        if (!artifact || typeof artifact.url !== 'string') continue;
        const url = new URL(artifact.url);
        if (!isOwnerRepo(url.pathname, repo)) continue;
        const parts = url.pathname.split('/').filter(Boolean);
        tag = parts[4];
        assets.push({
            name: parts[5],
            size: artifact.size,
            platform: artifact.platform,
            architecture: artifact.architecture,
            installer: artifact.installer,
            sha256: artifact.sha256,
            browser_download_url: mirrorAssetUrl(origin, repo, tag, parts[5])
        });
    }
    if (!assets.length) return null;
    return {
        tag_name: tag,
        name: payload.version,
        published_at: payload.published_at,
        draft: false,
        prerelease: false,
        assets
    };
}

// Fallback for releases without a manifest: rewrites the GitHub API release
// object so every asset URL points at the edge instead of github.com.
export function releaseFromApi(apiRelease, repo, origin) {
    if (!apiRelease || typeof apiRelease.tag_name !== 'string') return null;
    const assets = (Array.isArray(apiRelease.assets) ? apiRelease.assets : [])
        .filter((a) => a && typeof a.browser_download_url === 'string'
            && isOwnerRepo(new URL(a.browser_download_url).pathname, repo))
        .map((a) => {
            const parts = new URL(a.browser_download_url).pathname.split('/').filter(Boolean);
            return {
                name: a.name || parts[5],
                size: a.size,
                browser_download_url: mirrorAssetUrl(origin, repo, parts[4], parts[5])
            };
        });
    return {
        tag_name: apiRelease.tag_name,
        name: apiRelease.name,
        published_at: apiRelease.published_at,
        draft: Boolean(apiRelease.draft),
        prerelease: Boolean(apiRelease.prerelease),
        assets
    };
}

// Extracts the complete asset list of one release from GitHub's
// "expanded_assets" HTML fragment (public, no API rate limit). The update
// manifest only lists what the updater needs (e.g. macOS zip, not dmg), so the
// website's download patterns must be matched against the real asset list.
// Sizes are the rounded values GitHub displays; the manifest supplies exact
// ones where it has them.
export function parseAssetListing(html, repo, tag) {
    const prefix = '/' + OWNER + '/' + repo + '/releases/download/' + tag + '/';
    const links = Array.from(html.matchAll(/href="(\/[^"]+)"/g))
        .filter((m) => m[1].startsWith(prefix))
        .map((m) => ({ index: m.index, name: decodeURIComponent(m[1].slice(prefix.length)) }))
        .filter((l) => isSegment(l.name));
    const units = { Bytes: 1, KB: 1e3, MB: 1e6, GB: 1e9 };
    const sizes = Array.from(html.matchAll(/>\s*(\d+(?:\.\d+)?)\s*(Bytes|KB|MB|GB)\s*</g))
        .map((m) => ({ index: m.index, bytes: Math.round(parseFloat(m[1]) * units[m[2]]) }));
    return links.map((link, i) => {
        const next = i + 1 < links.length ? links[i + 1].index : Infinity;
        const size = sizes.find((s) => s.index > link.index && s.index < next);
        return { name: link.name, size: size ? size.bytes : 0 };
    });
}

// Joins the manifest's artifact metadata with the full asset listing.
export function buildRelease(tag, listing, manifestRelease, repo, origin) {
    const byName = new Map((manifestRelease ? manifestRelease.assets : []).map((a) => [a.name, a]));
    const assets = listing.map((entry) => {
        const known = byName.get(entry.name);
        return {
            name: entry.name,
            size: (known && known.size) || entry.size,
            platform: known && known.platform,
            architecture: known && known.architecture,
            installer: known && known.installer,
            sha256: known && known.sha256,
            browser_download_url: mirrorAssetUrl(origin, repo, tag, entry.name)
        };
    });
    return {
        tag_name: tag,
        name: (manifestRelease && manifestRelease.name) || tag,
        published_at: manifestRelease && manifestRelease.published_at,
        draft: false,
        prerelease: false,
        assets
    };
}

// ---- request handling ----

function text(status, body) {
    return new Response(body, {
        status,
        headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }
    });
}

async function upstream(url, options) {
    const init = { redirect: options.redirect || 'follow', headers: { 'User-Agent': 'jrtx-download-edge' } };
    if (options.headers) Object.assign(init.headers, options.headers);
    if (options.timeoutMs) init.signal = AbortSignal.timeout(options.timeoutMs);
    const response = await fetch(url, init);
    // Release unused bodies (errors, redirects), never a 206 range answer.
    if (response.status !== 200 && response.status !== 206 && response.body) response.body.cancel();
    return response;
}

async function handleLatest(request, ctx, repo, origin) {
    const cache = caches.default;
    const key = new Request(origin + '/' + OWNER + '/' + repo + '/releases/latest.json');
    const hit = await cache.match(key);
    if (hit) return hit;

    // The manifest names the tag and carries exact metadata for the updater's
    // own artifacts; releases without one (framework pages) get the tag from
    // GitHub's "latest" redirect instead.
    let manifestRelease = null;
    for (const name of MANIFEST_NAMES) {
        const response = await upstream(
            GITHUB + '/' + OWNER + '/' + repo + '/releases/latest/download/' + name,
            { timeoutMs: METADATA_TIMEOUT_MS }
        );
        if (response.status !== 200) continue;
        manifestRelease = releaseFromManifest(await response.json(), repo, origin);
        if (manifestRelease) break;
    }

    let tag = manifestRelease ? manifestRelease.tag_name : null;
    if (!tag) {
        const response = await upstream(GITHUB + '/' + OWNER + '/' + repo + '/releases/latest',
            { redirect: 'manual', timeoutMs: METADATA_TIMEOUT_MS });
        const match = (response.headers.get('location') || '').match(/\/releases\/tag\/([^/?#]+)$/);
        const candidate = match ? decodeURIComponent(match[1]) : '';
        if (isSegment(candidate)) tag = candidate;
    }
    if (!tag) return text(404, 'release not found');

    // Full asset list of that release; the manifest alone is not enough for
    // the website (it has no macOS dmg, for example).
    let listing = [];
    const page = await upstream(
        GITHUB + '/' + OWNER + '/' + repo + '/releases/expanded_assets/' + tag,
        { timeoutMs: METADATA_TIMEOUT_MS }
    );
    if (page.status === 200) listing = parseAssetListing(await page.text(), repo, tag);

    let release;
    if (listing.length) {
        release = buildRelease(tag, listing, manifestRelease, repo, origin);
    } else if (manifestRelease) {
        release = manifestRelease;
    } else {
        // Last resort for a release without a manifest when the listing is
        // unavailable. Unauthenticated API calls are rate limited per source
        // address, so callers must still be able to fall back to GitHub.
        const response = await upstream(
            API + '/repos/' + OWNER + '/' + repo + '/releases/latest',
            { timeoutMs: METADATA_TIMEOUT_MS, headers: { Accept: 'application/vnd.github+json' } }
        );
        if (response.status !== 200) return text(404, 'release not found');
        release = releaseFromApi(await response.json(), repo, origin);
    }
    if (!release || !release.assets.length) return text(404, 'release not found');

    const response = new Response(JSON.stringify(release), {
        headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'public, max-age=' + LATEST_TTL
        }
    });
    ctx.waitUntil(cache.put(key, response.clone()));
    return response;
}

async function handleAsset(request, ctx, repo, tag, file, origin) {
    const versioned = tag !== null;
    const ttl = versioned ? ASSET_TTL : LATEST_TTL;
    const range = request.headers.get('Range');
    const cache = caches.default;
    // The stable URL is the cache key; GitHub redirects to a signed URL that
    // changes per request, which would never hit if used as the key.
    const key = new Request(
        origin + '/' + OWNER + '/' + repo + '/releases/download/' + (versioned ? tag : 'latest') + '/' + file
    );

    if (versioned && !range) {
        const hit = await cache.match(key);
        if (hit) {
            return request.method === 'HEAD' ? new Response(null, { status: hit.status, headers: hit.headers }) : hit;
        }
    }

    const rangeHeaders = range ? { Range: range } : undefined;
    let response = await upstream(
        GITHUB + '/' + OWNER + '/' + repo + '/releases/'
            + (versioned ? 'download/' + tag : 'latest/download') + '/' + file,
        { redirect: 'manual', headers: rangeHeaders }
    );
    if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        if (!location) return text(502, 'bad upstream redirect');
        response = await upstream(new URL(location, GITHUB).href, { headers: rangeHeaders });
    }
    if (response.status !== 200 && response.status !== 206) {
        return text(response.status === 404 ? 404 : 502, 'asset unavailable');
    }

    const headers = new Headers();
    for (const name of ['Content-Type', 'Content-Length', 'Content-Range', 'Content-Disposition', 'ETag']) {
        const value = response.headers.get(name);
        if (value) headers.set(name, value);
    }
    if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/octet-stream');
    if (!headers.has('Content-Disposition')) headers.set('Content-Disposition', 'attachment; filename="' + file + '"');
    headers.set('Cache-Control', 'public, max-age=' + ttl);
    headers.set('X-Content-Type-Options', 'nosniff');

    const asset = new Response(request.method === 'HEAD' ? null : response.body, {
        status: response.status,
        headers
    });
    if (versioned && !range && response.status === 200) {
        ctx.waitUntil(cache.put(key, asset.clone()));
    }
    return asset;
}

export default {
    async fetch(request, env, ctx) {
        const url = new URL(request.url);
        if (url.pathname === '/') return text(200, 'jrtx.site download edge\n');
        if (request.method !== 'GET' && request.method !== 'HEAD') {
            return text(405, 'method not allowed');
        }
        const route = parsePath(url.pathname);
        if (!route) return text(404, 'not found');
        if (route.kind === 'latest') return handleLatest(request, ctx, route.repo, url.origin);
        return handleAsset(request, ctx, route.repo, route.tag, route.file, url.origin);
    }
};
