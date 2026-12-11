# GitHub and GitLab

This project uses **two** git hosts, each for a distinct job:

| Platform | Role | Why |
|---|---|---|
| **GitHub** | Canonical repository | A person and a Cursor Cloud Agent both clone and open PRs here. GitLab.com **Free** cannot issue the project access tokens those agents need. |
| **GitLab** | Production CI | Shared runners plus Workload Identity Federation run `pulumi preview` / `pulumi up`. GitHub Actions does not deploy. |

GitHub is the source of truth so both a human and a cloud agent can land work in one place. A GitHub Action copies the same git refs to GitLab so CI can run. Pushing only to GitLab, or adding a second `pulumi up` on GitHub, would split history or duplicate deploys.

```mermaid
flowchart LR
  subgraph people [Who writes code]
    Human[Human]
    Agent[Cloud agent]
  end

  subgraph github [GitHub]
    GHRepo[github.com/michaelsolla/pulumi-cloud-solla-resume]
    GHPR[Pull request]
    Copy[Action: copy git to GitLab]
  end

  subgraph gitlab [GitLab — production CI]
    GLRepo[gitlab.com/michael.solla/pulumi-cloud-solla-resume]
    Preview["pulumi preview<br/>feature branches"]
    Deploy["pulumi up<br/>main only"]
  end

  subgraph gcp [Google Cloud]
    WIF[Workload Identity Federation]
    CR[Cloud Run — resume.solla.app]
  end

  Human --> GHRepo
  Agent --> GHRepo
  GHRepo --> GHPR
  GHRepo --> Copy
  Copy --> GLRepo
  GLRepo --> Preview
  GLRepo --> Deploy
  Deploy --> WIF
  WIF --> CR
```

---

## How a change reaches production

1. A person or a cloud agent commits a branch on **GitHub**.
2. A **GitHub** pull request is the review surface.
3. The **Mirror to GitLab** Action force-pushes the same ref to GitLab.
4. GitLab CI runs **`pulumi preview`** on that feature branch (WIF).
5. The GitHub PR merges to `main`.
6. The Action copies `main`. GitLab CI runs **`pulumi up`** and Cloud Run updates.

```mermaid
sequenceDiagram
  participant Dev as Human or cloud agent
  participant GH as GitHub
  participant GHA as Copy Action
  participant GL as GitLab
  participant GCP as GCP via WIF

  Dev->>GH: push branch + open PR
  GH->>GHA: push event
  GHA->>GL: git push --force same ref
  GL->>GCP: pulumi preview (non-main)
  Dev->>GH: merge PR to main
  GH->>GHA: push main
  GHA->>GL: git push --force main
  GL->>GCP: pulumi up
```

A GitLab merge request is optional. The deploy job does not wait for one.

---

## What lives where

```mermaid
flowchart TB
  subgraph githubSecrets [GitHub — Actions secrets]
    Token["GITLAB_TOKEN<br/>PAT write_repository only"]
  end

  subgraph oidc [GitLab job OIDC tokens — minted per job]
    Pulumi["PULUMI_ID_TOKEN → Pulumi Cloud<br/>GCP_ID_TOKEN → GCP WIF"]
  end

  subgraph never [Not stored on GitHub]
    WIF[WIF / GCP keys]
    PulumiAgain[Pulumi token]
    SA[Service account JSON]
  end

  Token --> CopyJob[Copy-to-GitLab workflow]
  Pulumi --> DeployJob[GitLab pulumi jobs]
```

| Item | GitHub | GitLab |
|---|---|---|
| Source of truth for commits | Yes | Copy |
| Humans and Cursor Cloud Agents | Yes | Not on Free |
| `pulumi preview` / `pulumi up` | No | Yes |
| Pulumi Cloud login | No | OIDC token exchange, no stored secret |
| `GITLAB_TOKEN` (repo write) | Yes | No |
| WIF trust (`project_id`) | No | Yes — pinned to this GitLab project's numeric ID |

Trust is keyed on the numeric GitLab project ID (`85228153`, config `gitlabProjectId`), not the path: GitLab never reuses an ID, while a renamed or deleted namespace frees its path for someone else to register. Renaming or moving the project keeps the ID, so GCP trust survives it; only the mirror's `GITLAB_PROJECT_PATH` and Pulumi's `sub` rule (below) need updating. A new GitLab project (new ID) needs `gitlabProjectId` updated and an owner `pulumi up` first.

---

## How the git copy is configured

Both hosts are personal **Free** plans. The copy uses a GitLab **user** personal access token. Project access tokens are Premium-only.

### 1. GitLab project

