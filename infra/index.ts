import * as path from "path";
import * as docker from "@pulumi/docker";
import * as gcp from "@pulumi/gcp";
import * as pulumi from "@pulumi/pulumi";
import { GitlabCiWif } from "./gitlab-wif";

const gcpConfig = new pulumi.Config("gcp");
const config = new pulumi.Config();
const project = gcpConfig.require("project");
const region = gcpConfig.get("region") || "us-central1";
const customDomain = config.get("customDomain") || "resume.solla.app";

const appPath = path.join(__dirname, "..", "app");
const repositoryId = "hello-world";
const containerPlatform = "linux/amd64";

const requiredApis = [
  "artifactregistry.googleapis.com",
  "run.googleapis.com",
  // Needed for GitLab CI Workload Identity Federation (keyless auth).
  "iam.googleapis.com",
  "iamcredentials.googleapis.com",
  "sts.googleapis.com",
];

const enabledApis = requiredApis.map(
  (api) =>
    new gcp.projects.Service(`enable-${api.replace(/\./g, "-")}`, {
      service: api,
      disableOnDestroy: false,
    }),
);

const projectInfo = gcp.organizations.getProjectOutput({
  projectId: project,
});

// GitLab project path in `namespace/project` form. Only pipelines running in
// this exact GitLab project can authenticate via Workload Identity
// Federation; see gitlab-wif.ts for the full handshake.
const gitlabProjectPath =
  config.get("gitlabProjectPath") ||
  "michael.solla/pulumi-cloud-solla-resume";

// Cloud Run revisions run as this account. It holds no project roles: the
// only grant is read access to the one image repository below. The default
// compute SA (project Editor out of the box) is no longer used by the
// public service.
const runtimeServiceAccount = new gcp.serviceaccount.Account(
  "cloud-run-runtime",
  {
    accountId: "resume-run-runtime",
    displayName: "Resume Cloud Run runtime",
    description:
      "Identity of the public resume service. No project roles; reads images from hello-world only.",
  },
  { dependsOn: enabledApis },
);

const gitlabCiWif = new GitlabCiWif(
  "gitlab-ci",
  {
    projectId: project,
    gitlabProjectPath,
    runtimeServiceAccountEmail: runtimeServiceAccount.email,
  },
  { dependsOn: enabledApis },
);

const repository = new gcp.artifactregistry.Repository(
  "hello-world-repo",
  {
    repositoryId,
    location: region,
    format: "DOCKER",
    description: "Hello World container images for Cloud Run",
    // Keep a small rollback window; drop stale untagged layers so storage
    // (and cost) do not grow with every CI build.
    cleanupPolicyDryRun: false,
    cleanupPolicies: [
      {
        id: "keep-recent-hello-world",
        action: "KEEP",
        mostRecentVersions: {
          keepCount: 5,
          packageNamePrefixes: ["hello-world"],
        },
      },
      {
        id: "delete-old-untagged",
        action: "DELETE",
        condition: {
          tagState: "UNTAGGED",
          olderThan: "7d",
        },
      },
    ],
  },
  { dependsOn: enabledApis },
);

const imageName = pulumi.interpolate`${region}-docker.pkg.dev/${project}/${repositoryId}/hello-world:latest`;

const image = new docker.Image(
  "hello-world-image",
  {
    imageName,
    build: {
      context: appPath,
      dockerfile: path.join(appPath, "Dockerfile"),
      platform: containerPlatform,
    },
  },
  { dependsOn: [repository] },
);

// The Cloud Run service pulls as its runtime account.
const runtimeImageReader = new gcp.artifactregistry.RepositoryIamMember(
  "cloud-run-runtime-image-reader",
  {
    repository: repository.name,
    location: region,
    role: "roles/artifactregistry.reader",
    member: pulumi.interpolate`serviceAccount:${runtimeServiceAccount.email}`,
  },
);

// GKE Autopilot nodes in the on-demand lab (infra-gke/) still pull as the
// default compute SA. Kept so the lab can run the image Cloud Run ships.
new gcp.artifactregistry.RepositoryIamMember("cloud-run-image-reader", {
  repository: repository.name,
  location: region,
  role: "roles/artifactregistry.reader",
  member: projectInfo.number.apply(
    (number) =>
      `serviceAccount:${number}-compute@developer.gserviceaccount.com`,
  ),
});

// CI manages this repository (cleanup policies, IAM) and pushes to it. Admin
// is granted on this one repository instead of project-wide.
new gcp.artifactregistry.RepositoryIamMember("gitlab-ci-deployer-repo-admin", {
  repository: repository.name,
  location: region,
  role: "roles/artifactregistry.admin",
  member: pulumi.interpolate`serviceAccount:${gitlabCiWif.serviceAccountEmail}`,
});

const service = new gcp.cloudrunv2.Service(
  "hello-world",
  {
    name: "hello-world",
    location: region,
    ingress: "INGRESS_TRAFFIC_ALL",
    // Service-level scaling, separate from template.scaling below. Cloud Run
    // always returns this block with defaults; declaring them stops every
    // preview from proposing to remove it.
    scaling: {
      minInstanceCount: 0,
    },
    template: {
      serviceAccount: runtimeServiceAccount.email,
      containers: [
        {
          // repoDigest is repository@sha256:... — unique per push, so Cloud
          // Run actually rolls a new revision instead of sticking on :latest.
          image: image.repoDigest,
          ports: { containerPort: 8080 },
          resources: {
            limits: {
              cpu: "1",
              memory: "512Mi",
            },
            // Request-based billing: CPU is only allocated (and billed)
            // while a request is in flight, not for an idle instance's
            // whole lifetime.
            cpuIdle: true,
          },
        },
      ],
      scaling: {
        minInstanceCount: 0,
        maxInstanceCount: 2,
      },
    },
  },
  { dependsOn: [image, runtimeImageReader] },
);

new gcp.cloudrunv2.ServiceIamMember("hello-world-public", {
  location: region,
  name: service.name,
  role: "roles/run.invoker",
  member: "allUsers",
});

const domainMapping = new gcp.cloudrun.DomainMapping(
  "resume-domain",
  {
    location: region,
    name: customDomain,
    metadata: {
      namespace: project,
    },
    spec: {
      routeName: service.name,
    },
  },
  { dependsOn: [service] },
);

export const repositoryUrl = pulumi.interpolate`${region}-docker.pkg.dev/${project}/${repositoryId}`;
export const imageUrl = image.imageName;
export const imageDigest = image.repoDigest;
export const serviceUrl = service.uri;
export const customDomainUrl = pulumi.interpolate`https://${customDomain}`;
export const dnsRecords = domainMapping.statuses.apply((statuses) =>
  statuses.flatMap((status) =>
    (status.resourceRecords ?? []).map((record) => ({
      name: record.name,
      type: record.type,
      value: record.rrdata,
    })),
  ),
);

// Plug these into .gitlab-ci.yml's GCP_WORKLOAD_IDENTITY_PROVIDER / GCP_SERVICE_ACCOUNT
// (or into GitLab CI/CD variables) after the first `pulumi up`.
export const gitlabCiWifProviderName = gitlabCiWif.providerName;
export const gitlabCiServiceAccountEmail = gitlabCiWif.serviceAccountEmail;
// Feature-branch `pulumi preview` jobs impersonate this read-only account.
export const gitlabCiPreviewServiceAccountEmail =
  gitlabCiWif.previewServiceAccountEmail;
export const runtimeServiceAccountEmail = runtimeServiceAccount.email;
