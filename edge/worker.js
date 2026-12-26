// Download edge for the jrtx.site product family.
//
// Two jobs, both restricted to release assets of one GitHub owner:
//   /turlamai-labs/<repo>/releases/latest.json
//       API-shaped description of the latest stable release, derived from the
//       signed update manifest shipped with every release. Sites use it instead
//       of api.github.com, which is slow or unreachable from mainland China.
//   /turlamai-labs/<repo>/releases/download/<tag>/<file>   (and .../latest/download/<file>)
//       Streams the GitHub release asset and caches it at the Cloudflare edge.
//
// OWNER is the edge namespace that every site and updater ships. The
// GitHub-side owner/name is resolved through the GitHub API once a day per
// repository (following GitHub's own redirect), so an account rename or a
// repository transfer never breaks the mirror and no URL has to be redeployed.
// There is no alias for a previous namespace: a retired owner slug is simply
// not served.
//
// GitHub throttles anonymous requests that arrive from Cloudflare's shared
// addresses (HTTP 429/403), so the edge authenticates with a read-only token
// (secret GITHUB_TOKEN) and talks to the GitHub API; asset bytes still come
// from GitHub's release CDN through the signed URL the API hands out.
// Without a token (or when the token may not read a repository) the edge falls
// back to anonymous github.com requests, which work but are unreliable.
//
// Integrity is not the edge's job: update manifests are Ed25519-signed and
// carry a SHA256 per artifact, so clients verify whatever they download.

const OWNER = 'turlamai-labs';
const GITHUB = 'https://github.com';
const API = 'https://api.github.com';
const ASSET_TTL = 60 * 60 * 24 * 30; // versioned assets are immutable
const LATEST_TTL = 60 * 5; // "latest" pointers move on every release
const TAG_TTL = 60 * 60 * 24; // a published tag's asset list does not change
const CANON_TTL = 60 * 60 * 24; // canonical owner/name of a repository
const MANIFEST_NAMES = ['update-manifest.json', 'update-stable.json'];
const SEGMENT = /^[A-Za-z0-9._+-]+$/;
const METADATA_TIMEOUT_MS = 8000;
// repo -> { slug, status }: GitHub-side "owner/name" and the API status the
// configured token got for that repository (200 = token may read it).
const CANON = {};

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

// GitHub-side owner/name of a repository (see resolveCanonical).
function ghSlug(repo) {
    return (CANON[repo] && CANON[repo].slug) || OWNER + '/' + repo;
}

function canonOwner(repo) {
    return ghSlug(repo).split('/')[0];
}

