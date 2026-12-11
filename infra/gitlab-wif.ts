import * as gcp from "@pulumi/gcp";
import * as pulumi from "@pulumi/pulumi";

export interface GitlabCiWifArgs {
  /** GCP project ID that owns the pool, provider, and deployer service account. */
  projectId: pulumi.Input<string>;
  /**
   * Numeric GitLab project ID, e.g. `85228153`. Only pipelines running in
   * this exact GitLab project can federate. The ID, unlike the path, is
   * never reused, so a renamed or deleted namespace cannot be re-registered
   * by someone else to inherit this trust.
   */
  gitlabProjectId: string;
  /**
   * GitLab project path in `namespace/project` form, e.g.
   * `michael.solla/pulumi-cloud-solla-resume`. Mapped as an attribute for
   * readability in audit logs; it is not what trust is keyed on.
   */
  gitlabProjectPath: string;
  /**
   * Email of the dedicated service account Cloud Run revisions run as.
   * Deploying a new revision requires `iam.serviceaccounts.actAs` on this
   * exact SA -- granting it project-wide would let the deployer impersonate
   * every service account in the project.
   */
  runtimeServiceAccountEmail: pulumi.Input<string>;
}

/**
 * Keyless GitLab CI -> GCP authentication via Workload Identity Federation (WIF).
 *
 * The handshake, end to end:
 * 1. A GitLab CI job requests a short-lived OIDC ID token (`id_tokens:` keyword).
 * 2. The token's issuer (`https://gitlab.com`) and claims (`sub`, `project_id`,
 *    `ref`) are checked against the WorkloadIdentityPoolProvider below.
 * 3. If `attribute.project_id` matches this GitLab project, GCP's Security
 *    Token Service exchanges the GitLab token for a short-lived federated GCP
 *    token. Which service account it may impersonate depends on the ref:
 *    - any branch of the project -> `gitlab-ci-previewer` (read-only)
 *    - the `main` branch only    -> `gitlab-ci-deployer` (can change things)
 * 4. `pulumi preview` runs as the previewer, `pulumi up` as the deployer. No
 *    static JSON key ever leaves GCP or gets stored in GitLab.
 */
export class GitlabCiWif extends pulumi.ComponentResource {
  /** Email of the service account GitLab CI impersonates. */
  public readonly serviceAccountEmail: pulumi.Output<string>;
  /** Email of the read-only service account feature-branch previews use. */
  public readonly previewServiceAccountEmail: pulumi.Output<string>;
  /**
   * Fully qualified provider resource name, e.g.
   * `projects/<number>/locations/global/workloadIdentityPools/gitlab-pool/providers/gitlab-provider`.
   * Used verbatim as the `create-cred-config` audience, and prefixed with
   * `https://iam.googleapis.com/` as the `id_tokens` `aud` claim, in
   * `.gitlab-ci.yml`.
   */
  public readonly providerName: pulumi.Output<string>;

