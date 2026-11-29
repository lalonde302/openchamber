# Deploying OpenChamber to Cloud Run

This is the deployment used for a single-user remote instance: the OpenChamber
server runs in Cloud Run, and OpenCode keeps running on the user's machine,
reached over a tunnel.

App Hosting is not an option here. Its source builds use Cloud Native
Buildpacks, and it only accepts a custom container through Terraform or the
raw REST API. OpenChamber needs a real Dockerfile: a Bun monorepo build, a
custom server, `node-pty`, and the OpenCode CLI.

## What CI runs

`.github/workflows/deploy-cloud-run.yml` deploys on every push to `main`, and
on manual dispatch:

1. `gcloud builds submit` builds `Dockerfile.cloudrun` using `cloudbuild.yaml`
   (`E2_HIGHCPU_8`, 100 GB disk, because the web bundle peaks near 6 GB).
2. `gcloud run deploy` rolls out the image with one always-on instance,
   always-allocated CPU, and a 60-minute request timeout.

## One-time setup

### 1. Billing

Cloud Run, Cloud Build, and Artifact Registry all require an open billing
account on the project. A closed account blocks every API in this list.

```sh
gcloud billing accounts list --filter="OPEN:true"
gcloud billing projects link PROJECT_ID --billing-account=ACCOUNT_ID
gcloud billing projects describe PROJECT_ID   # expect billingEnabled: true
```

### 2. APIs

```sh
gcloud services enable \
  run.googleapis.com \
  cloudbuild.googleapis.com \
  artifactregistry.googleapis.com \
  secretmanager.googleapis.com \
  iamcredentials.googleapis.com \
  --project PROJECT_ID
```

### 3. Image registry and data bucket

```sh
gcloud artifacts repositories create openchamber \
  --repository-format=docker \
  --location=REGION \
  --project PROJECT_ID

gcloud storage buckets create gs://DATA_BUCKET --location=REGION --project PROJECT_ID
```

### 4. Secrets

```sh
printf '%s' 'the-ui-password'        | gcloud secrets create openchamber-ui-password        --data-file=- --project PROJECT_ID
printf '%s' "$(openssl rand -hex 32)" | gcloud secrets create openchamber-jwt-secret         --data-file=- --project PROJECT_ID
printf '%s' 'the-opencode-password'  | gcloud secrets create openchamber-opencode-password  --data-file=- --project PROJECT_ID
printf '%s' 'https://TUNNEL_HOST:443' | gcloud secrets create openchamber-opencode-host      --data-file=- --project PROJECT_ID
```

`OPENCODE_HOST` must be a scheme, host, and **port**, with no path. When you
expose OpenCode through a tunnel that terminates TLS, use `https://...:443`.

Cloud Run injects the secrets as environment variables on each revision.

### 5. Service accounts

Runtime identity, used by the service itself:

```sh
gcloud iam service-accounts create openchamber-runtime --project PROJECT_ID

for s in openchamber-ui-password openchamber-jwt-secret openchamber-opencode-password openchamber-opencode-host; do
  gcloud secrets add-iam-policy-binding "$s" \
    --member="serviceAccount:openchamber-runtime@PROJECT_ID.iam.gserviceaccount.com" \
    --role=roles/secretmanager.secretAccessor \
    --project PROJECT_ID
done

gcloud storage buckets add-iam-policy-binding gs://DATA_BUCKET \
  --member="serviceAccount:openchamber-runtime@PROJECT_ID.iam.gserviceaccount.com" \
  --role=roles/storage.objectAdmin \
  --project PROJECT_ID
```

Deploy identity, used by GitHub Actions:

```sh
gcloud iam service-accounts create github-deploy --project PROJECT_ID

for role in roles/run.admin roles/cloudbuild.builds.editor roles/artifactregistry.writer roles/iam.serviceAccountUser; do
  gcloud projects add-iam-policy-binding PROJECT_ID \
    --member="serviceAccount:github-deploy@PROJECT_ID.iam.gserviceaccount.com" \
    --role="$role"
done
```

`roles/iam.serviceAccountUser` must cover `openchamber-runtime`, or Cloud Run
cannot attach it to the revision.

### 6. Workload Identity Federation for GitHub

```sh
gcloud iam workload-identity-pools create github \
  --location=global --project PROJECT_ID

gcloud iam workload-identity-pools providers create-oidc github \
  --location=global \
  --workload-identity-pool=github \
  --issuer-uri=https://token.actions.githubusercontent.com \
  --attribute-mapping="google.subject=assertion.sub,attribute.repository=assertion.repository" \
  --attribute-condition="assertion.repository == 'OWNER/REPO'" \
  --project PROJECT_ID

gcloud iam workload-identity-pools providers describe github \
  --location=global --workload-identity-pool=github \
  --project PROJECT_ID --format='value(name)'

gcloud iam service-accounts add-iam-policy-binding \
  github-deploy@PROJECT_ID.iam.gserviceaccount.com \
  --role=roles/iam.workloadIdentityUser \
  --member="principalSet://iam.googleapis.com/projects/PROJECT_NUMBER/locations/global/workloadIdentityPools/github/attribute.repository/OWNER/REPO" \
  --project PROJECT_ID
```

### 7. GitHub repository configuration

Variables (`Settings -> Secrets and variables -> Actions -> Variables`):

| Variable | Value |
| --- | --- |
| `GCP_PROJECT_ID` | project ID |
| `GCP_REGION` | for example `us-central1` |
| `GCP_RUNTIME_SERVICE_ACCOUNT` | `openchamber-runtime@PROJECT_ID.iam.gserviceaccount.com` |
| `GCP_DATA_BUCKET` | bucket name, without `gs://` |

Secrets:

| Secret | Value |
| --- | --- |
| `GCP_WORKLOAD_IDENTITY_PROVIDER` | full provider resource name from step 6 |
| `GCP_DEPLOY_SERVICE_ACCOUNT` | `github-deploy@PROJECT_ID.iam.gserviceaccount.com` |

### 8. OpenCode on your machine

Start OpenCode with a password and expose it over any tunnel that forwards
WebSockets and does not rewrite the path:

```sh
OPENCODE_SERVER_PASSWORD='the-opencode-password' opencode serve --hostname 127.0.0.1 --port 4096
```

OpenChamber sends `Authorization: Basic opencode:<password>` using
`OPENCODE_SERVER_PASSWORD`, so the values in Cloud Secret Manager must match.

## Behaviour worth knowing

- **Data directory.** `/data` is a Cloud Storage FUSE mount, so settings,
  pairing state, and push subscriptions survive revisions. Mounts are owned by
  root unless told otherwise, and the image runs as uid 1000, so the volume is
  mounted with `mount-options=uid=1000;gid=1000`. Writes are slower than a
  local disk, file renames are copy-plus-delete, and there is no file locking;
  one instance is pinned, so there is no concurrent writer.
- **Login throttling.** Behind Google's front end every request arrives from a
  proxy, so `req.ip` would be the proxy. The workflow sets
  `OPENCHAMBER_TRUST_PROXY=1`, which makes Express read the last
  `X-Forwarded-For` entry. Without it all clients share one rate-limit bucket.
- **Connections.** Cloud Run caps a request at 60 minutes. WebSocket and SSE
  clients reconnect after that.
- **Filesystem features.** The file browser, terminal, and git panels act on
  the container's filesystem, not on the repository on your machine. Chat,
  sessions, and agents are unaffected because OpenCode runs locally.
- **Sessions.** `OPENCODE_JWT_SECRET` pins the signing key. Changing it signs
  everyone out.
