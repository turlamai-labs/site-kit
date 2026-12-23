# Download edge

A Cloudflare Worker bound to `dl.jrtx.site`. It keeps GitHub as the only
place releases are published to, and gives visitors a download path that does
not depend on github.com, which is slow or unreachable from mainland China.

## What it serves

| Route | Behaviour |
| --- | --- |
| `/turlamai/<repo>/releases/latest.json` | The latest stable release in the GitHub API "release" shape: tag and exact sizes/SHA256 from the signed update manifest, plus every asset of the release (the manifest alone lacks the macOS dmg). Cached for 5 minutes. |
| `/turlamai/<repo>/releases/download/<tag>/<file>` | The release asset, streamed from GitHub and cached at the edge for 30 days. |
| `/turlamai/<repo>/releases/latest/download/<file>` | Same, resolved by GitHub's "latest" redirect and cached for 5 minutes. |

Only release assets of the `turlamai` owner are served; every other path is a
404. Nothing is stored: the edge forwards to GitHub and caches the bytes.

`dist/family.js` asks this edge first and falls back to the GitHub API when the
edge is unreachable or has no usable release for a repository.

Integrity is unchanged. Update manifests are Ed25519-signed and list a SHA256
for every artifact, so the applications verify what they download no matter
which host served it.

## One-time setup

1. In Cloudflare, create an API token from the **Edit Cloudflare Workers**
   template and limit its zone resources to `jrtx.site`.
2. Add it to this repository as the `CLOUDFLARE_API_TOKEN` Actions secret.

`.github/workflows/deploy-edge.yml` deploys on every push to `main` that
touches `edge/`, and manually from the Actions tab. Until the secret exists the
workflow is skipped, so `main` stays green.

## Verify

```sh
curl -s https://dl.jrtx.site/turlamai/fulcrum/releases/latest.json | head -c 400
curl -sI https://dl.jrtx.site/turlamai/fulcrum/releases/latest/download/update-manifest.json
curl -sL -o fulcrum.zip https://dl.jrtx.site/turlamai/fulcrum/releases/download/v0.20.0/fulcrum-0.20.0-macos-arm64.zip
sha256sum fulcrum.zip   # must match "sha256" in latest.json
```

## Roll out to the family sites

A kit version change must reach every site: `drift-check.yml` opens an issue
while a deployed site differs from `VERSION`. Do this only after the edge is
live, otherwise each visitor waits for a failed request before the fallback:

```sh
for site in <site repo directories>; do ./sync.sh "$site"; done
```

## Limits and tests

- Workers Free plan: 100,000 requests per day; a download is one request.
- Unit tests for the path rules and manifest mapping: `node --test tests/edge.test.mjs`.
