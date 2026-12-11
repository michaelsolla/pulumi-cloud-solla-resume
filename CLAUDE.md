# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A portfolio resume site (`https://resume.solla.app`): one tiny Node container in `app/`, deployed to **Google Cloud Run** with **Pulumi TypeScript**. The same container also runs on a local **kind** cluster and an on-demand **GKE Autopilot** lab. The repo is deliberately Pulumi-first and GCP-first; `docs/PLAN.md` holds the roadmap and what is out of scope.

GCP project `pulumi-gcp-ed-msolla`, region `us-central1`. Pulumi state lives in Pulumi Cloud.

## Commands

There are no tests or linters. Each Pulumi project is its own npm package; type-check with `npm run build` (runs `tsc`) inside it.

```bash
# Run the app locally (no deps; serves on $PORT, default 8080)
node app/server.js

# Cloud Run stack (production)
cd infra && npm install && pulumi stack select dev && pulumi preview

# Local kind cluster (requires kind + Docker running)
./scripts/k8s-up.sh            # creates cluster, inits/selects stack "local", pulumi up
./scripts/k8s-down.sh [--cluster]

# GKE Autopilot lab (costs money while up; tear down when idle)
./scripts/gke-up.sh            # stack "lab"; needs gke-gcloud-auth-plugin
./scripts/gke-down.sh
```

Do not run `pulumi up` on the `infra/` `dev` stack locally unless asked: production deploys go through GitLab CI. The exception is IAM, service-account or API-enablement changes, which CI is not allowed to apply.

## Architecture

**Three Pulumi projects, one container.**

- `infra/` (project `pulumi-gcp-ed`, stack `dev`): enables APIs, creates the Artifact Registry repo, builds and pushes `app/` with `docker.Image` (`linux/amd64`), deploys Cloud Run v2 (public `allUsers` invoker, scale 0–2), and maps the custom domain. If the `alertEmail` stack secret is set it also creates a Cloud Monitoring uptime check on the domain with an email alert. Cloud Run is pinned to `image.repoDigest`, not `:latest`, so each push rolls a new revision. Cloud Run runs as the dedicated `resume-run-runtime` account (no project roles) with `cpuIdle` request-based billing. `gitlab-wif.ts` is a ComponentResource that sets up keyless Workload Identity Federation for GitLab CI: the pool trusts only this GitLab project, keyed on its numeric project ID (never reused, unlike the path), any branch may impersonate the read-only `gitlab-ci-previewer`, and only the `main` branch may impersonate `gitlab-ci-deployer`. The deployer cannot create service accounts, change IAM or enable APIs, so changes to those resources must be applied locally with an owner identity (`pulumi up` on `dev`) before merging. Apply them with `pulumi up --target <urn>` and merge that PR next: any other `main` deploy in between runs code without those resources, tries to delete them, and fails with 403 (harmless, but the pipeline goes red). A targeted apply can also store new stack outputs as Pulumi's unknown placeholder (`04da6b54-…`), which makes `infra-gke`'s `StackReference` see every output as unknown (empty image); the next full `main` deploy clears it. Resource names still say `hello-world` from the project's origin; renaming them would replace live resources.
- `infra-k8s/` (stack `local`): builds the same Dockerfile for `linux/arm64` with `skipPush`, loads it into kind via a `@pulumi/command` `kind load`, and deploys a Namespace/Deployment/ClusterIP Service (`imagePullPolicy: Never`). Not in CI.
- `infra-gke/` (stack `lab`): regional Autopilot cluster on the latest version of the configured release channel (default `REGULAR`), `deletionProtection` off. It does not build an image: it reads `imageDigest` from the Cloud Run stack through a `StackReference` (config `cloudRunStack`), or from `pulumi config set image`. Not in CI.

Stack config files are committed (`Pulumi.dev.yaml`, `Pulumi.local.yaml`, `Pulumi.lab.yaml`); `.gitignore` blocks any other `Pulumi.*.yaml`, so a new stack needs an allowlist entry.

**Two forges.** GitHub is where commits land (humans and agents). `.github/workflows/mirror-to-gitlab.yml` force-pushes every ref to GitLab and mirrors deletes. GitLab is the only deploy path: `.gitlab-ci.yml` runs `pulumi preview` on non-main branches and `pulumi up` on `main`, authenticating to GCP via WIF and to Pulumi Cloud via OIDC (no stored token; trust lives in Pulumi Cloud's `gitlab-ci` OIDC issuer), building in Docker-in-Docker. GitHub `main` is branch-protected (PR required, admins included), so land changes through a PR. Never add a deploy to GitHub Actions. Details and troubleshooting: `docs/FORGES.md`.

**The app.** `app/server.js` is a dependency-free `http` server: `/` returns an inline HTML page that embeds the resume, and `/resume.pdf` serves `app/assets/…Resume - Cloud Platform Engineer.pdf`. Changing the PDF's filename means updating `resumeFileName` in `server.js`. The Dockerfile also renders the PDF into page images (`pdftoppm` + `pngquant`, served as `/resume-N.png`) that touch devices get instead of the `<embed>`, because Safari on iOS/iPadOS cannot show a PDF inside a page; running `server.js` outside Docker has no images, so every device gets the `<embed>`. Every response carries security headers, and `/` has a strict Content-Security-Policy: a new external script, image host or frame must be added to `homePagePolicy`, or the browser blocks it.

## Docs

- `docs/PLAN.md`: roadmap, current architecture diagram, security notes
- `docs/FORGES.md`: GitHub→GitLab mirror setup, required secrets
- `docs/K8S-LOCAL.md`, `docs/GKE.md`: lab walkthroughs
- `docs/CUSTOM-DOMAIN.md`: domain verification and Cloudflare DNS (DNS-only, grey cloud)
