# Fracital SVG loader

Self-contained SVG document (`index.svg`) and matching HTML fallback (`index.html`) that race clean decoy domains over `/api/ping` and open Fracital in a full-viewport iframe.

## How it works

1. `encode.mjs` takes a list of cloak domains (defaulting to 6 library, literacy, health, and community domains from `~/src/cloaks-fracital`).
2. Each bare hostname is mapped to its per-domain app entry URL using `appPath()` from `src/server/cloak-endpoints.ts`. Plain requests to `/` on those domains stay on their decoy sites; the SVG loader opens the per-domain app entry path directly inside its iframe.
3. The list of URLs is XOR + base64 encoded with a per-build key so no mirror hostname appears in plaintext inside `index.svg` or `index.html`.
4. On load, `index.svg` probes `/api/ping` (CORS `GET`, 800 ms stagger, 8000 ms timeout) starting with the last working mirror saved in `localStorage`, then mounts the first responding mirror inside a full-viewport `<iframe referrerpolicy="no-referrer">`. Passing `?direct` in the query string redirects to the winning mirror instead of iframing it.

## Regenerating locally

```bash
node svg/encode.mjs
```

Override the mirror list or XOR key with environment variables:

```bash
SVG_MIRROR_DOMAINS="grovelandlibraryfriends.org,northcountyliteracyfoundation.org,thrivelearningcommunity.org" node svg/encode.mjs
```

`encode.mjs` checks that every mirror round-trips cleanly, that no plaintext mirror hostname appears in the output, and that no string from `scripts/canary-list.json` leaks into `index.svg` or `index.html`.

## AWS auto-deploy workflow

`.github/workflows/svg-aws-deploy.yml` rebuilds `svg/index.svg` and `svg/index.html` on pushes to `main` (when `svg/**` or `src/server/cloak-endpoints.ts` changes), on a daily 06:00 UTC schedule, and on manual `workflow_dispatch` runs (with an optional `domains` input).

Configure either or both deployment targets in repository Variables and Secrets (`Settings -> Secrets and variables -> Actions`):

### Option A: AWS S3 (+ optional CloudFront)

- Variable `AWS_SVG_BUCKET`: S3 bucket name (required to enable the `deploy-s3` job).
- Variable `AWS_REGION`: AWS region (default `us-east-1`).
- Variable `AWS_SVG_PREFIX`: optional key prefix inside the bucket (default empty, uploads to bucket root).
- Variable `AWS_CLOUDFRONT_DISTRIBUTION_ID`: optional CloudFront distribution ID to invalidate `/index.svg`, `/index.html`, and `/` after upload.
- Auth (pick one):
  - OIDC: Variable `AWS_DEPLOY_ROLE_ARN` (IAM role ARN trusted by GitHub OIDC).
  - Access keys: Secrets `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`.

### Option B: AWS EC2 instance (SSH/rsync)

- Variable `AWS_EC2_HOST`: EC2 public hostname or IP (required to enable the `deploy-ec2` job).
- Secret `AWS_EC2_SSH_KEY`: PEM private key for the deploy user.
- Variable `AWS_EC2_USER`: SSH username (default `ubuntu`).
- Variable `AWS_EC2_PORT`: SSH port (default `22`).
- Variable `AWS_EC2_DIR`: web root on the instance (default `/var/www/svg`).
- Variable `AWS_SVG_HEALTH_URL`: optional HTTPS URL to verify returns HTTP 200 after sync.

### Optional mirror list override

- Variable `SVG_MIRROR_DOMAINS`: comma-separated list of cloak domains to bake into the build instead of the defaults in `svg/encode.mjs`.

## npm + jsDelivr auto-publish workflow

`.github/workflows/svg-npm-publish.yml` rebuilds `svg/pkg/{grid,index}.svg`, checks XML and canaries, auto-bumps the patch version above the latest published version on npm, publishes `svg/pkg` without provenance (so the npm page never links back to this repository), and purges the unpinned jsDelivr cache.

It runs automatically on pushes to `main` touching `svg/encode.mjs`, `svg/pkg/package.json`, `svg/pkg/README.md`, or `src/server/cloak-endpoints.ts`, and on manual `workflow_dispatch` runs.

Required secret in `Settings -> Secrets and variables -> Actions`:

- Secret `NPM_TOKEN`: granular npm access token for `notebook-grid-svg` with 2FA bypass enabled. (Do not use npm Trusted Publishing / OIDC here, because OIDC attaches provenance that links the npm package back to `Fracital/Fracital`.)