// True for an asset path of this repository: in the edge namespace, or under
// the canonical GitHub owner (what the GitHub API returns today).
function isOwnerRepo(pathname, repo) {
    const parts = pathname.split('/').filter(Boolean);
    return parts.length === 6
        && (parts[0] === OWNER || parts[0] === canonOwner(repo))
        && parts[1] === repo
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

// Keeps the assets of a GitHub API release object that belong to this
// repository, carrying the asset id the download route needs.
export function listingFromApi(apiRelease, repo) {
    if (!apiRelease || !Array.isArray(apiRelease.assets)) return [];
    return apiRelease.assets
        .filter((a) => a && typeof a.browser_download_url === 'string'
            && isOwnerRepo(new URL(a.browser_download_url).pathname, repo))
        .map((a) => ({ name: a.name, size: a.size, id: a.id }));
}

// Extracts the complete asset list of one release from GitHub's
// "expanded_assets" HTML fragment (public, no API rate limit). The update
// manifest only lists what the updater needs (e.g. macOS zip, not dmg), so the
// website's download patterns must be matched against the real asset list.
// Sizes are the rounded values GitHub displays; the manifest supplies exact
// ones where it has them.
export function parseAssetListing(html, repo, tag) {
    const prefix = '/' + ghSlug(repo) + '/releases/download/' + tag + '/';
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
export function buildRelease(tag, listing, manifestRelease, repo, origin, prerelease) {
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
        prerelease: Boolean(prerelease),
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

// GitHub refused or was slow: callers retry shortly; the website falls back to
// GitHub for this request. Never cached.
function unavailable() {
    return new Response('upstream unavailable', {
        status: 502,
        headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'Retry-After': '30' }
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

// GitHub API call, authenticated when a token is given. `octet` asks for the
// asset bytes (a 302 to the signed CDN URL when redirect is manual, the bytes
// when followed).
function api(token, path, options) {
    const headers = {
        Accept: options.octet ? 'application/octet-stream' : 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28'
    };
    if (token) headers.Authorization = 'Bearer ' + token;
    if (options.headers) Object.assign(headers, options.headers);
    return upstream(API + path, { redirect: options.redirect, headers, timeoutMs: options.timeoutMs });
}

function latestKey(origin, repo) {
    return new Request(origin + '/' + OWNER + '/' + repo + '/releases/latest.json');
}

// Cache key for a release's raw API description (asset ids by name).
function tagKey(origin, repo, tag) {
    return new Request(origin + '/' + OWNER + '/' + repo + '/releases/tag/' + (tag || 'latest') + '.json');
}

// Cache key for the canonical owner/name of a repository.
function canonKey(origin, repo) {
    return new Request(origin + '/' + OWNER + '/' + repo + '/releases/canonical.json');
}

function cachedJson(body, ttl) {
    return new Response(body, { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=' + ttl } });
}

// Resolves the GitHub-side owner/name of a repository and whether the token may
// read it. GitHub answers a renamed or transferred repository with a redirect
// to its canonical path, which fetch follows; the token check rides along for
// free. A token without access to the repository (e.g. scoped to the previous
// owner) yields a non-200 status and the request is served anonymously.
// Successful resolutions are cached for a day, failures only for LATEST_TTL.
async function resolveCanonical(ctx, token, repo, origin) {
    const key = canonKey(origin, repo);
    const hit = await caches.default.match(key);
    if (hit) {
        const raw = await hit.text();
        let cached = null;
        try {
            cached = JSON.parse(raw);
        } catch (err) {
            cached = null;
        }
        if (cached && typeof cached.slug === 'string') {
            CANON[repo] = cached;
            return;
        }
    }
    const entry = { slug: OWNER + '/' + repo, status: 0 };
    try {
        let response = await api(token, '/repos/' + OWNER + '/' + repo, { timeoutMs: METADATA_TIMEOUT_MS });
        console.log('canonical ' + repo + ' -> ' + response.status);
        entry.status = response.status;
        // The token may not read it: learn the canonical slug anonymously so the
        // anonymous path still addresses the right repository.
        if (response.status !== 200 && token) {
            response = await api('', '/repos/' + OWNER + '/' + repo, { timeoutMs: METADATA_TIMEOUT_MS });
        }
        if (response.status === 200) {
            const meta = await response.json();
            if (typeof meta.full_name === 'string' && meta.full_name.includes('/')) entry.slug = meta.full_name;
        }
    } catch (err) {
        console.log('canonical ' + repo + ' failed: ' + (err && err.message));
    }
    CANON[repo] = entry;
    ctx.waitUntil(caches.default.put(key, cachedJson(JSON.stringify(entry), entry.status === 200 ? CANON_TTL : LATEST_TTL)));
}

// Fetches (or takes from cache) the API description of "latest" or of one tag.
async function releaseMeta(ctx, token, repo, tag, origin) {
    const key = tagKey(origin, repo, tag);
    const hit = await caches.default.match(key);
    if (hit) return { release: await hit.json(), cached: true };
    const path = '/repos/' + ghSlug(repo) + '/releases/' + (tag ? 'tags/' + encodeURIComponent(tag) : 'latest');
    let response = await api(token, path, { timeoutMs: METADATA_TIMEOUT_MS });
    console.log('api ' + repo + ' ' + (tag || 'latest') + ' -> ' + response.status);
    // GitHub's "latest" ignores pre-releases. A repository whose only release
    // is a pre-release (the family's first release always is) has no "latest",
    // so the newest published release stands in for it.
    if (!tag && response.status === 404) {
        response = await api(token, '/repos/' + ghSlug(repo) + '/releases?per_page=1', { timeoutMs: METADATA_TIMEOUT_MS });
        console.log('api ' + repo + ' newest -> ' + response.status);
        if (response.status === 200) {
            const newest = (await response.json())[0];
            if (!newest || newest.draft) return null;
            const body = JSON.stringify(newest);
            ctx.waitUntil(caches.default.put(key, cachedJson(body, LATEST_TTL)));
            return { release: newest, cached: false };
        }
        return null;
    }
    if (response.status !== 200) return null;
    const body = await response.text();
    ctx.waitUntil(caches.default.put(key, cachedJson(body, tag ? TAG_TTL : LATEST_TTL)));
    return { release: JSON.parse(body), cached: false };
}

async function handleLatestApi(ctx, repo, origin, token) {
    try {
        const meta = await releaseMeta(ctx, token, repo, null, origin);
        if (!meta) return text(404, 'release not found');
        const apiRelease = meta.release;

        // The signed manifest carries exact sizes and hashes for the updater's
        // own artifacts; it is itself a release asset.
        let manifestRelease = null;
        const manifestAsset = apiRelease.assets.find((a) => MANIFEST_NAMES.includes(a.name));
        if (manifestAsset) {
            try {
                const response = await api(token, '/repos/' + ghSlug(repo) + '/releases/assets/' + manifestAsset.id,
                    { octet: true, timeoutMs: METADATA_TIMEOUT_MS });
                if (response.status === 200) manifestRelease = releaseFromManifest(await response.json(), repo, origin);
            } catch (err) {
                console.log('manifest ' + repo + ' skipped: ' + err.message);
            }
        }

        const listing = listingFromApi(apiRelease, repo);
        if (!listing.length) return text(404, 'release not found');
        const release = buildRelease(apiRelease.tag_name, listing, manifestRelease, repo, origin, apiRelease.prerelease);
        const response = new Response(JSON.stringify(release), {
            headers: {
                'Content-Type': 'application/json; charset=utf-8',
                'Cache-Control': 'public, max-age=' + LATEST_TTL
            }
        });
        ctx.waitUntil(caches.default.put(latestKey(origin, repo), response.clone()));
        return response;
    } catch (err) {
        console.log('latest ' + repo + ' failed: ' + (err && err.name) + ' ' + (err && err.message));
        return unavailable();
    }
}

// Anonymous path, used when no token is configured. Every upstream call is
// logged (wrangler tail) so a GitHub throttle or timeout can be told apart
// from a missing release.
async function handleLatestAnonymous(ctx, repo, origin) {
    try {
        // The manifest names the tag and carries exact metadata for the updater's
        // own artifacts; releases without one (framework pages) get the tag from
        // GitHub's "latest" redirect instead.
        let manifestRelease = null;
        for (const name of MANIFEST_NAMES) {
            const response = await upstream(
                GITHUB + '/' + ghSlug(repo) + '/releases/latest/download/' + name,
                { timeoutMs: METADATA_TIMEOUT_MS }
            );
            console.log('manifest ' + repo + ' ' + name + ' -> ' + response.status);
            if (response.status !== 200) continue;
            manifestRelease = releaseFromManifest(await response.json(), repo, origin);
            if (manifestRelease) break;
        }

        let tag = manifestRelease ? manifestRelease.tag_name : null;
        let prerelease = false;
        let response = null;
        if (!tag) {
            response = await upstream(GITHUB + '/' + ghSlug(repo) + '/releases/latest',
                { redirect: 'manual', timeoutMs: METADATA_TIMEOUT_MS });
            const location = response.headers.get('location') || '';
            const match = location.match(/\/releases\/tag\/([^/?#]+)$/);
            const candidate = match ? decodeURIComponent(match[1]) : '';
            if (isSegment(candidate)) tag = candidate;
            console.log('latest redirect ' + repo + ' -> ' + response.status + ' ' + location + ' tag=' + tag);
            // Only pre-releases published so far: GitHub sends no "latest" tag.
            // The API path knows the newest published release instead.
            if (!tag && response.status !== 429 && response.status !== 403) {
                const meta = await releaseMeta(ctx, '', repo, null, origin);
                if (meta && meta.release && typeof meta.release.tag_name === 'string') {
                    tag = meta.release.tag_name;
                    prerelease = Boolean(meta.release.prerelease);
                }
            }
        }
        // A GitHub throttle is a transient failure, not a missing release: the
        // website and updaters retry or fall back to GitHub on a 502.
        if (!tag) {
            return response && (response.status === 429 || response.status === 403)
                ? unavailable()
                : text(404, 'release not found');
        }

        // Full asset list of that release; the manifest alone is not enough for
        // the website (it has no macOS dmg, for example).
        let listing = [];
        const page = await upstream(
            GITHUB + '/' + ghSlug(repo) + '/releases/expanded_assets/' + tag,
            { timeoutMs: METADATA_TIMEOUT_MS }
        );
        console.log('expanded_assets ' + repo + ' ' + tag + ' -> ' + page.status);
        if (page.status === 200) listing = parseAssetListing(await page.text(), repo, tag);

        let release;
        if (listing.length) {
            release = buildRelease(tag, listing, manifestRelease, repo, origin, prerelease);
        } else if (manifestRelease) {
            release = manifestRelease;
        } else {
            // Last resort for a release without a manifest when the listing is
            // unavailable. Unauthenticated API calls are rate limited per source
            // address, so callers must still be able to fall back to GitHub.
            const meta = await releaseMeta(ctx, '', repo, tag, origin);
            console.log('api fallback ' + repo + ' -> ' + (meta ? 200 : 'miss'));
            if (!meta) return unavailable();
            release = releaseFromApi(meta.release, repo, origin);
        }
        if (!release || !release.assets.length) return text(404, 'release not found');

        const out = new Response(JSON.stringify(release), {
            headers: {
                'Content-Type': 'application/json; charset=utf-8',
                'Cache-Control': 'public, max-age=' + LATEST_TTL
            }
        });
        ctx.waitUntil(caches.default.put(latestKey(origin, repo), out.clone()));
        return out;
    } catch (err) {
        console.log('latest ' + repo + ' failed: ' + (err && err.name) + ' ' + (err && err.message));
        return unavailable();
    }
}

async function handleLatest(request, ctx, repo, origin, token) {
    const hit = await caches.default.match(latestKey(origin, repo));
    if (hit) return hit;
    return token ? handleLatestApi(ctx, repo, origin, token) : handleLatestAnonymous(ctx, repo, origin);
}

function assetResponse(request, response, file, ttl) {
    const headers = new Headers();
    for (const name of ['Content-Type', 'Content-Length', 'Content-Range', 'Content-Disposition', 'ETag']) {
        const value = response.headers.get(name);
        if (value) headers.set(name, value);
    }
    if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/octet-stream');
    if (!headers.has('Content-Disposition')) headers.set('Content-Disposition', 'attachment; filename="' + file + '"');
    headers.set('Cache-Control', 'public, max-age=' + ttl);
    headers.set('X-Content-Type-Options', 'nosniff');
    return new Response(request.method === 'HEAD' ? null : response.body, {
        status: response.status,
        headers
    });
}

// Streams one release asset through the GitHub API: resolves the asset id,
// follows the API's 302 to the signed CDN URL, then caches the bytes.
async function handleAssetApi(request, ctx, token, repo, tag, file, origin) {
    const versioned = tag !== null;
    const cache = caches.default;
    // The stable URL is the cache key; GitHub redirects to a signed URL that
    // changes per request, which would never hit if used as the key.
    const key = new Request(
        origin + '/' + OWNER + '/' + repo + '/releases/download/' + (versioned ? tag : 'latest') + '/' + file
    );
    const range = request.headers.get('Range');
    if (versioned && !range) {
        const hit = await cache.match(key);
        if (hit) return request.method === 'HEAD' ? new Response(null, { status: hit.status, headers: hit.headers }) : hit;
    }

    try {
        const meta = await releaseMeta(ctx, token, repo, tag, origin);
        const entry = meta && meta.release && Array.isArray(meta.release.assets)
            ? meta.release.assets.find((a) => a && a.name === file)
            : null;
        if (!entry) return text(404, 'asset not found');

        const rangeHeaders = range ? { Range: range } : {};
        let response = await api(token, '/repos/' + ghSlug(repo) + '/releases/assets/' + entry.id,
            { redirect: 'manual', octet: true, headers: rangeHeaders });
        if (response.status >= 300 && response.status < 400) {
            const location = response.headers.get('location');
            if (!location) return unavailable();
            // Only a GET carries a body worth caching (a HEAD answer must never
            // be stored or every later download would receive empty bytes). The
            // cached copy is fetched separately: teeing one stream would tie
            // the cache write to the client's download speed, and a slow client
            // makes the write exceed waitUntil's budget.
            const cacheable = versioned && !range && request.method === 'GET';
            let copy = null;
            if (cacheable) [response, copy] = await Promise.all([upstream(location, {}), upstream(location, {})]);
            else response = await upstream(location, { headers: rangeHeaders });
            if (copy) {
                if (copy.status === 200) {
                    ctx.waitUntil(cache.put(key, assetResponse(request, copy, file, ASSET_TTL)).then(
                        () => console.log('cached ' + repo + '/' + file),
                        (err) => console.log('cache put ' + repo + '/' + file + ' failed: ' + err.message)
                    ));
                } else if (copy.body) copy.body.cancel();
            }
        }
        if (response.status !== 200 && response.status !== 206) {
            return text(response.status === 404 ? 404 : 502, 'asset unavailable');
        }

        return assetResponse(request, response, file, versioned ? ASSET_TTL : LATEST_TTL);
    } catch (err) {
        console.log('asset ' + repo + '/' + file + ' failed: ' + (err && err.name) + ' ' + (err && err.message));
        return unavailable();
    }
}

async function handleAssetAnonymous(request, ctx, repo, tag, file, origin) {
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
        GITHUB + '/' + ghSlug(repo) + '/releases/'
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

    const asset = assetResponse(request, response, file, ttl);
    // Only a GET carries a body worth caching (see handleAssetApi).
    if (versioned && !range && response.status === 200 && request.method === 'GET') {
        ctx.waitUntil(cache.put(key, asset.clone()));
    }
    return asset;
}

// The family websites read release metadata from the browser on another
// origin, so every answer carries CORS headers and a preflight (sent because
// the websites ask for a JSON Accept header) is answered directly.
function preflight() {
    return new Response(null, {
        status: 204,
        headers: {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
            'Access-Control-Allow-Headers': 'Accept, Range, If-None-Match',
            'Access-Control-Max-Age': '86400'
        }
    });
}

// A response taken from the cache has read-only headers, so the headers are
// copied into a new response instead of being written onto the cached one.
export function cors(response) {
    const headers = new Headers(response.headers);
    headers.set('Access-Control-Allow-Origin', '*');
    headers.set('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Content-Disposition, ETag');
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export default {
    async fetch(request, env, ctx) {
        try {
            return await handle(request, env, ctx);
        } catch (err) {
            // A bug in the edge must surface as a retryable failure, never as a
            // stack trace or a false "release not found".
            console.log('edge error: ' + (err && err.stack || err));
            return unavailable();
        }
    }
};

async function handle(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return preflight();
    if (url.pathname === '/') return cors(text(200, 'jrtx.site download edge\n'));
    if (request.method !== 'GET' && request.method !== 'HEAD') {
        return cors(text(405, 'method not allowed'));
    }
    const route = parsePath(url.pathname);
    if (!route) return cors(text(404, 'not found'));
    const token = env.GITHUB_TOKEN || '';
    await resolveCanonical(ctx, token, route.repo, url.origin);
    // The API is used only when the token may read this repository; otherwise
    // the anonymous path serves public data without burning API quota on 404s.
    const apiToken = token && CANON[route.repo] && CANON[route.repo].status === 200 ? token : '';
    const response = route.kind === 'latest'
        ? await handleLatest(request, ctx, route.repo, url.origin, apiToken)
        : apiToken
            ? await handleAssetApi(request, ctx, apiToken, route.repo, route.tag, route.file, url.origin)
            : await handleAssetAnonymous(request, ctx, route.repo, route.tag, route.file, url.origin);
    return cors(response);
}
