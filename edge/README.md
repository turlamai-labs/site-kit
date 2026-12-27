# Download edge

A Cloudflare Worker bound to `dl.jrtx.site`. It keeps GitHub as the only
place releases are published to, and gives visitors a download path that does
not depend on github.com, which is slow or unreachable from mainland China.

## What it serves

| Route | Behaviour |
| --- | --- |
| `/turlamai-labs/<repo>/releases/latest.json` | The latest stable release (or the newest pre-release while a repository has nothing stable yet) in the GitHub API "release" shape: tag and exact sizes/SHA256 from the signed update manifest, plus every asset of the release (the manifest alone lacks the macOS dmg). Cached for 5 minutes. |
| `/turlamai-labs/<repo>/releases/download/<tag>/<file>` | The release asset, streamed from GitHub and cached at the edge for 30 days. |
| `/turlamai-labs/<repo>/releases/latest/download/<file>` | Same, resolved against GitHub's "latest" release and cached for 5 minutes. |

Only release assets of the `turlamai-labs` owner are served (the previous `turlamai` namespace stays reachable for manifests signed before the rename); every other path is a
404. Nothing is stored outside Cloudflare's cache: the edge forwards to GitHub
and caches the bytes.

`dist/family.js` asks this edge first and falls back to the GitHub API when the
edge is unreachable or has no usable release for a repository. Because that
request comes from the browser on another origin, every answer of the edge
carries CORS headers and answers the preflight directly; without them the
browser drops the answer and every visitor silently falls back to GitHub.

Integrity is unchanged. Update manifests are Ed25519-signed and list a SHA256
for every artifact, so the applications verify what they download no matter
which host served it.

## How it talks to GitHub

GitHub throttles anonymous requests that arrive from Cloudflare's shared
addresses (HTTP 429 and 403 within milliseconds), so the edge authenticates
with a read-only GitHub token and uses the GitHub API for release metadata
and for the signed download URL of each asset. Asset bytes still come from
GitHub's release CDN. Without the token, or when the token may not read a
repository, the edge falls back to anonymous `github.com` requests, which
work from a browser but are unreliable here.

The `turlamai` prefix in every edge URL is a stable namespace, not the GitHub
account name. Before the first request to a repository the edge asks the
GitHub API for the repository's canonical `owner/name` (GitHub redirects a
renamed account or a transferred repository transparently), caches that for a
day and addresses GitHub by it. Neither the websites nor the in-app updaters
have to be redeployed when the repositories move.

A cached copy of a downloaded asset is fetched separately from the copy sent
to the visitor: sharing one stream would tie the cache write to the visitor's
own download speed, and the write is cancelled when it takes too long.

## One-time setup

1. In Cloudflare, create an API token from the **Edit Cloudflare Workers**
   template and limit its zone resources to `jrtx.site`. Add it to this
   repository as the `CLOUDFLARE_API_TOKEN` Actions secret.
2. In GitHub, create a classic personal access token with only the
   **`public_repo`** scope (a fine-grained token scoped to one owner loses
   access when repositories are transferred to another owner, and its
   "Public repositories" option does not grant the asset download API), and
   store it as the Worker's `GITHUB_TOKEN` secret:

   ```sh
   cd edge && printf '%s' '<token>' | npx wrangler secret put GITHUB_TOKEN
   ```

   Worker secrets live with the Worker, not with the code, so the deploy
   workflow never needs the GitHub token.

`.github/workflows/deploy-edge.yml` deploys on every push to `main` that
touches `edge/`, and manually from the Actions tab. Until the Cloudflare
secret exists the workflow is skipped, so `main` stays green.

## Verify

```sh
curl -s https://dl.jrtx.site/turlamai-labs/fulcrum/releases/latest.json | head -c 400
curl -sI https://dl.jrtx.site/turlamai-labs/fulcrum/releases/download/v0.20.0/fulcrum-0.20.0-windows-x64.msi
curl -sL -o fulcrum.zip https://dl.jrtx.site/turlamai-labs/fulcrum/releases/download/v0.20.0/fulcrum-0.20.0-macos-arm64.zip
sha256sum fulcrum.zip   # must match "sha256" in latest.json
```

`npx wrangler tail --format json` shows every upstream call the edge makes,
including a throttled or timed-out GitHub answer.

## Roll out to the family sites

A kit version change must reach every site: `drift-check.yml` opens an issue
while a deployed site differs from `VERSION`. Do this only after the edge is
live, otherwise each visitor waits for a failed request before the fallback:

```sh
for site in <site repo directories>; do ./sync.sh "$site"; done
```

## Limits and tests

- Workers Free plan: 100,000 requests per day; a download is one request.
- GitHub API: 5,000 requests per hour with the token; a cold lookup is one
  or two requests and the answers are cached.
- Unit tests for the path rules and manifest mapping: `node --test tests/edge.test.mjs`.