  constructor(
    name: string,
    args: GitlabCiWifArgs,
    opts?: pulumi.ComponentResourceOptions,
  ) {
    super("solla:ci:GitlabCiWif", name, args, opts);

    const pool = new gcp.iam.WorkloadIdentityPool(
      `${name}-pool`,
      {
        workloadIdentityPoolId: "gitlab-pool",
        displayName: "GitLab CI",
        description: "Federates GitLab CI/CD pipelines for keyless GCP auth",
      },
      { parent: this },
    );

    const provider = new gcp.iam.WorkloadIdentityPoolProvider(
      `${name}-provider`,
      {
        workloadIdentityPoolId: pool.workloadIdentityPoolId,
        workloadIdentityPoolProviderId: "gitlab-provider",
        displayName: "GitLab OIDC",
        // Only pipelines from this exact GitLab project may federate at all.
        attributeCondition: `attribute.project_id == '${args.gitlabProjectId}'`,
        attributeMapping: {
          "google.subject": "assertion.sub",
          "attribute.project_id": "assertion.project_id",
          "attribute.project_path": "assertion.project_path",
          "attribute.ref": "assertion.ref",
          // "true" only for pipelines on the main *branch* (a tag named
          // `main` does not count). The deployer binding below keys on it,
          // so a feature branch cannot get deploy credentials even if its
          // .gitlab-ci.yml asks for them.
          "attribute.main_branch":
            "assertion.ref_type == 'branch' && assertion.ref == 'main' ? 'true' : 'false'",
        },
        oidc: {
          issuerUri: "https://gitlab.com",
        },
      },
      { parent: this },
    );

    const deployer = new gcp.serviceaccount.Account(
      `${name}-sa`,
      {
        accountId: "gitlab-ci-deployer",
        displayName: "GitLab CI deployer (WIF)",
        description:
          "Impersonated by GitLab CI/CD via Workload Identity Federation to run `pulumi preview`/`up`",
      },
      { parent: this },
    );

    // Project-level roles for what CI deploys. Pulumi *state* lives in
    // Pulumi Cloud (CI logs in with a GitLab OIDC token), not GCP, so no
    // storage/state roles are needed here. Artifact Registry admin is
    // granted on the one repository in index.ts, not here. Enabling a new
    // API, creating service accounts and changing IAM are not CI's job:
    // apply those locally with an owner identity.
    const projectRoles = [
      "roles/run.admin", // service, revisions, public invoker binding, domain mapping
      "roles/serviceusage.serviceUsageViewer", // read API enablement state
      "roles/browser", // resourcemanager.projects.get, used by getProjectOutput()
      "roles/compute.viewer", // compute.regions.list, probed by the gcp provider on startup
      // Site uptime check and its email alert (index.ts). Narrow roles
      // instead of monitoring.editor: no dashboards, metrics writes, etc.
      "roles/monitoring.uptimeCheckConfigEditor",
      "roles/monitoring.alertPolicyEditor",
      "roles/monitoring.notificationChannelEditor",
    ];

    for (const role of projectRoles) {
      new gcp.projects.IAMMember(
        `${name}-${role.replace(/[^a-zA-Z0-9]+/g, "-")}`,
        {
          project: args.projectId,
          role,
          member: pulumi.interpolate`serviceAccount:${deployer.email}`,
        },
        { parent: this },
      );
    }

    // Deploying a Cloud Run revision requires the caller to be able to
    // `actAs` the runtime service account, not just manage the Cloud Run
    // resource itself -- scoped to that one SA, not project-wide.
    new gcp.serviceaccount.IAMMember(
      `${name}-runtime-sa-actas`,
      {
        serviceAccountId: pulumi.interpolate`projects/-/serviceAccounts/${args.runtimeServiceAccountEmail}`,
        role: "roles/iam.serviceAccountUser",
        member: pulumi.interpolate`serviceAccount:${deployer.email}`,
      },
      { parent: this },
    );

    // Read-only identity for `pulumi preview` on feature branches and merge
    // requests. Viewer can read resource state but change nothing.
    const previewer = new gcp.serviceaccount.Account(
      `${name}-preview-sa`,
      {
        accountId: "gitlab-ci-previewer",
        displayName: "GitLab CI previewer (WIF, read-only)",
        description:
          "Impersonated by GitLab CI/CD on any branch to run `pulumi preview`",
      },
      { parent: this },
    );

    new gcp.projects.IAMMember(
      `${name}-preview-viewer`,
      {
        project: args.projectId,
        role: "roles/viewer",
        member: pulumi.interpolate`serviceAccount:${previewer.email}`,
      },
      { parent: this },
    );

    // The "keyless" trust edges. Any pipeline in the GitLab project may
    // impersonate the previewer; only main-branch pipelines the deployer.
    const anyRef = pulumi.interpolate`principalSet://iam.googleapis.com/${pool.name}/attribute.project_id/${args.gitlabProjectId}`;
    const mainBranch = pulumi.interpolate`principalSet://iam.googleapis.com/${pool.name}/attribute.main_branch/true`;

    new gcp.serviceaccount.IAMMember(
      `${name}-preview-wif-user`,
      {
        serviceAccountId: previewer.name,
        role: "roles/iam.workloadIdentityUser",
        member: anyRef,
      },
      { parent: this, dependsOn: [provider] },
    );

    new gcp.serviceaccount.IAMMember(
      `${name}-wif-user-main`,
      {
        serviceAccountId: deployer.name,
        role: "roles/iam.workloadIdentityUser",
        member: mainBranch,
      },
      { parent: this, dependsOn: [provider] },
    );

    this.serviceAccountEmail = deployer.email;
    this.previewServiceAccountEmail = previewer.email;
    this.providerName = provider.name;

    this.registerOutputs({
      serviceAccountEmail: this.serviceAccountEmail,
      previewServiceAccountEmail: this.previewServiceAccountEmail,
      providerName: this.providerName,
    });
  }
}