Default target: `https://gitlab.com/michael.solla/pulumi-cloud-solla-resume`

That path is what WIF already trusts (`gitlabProjectPath` in `infra/gitlab-wif.ts`). Changing it requires a matching WIF update.

### 2. GitLab personal access token

1. GitLab → **Preferences → Access Tokens** (user settings, not the project).
2. Name it something obvious, e.g. `github-mirror-pulumi-cloud-solla-resume`.
3. Scope: **`write_repository`** only — not `api` or `sudo`.
4. Copy the token once.

A project **deploy token** with write access also works if a token that cannot browse other projects is preferred. The Action still sends it as `PRIVATE-TOKEN`.

### 3. Store the token on GitHub

1. GitHub repo → **Settings → Secrets and variables → Actions**.
2. New repository secret:
   - Name: `GITLAB_TOKEN`
   - Value: the GitLab token from step 2.

Optional repository **variables** (not secrets) if the copy target changes:

| Variable | Default |
|---|---|
| `GITLAB_HOST` | `gitlab.com` |
| `GITLAB_PROJECT_PATH` | `michael.solla/pulumi-cloud-solla-resume` |

### 4. Bootstrap GitLab from GitHub

After `GITLAB_TOKEN` is set:

1. **Actions → Mirror to GitLab → Run workflow**.
2. Enable **Push every GitHub branch and tag to GitLab**.
3. Confirm the GitLab project shows the same branches.
4. A pipeline on `main` deploys. Feature-branch pipelines are `pulumi preview` only.

Later pushes copy just the ref that changed. Branch or tag deletes on GitHub delete the same ref on GitLab. The workflow **refuses to delete `main`**.

### 5. Pulumi Cloud login (OIDC)

CI does not store a Pulumi token. Each job gets a GitLab `PULUMI_ID_TOKEN` (audience `urn:pulumi:org:michael-solla-gmail-com`) and runs `pulumi login --oidc-token`, which swaps it for a 2-hour personal access token.

Pulumi Cloud → **Settings → Access Management → OIDC Issuers → `gitlab-ci`** holds the trust: issuer `https://gitlab.com`, one allow policy matching `aud`, `project_id` = `85228153`, and `sub` = `project_path:michael.solla/pulumi-cloud-solla-resume:ref_type:branch:ref:*`. The `project_id` rule is what makes a re-registered path useless; if the project is renamed or moved, update the `sub` rule too.

The `docker` PATH warning from `gcloud auth configure-docker` is noise. The job already has Docker via the `docker:dind` service; Pulumi talks to `DOCKER_HOST`.

---

## Local git remote

One GitHub `origin` is what both a laptop and a cloud agent see:

```bash
git remote -v
# origin  https://github.com/michaelsolla/pulumi-cloud-solla-resume.git

git push -u origin HEAD
```

A second `gitlab` push remote is how the two histories drift, and a cloud agent would not see that remote anyway. GitHub is the source of truth; GitLab is the follower.

---

## What this Action does not do

- It does not deploy. GitLab `pulumi:deploy` on `main` is the only `pulumi up`.
- It does not open GitLab merge requests.
- It does not copy GitHub Issues, Actions logs, or PR review comments.
- It does not replace WIF with a GitHub OIDC deploy.

A later, thin GitHub Actions **lint/test** workflow is fine. A second Cloud Run deploy is not.

---

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| Copy job: Missing `GITLAB_TOKEN` | Secret not created, or created on the wrong GitHub repo / environment. |
| `could not read Username for 'https://gitlab.com'` | Git talked to GitLab git HTTP without Basic auth. The workflow now sends `Authorization: Basic` with username `oauth2` and the PAT. Re-run on a commit that includes that fix. |
| `HTTP 401` / `403` from GitLab | Token expired, wrong scope (`write_repository` required), or the user cannot write that project. |
| `HTTP 404` from GitLab | Project path is wrong, or the project is private and the token cannot see it. |
| `pulumi login` fails with an OIDC / token-exchange error | The `gitlab-ci` OIDC issuer policy in Pulumi Cloud no longer matches the job's `sub` (project moved/renamed), or the issuer was deleted. |
| GitLab deploy after a feature push | That push updated `main`. Feature branches must not be named `main`. |
| WIF / `attribute.project_id` errors | The pipeline runs in a different GitLab project than `gitlabProjectId` in `infra/`. |
| Histories diverge | Someone pushed to GitLab only. Re-run the workflow with **full mirror**. |

The copy **force-pushes** the GitHub ref. GitLab is the follower. A GitLab-only commit on the same branch is overwritten the next time GitHub pushes that ref.
