# The Drop: First AWS Deploy Runbook

Last verified on 2026-11-04 against the commit that adds this file. Every
command and parameter name was checked against the CDK constructs and
application code at that commit. If the infra code changes, re-verify.

## 1. Prerequisites

**AWS account.** Free-tier eligible for the resources this stack creates
(t3.micro EB instance, db.t3.micro RDS, S3, CloudFront, SQS, EventBridge).

**AWS CLI v2.** Install from https://aws.amazon.com/cli/ and configure a
profile with admin-level access (needed for CDK bootstrap and deploy):

```bash
aws configure --profile the-drop
# Access key, secret key, region, output format
```

**Region: us-east-1.** The deploy workflow hardcodes `us-east-1`
(`.github/workflows/deploy.yml:54`). No CDK code bakes in a region
(`infra/cdk/bin/cdk.ts:12-16`), but you must set it in your environment so
CDK and CloudFormation target the same region as the workflow:

```bash
export AWS_PROFILE=the-drop
export CDK_DEFAULT_ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
export CDK_DEFAULT_REGION=us-east-1
```

**Node 20** (matches CI: `.github/workflows/ci.yml:20`).

**CDK CLI:**

```bash
npm install -g aws-cdk
```

**CDK bootstrap** (once per account/region). Creates the CDK staging bucket
and execution role:

```bash
cdk bootstrap aws://$CDK_DEFAULT_ACCOUNT/us-east-1
```

**CDK dependencies:**

```bash
cd infra/cdk
npm install
```

## 2. SSM Parameters (Create Before First Deploy)

The app loads secrets from SSM Parameter Store at boot
(`apps/api/src/config/secrets.ts:11-39`). `loadSecretsFromSsm` calls
`GetParametersByPath` on the prefix `/the-drop/prod`, extracts the last
path segment of each parameter name, converts it to `UPPER_SNAKE_CASE`,
and writes it into `process.env`.

CloudFormation cannot create SecureString parameter _values_
(`infra/cdk/lib/constructs/secrets.ts:11-18`), so you must pre-create them
by hand.

### 2a. Required SecureString parameters

These must exist before `cdk deploy` (the stack references `db-password` at
deploy time via a CloudFormation dynamic reference) and before the first app
boot (the app validates all required env vars at startup).

| SSM name                     | Type         | Becomes env var | Where it is read                                                                                                                         |
| ---------------------------- | ------------ | --------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `/the-drop/prod/db-password` | SecureString | `DB_PASSWORD`   | `secrets.ts:37-39` (constructs `DATABASE_URL`); also `database.ts:37-39` (`rds.Credentials.fromPassword` resolves it at CFN deploy time) |
| `/the-drop/prod/jwt-secret`  | SecureString | `JWT_SECRET`    | `secrets.ts:28-29` -> `config/index.ts:24` (must be >= 32 chars)                                                                         |

```bash
# Generate a strong DB password (no special chars that break connection strings)
aws ssm put-parameter \
  --name "/the-drop/prod/db-password" \
  --type SecureString \
  --value "REPLACE_WITH_STRONG_PASSWORD"

# Generate a JWT secret (>= 32 characters)
aws ssm put-parameter \
  --name "/the-drop/prod/jwt-secret" \
  --type SecureString \
  --value "REPLACE_WITH_AT_LEAST_32_CHAR_SECRET"
```

### 2b. Optional SecureString parameters

These correspond to optional fields in the env schema
(`config/index.ts:26-30`). The app boots without them, but the features
that use them will be disabled.

| SSM name                               | Type         | Becomes env var         | Where it is read     |
| -------------------------------------- | ------------ | ----------------------- | -------------------- |
| `/the-drop/prod/google-client-id`      | SecureString | `GOOGLE_CLIENT_ID`      | `config/index.ts:26` |
| `/the-drop/prod/spotify-client-id`     | SecureString | `SPOTIFY_CLIENT_ID`     | `config/index.ts:27` |
| `/the-drop/prod/spotify-client-secret` | SecureString | `SPOTIFY_CLIENT_SECRET` | `config/index.ts:28` |
| `/the-drop/prod/lastfm-api-key`        | SecureString | `LASTFM_API_KEY`        | `config/index.ts:29` |
| `/the-drop/prod/ticketmaster-api-key`  | SecureString | `TICKETMASTER_API_KEY`  | `config/index.ts:30` |

```bash
# Only create the ones you have keys for. Example:
aws ssm put-parameter \
  --name "/the-drop/prod/ticketmaster-api-key" \
  --type SecureString \
  --value "YOUR_TICKETMASTER_KEY"
```

Never create `log-pretty`, `dev-log-reset-links` or `dev-expose-error-details`
parameters. They would become `LOG_PRETTY`, `DEV_LOG_RESET_LINKS` and
`DEV_EXPOSE_ERROR_DETAILS`, and the API refuses to boot with any of them set
when `NODE_ENV=production` or `SSM_PARAM_PREFIX` is set. Every deployed
environment (dev and prod stacks) runs `NODE_ENV=production`
(`infra/cdk/lib/constructs/api.ts`), and the API also refuses to boot with
`SSM_PARAM_PREFIX` under any other `NODE_ENV`.

Before any dev-stack deploy, create the `/the-drop/dev/frontend-url` String
parameter by hand (no IaC creates it: `frontend.ts` returns before creating it
for dev). Without it the API refuses to boot, because `FRONTEND_URL` is required
under `NODE_ENV=production`. The dev stack also has no CloudFront or TLS, and
under `NODE_ENV=production` the refresh cookie is `Secure`, so browsers will not
keep it over http. The dev stack is effectively API-only until it has TLS.

### 2c. CDK-managed parameters (do NOT create by hand)

| SSM name                      | Type   | Created by                                                              |
| ----------------------------- | ------ | ----------------------------------------------------------------------- |
| `/the-drop/prod/frontend-url` | String | CDK (`frontend.ts:73-76`). Value is the CloudFront distribution domain. |

If you pre-create this parameter, `cdk deploy` will fail with a
"parameter already exists" error from CloudFormation.

## 3. Deploy IAM User for GitHub Actions

Create a dedicated IAM user for the deploy workflow. The workflow
(`.github/workflows/deploy.yml`) calls S3, Elastic Beanstalk, and
CloudFront.

### Least-privilege policy

The resource names below are deterministic, set by CDK constructs.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "UploadDeployArtifacts",
      "Effect": "Allow",
      "Action": ["s3:PutObject"],
      "Resource": "arn:aws:s3:::the-drop-deploy-artifacts-prod/*"
    },
    {
      "Sid": "DeployFrontend",
      "Effect": "Allow",
      "Action": ["s3:PutObject", "s3:DeleteObject", "s3:GetObject"],
      "Resource": "arn:aws:s3:::the-drop-frontend-prod/*"
    },
    {
      "Sid": "DeployFrontendList",
      "Effect": "Allow",
      "Action": ["s3:ListBucket"],
      "Resource": "arn:aws:s3:::the-drop-frontend-prod"
    },
    {
      "Sid": "ElasticBeanstalkDeploy",
      "Effect": "Allow",
      "Action": [
        "elasticbeanstalk:CreateApplicationVersion",
        "elasticbeanstalk:UpdateEnvironment",
        "elasticbeanstalk:DescribeApplicationVersions",
        "elasticbeanstalk:DescribeEnvironments",
        "elasticbeanstalk:DescribeEvents"
      ],
      "Resource": [
        "arn:aws:elasticbeanstalk:us-east-1:*:application/the-drop-api-prod",
        "arn:aws:elasticbeanstalk:us-east-1:*:environment/the-drop-api-prod/the-drop-api-prod",
        "arn:aws:elasticbeanstalk:us-east-1:*:applicationversion/the-drop-api-prod/*"
      ]
    },
    {
      "Sid": "CloudFrontInvalidation",
      "Effect": "Allow",
      "Action": ["cloudfront:CreateInvalidation"],
      "Resource": "arn:aws:cloudfront::*:distribution/*"
    }
  ]
}
```

Notes:

- `aws s3 sync --delete` (`deploy.yml:123-130`) compares local and remote
  objects through ListObjectsV2, which needs `s3:ListBucket`. The
  `s3:GetObject` on the frontend bucket is not required for sync. It is
  left in the policy but can be dropped.
- The CloudFront resource uses a wildcard because the distribution ID is not
  known until after `cdk deploy`. You can scope it down to the exact
  distribution ARN after the first deploy if you want.
- EB's service reads the deploy bundle from S3 with its own service role, so
  PutObject on the artifacts bucket may be all the deploy user needs there.
  `CreateApplicationVersion` may also check the bundle with the caller's
  credentials; see the next note.
- `UpdateEnvironment` makes EB call CloudFormation, AutoScaling and EC2 with
  the caller's credentials, and EB also uses its own
  `elasticbeanstalk-<region>-<account>` bucket. The policy above may be
  missing describe/update permissions for those services and access to that
  bucket. Check the first deploy for AccessDenied errors and add only what
  the error names.

Create the user and attach the policy:

```bash
aws iam create-user --user-name the-drop-deploy
aws iam put-user-policy \
  --user-name the-drop-deploy \
  --policy-name TheDropDeployPolicy \
  --policy-document file://deploy-policy.json
aws iam create-access-key --user-name the-drop-deploy
# Save the AccessKeyId and SecretAccessKey for step 4.
```

## 4. GitHub Environment Secrets

The deploy workflow runs in the `prod` GitHub Environment
(`deploy.yml:34`). Go to the repo's Settings > Environments > New
environment > name it `prod`.

Add these three secrets:

| Secret name             | Value                      | Source                                                               |
| ----------------------- | -------------------------- | -------------------------------------------------------------------- |
| `AWS_ACCESS_KEY_ID`     | Access key from step 3     | `deploy.yml:52`                                                      |
| `AWS_SECRET_ACCESS_KEY` | Secret key from step 3     | `deploy.yml:53`                                                      |
| `CLOUDFRONT_DIST_ID`    | CloudFront distribution ID | `deploy.yml:137` (not known until after step 5a; come back for this) |

Also add yourself as a required reviewer on the `prod` environment, so no
run reaches the secrets without your approval. The job is gated to CI runs
from a push to this repo (`deploy.yml:25-28`), but the reviewer is the
second lock. A deployment-branch policy does not help here: a
`workflow_run` job always runs on the default branch ref, so it passes
whatever the policy says.

## 5. First Deploy Order

### 5a. Deploy the CDK stack

From the repo root:

```bash
cd infra/cdk
cdk deploy TheDropStack-prod --context env=prod
```

This creates:

- VPC with public and private-isolated subnets (`vpc.ts`)
- RDS PostgreSQL in private-isolated subnets (`database.ts`)
- Elastic Beanstalk application and environment (`api.ts`)
- SQS queue + DLQ + EventBridge rules (`jobs.ts`)
- S3 frontend bucket + CloudFront distribution (`frontend.ts`)
- S3 deploy-artifacts bucket (`deploy-artifacts.ts`)
- SSM String parameter `/the-drop/prod/frontend-url` (`frontend.ts:73-76`)

Note the CloudFront distribution ID from the CDK outputs (or from the AWS
console). You need it for the `CLOUDFRONT_DIST_ID` GitHub secret in step 4.

```bash
aws cloudfront list-distributions \
  --query "DistributionList.Items[?Comment=='TheDropStack-prod/Frontend/Distribution'].{Id:Id,Domain:DomainName}" \
  --output table
```

If the comment-based filter doesn't match, list all distributions and find
the one whose origin points to the EB endpoint.

Go back to step 4 and set `CLOUDFRONT_DIST_ID` in the GitHub environment.

### 5b. Database migrations and genre seed

**This is a real gap in the deploy pipeline.** Neither `cdk deploy` nor the
GitHub Actions workflow runs migrations or seeds. You must run them
manually, and the database is not reachable from outside the VPC.

RDS is in private-isolated subnets (`database.ts:35`,
`publiclyAccessible: false` at `database.ts:45`). Only the API security
group can reach it on port 5432 (`vpc.ts:62-66`). There is no NAT gateway
(`vpc.ts:9-10`), no bastion host, and no VPN.

**Options to run migrations against the production database:**

1. **SSH into the EB instance** (simplest for a one-time task). EB instances
   are in the public subnet and have a public IP. If you add your SSH key
   to the EB environment's launch configuration and allow port 22 in the
   API security group, you can SSH in, install the project, and run:

   ```bash
   DATABASE_URL="postgresql://thedrop_admin:PASSWORD@RDS_ENDPOINT:5432/thedrop" \
     npx drizzle-kit migrate
   DATABASE_URL="postgresql://thedrop_admin:PASSWORD@RDS_ENDPOINT:5432/thedrop" \
     npx tsx src/db/seed/genres.ts
   ```

   The RDS endpoint is in the CDK outputs or:

   ```bash
   aws rds describe-db-instances \
     --db-instance-identifier the-drop-prod \
     --query "DBInstances[0].Endpoint.{Address:Address,Port:Port}" \
     --output table
   ```

2. **EB SSH via `eb ssh`** (same as above but uses the EB CLI).

3. **AWS Systems Manager Session Manager.** Connect to the instance without
   opening port 22. Requires the SSM agent (installed by default on Amazon
   Linux 2023) and `AmazonSSMManagedInstanceCore` policy on the instance
   role. The instance role created in `api.ts:41-47` does not include this
   policy, so you would need to add it temporarily.

4. **Add a migration step to the deploy workflow.** This is the proper
   long-term fix but requires code changes. Not a CDK custom resource: those
   run on a Lambda, and this stack has none (decisions.md #12).

For all options, the migration scripts (`apps/api/package.json:14-15`) are:

- `npm run db:migrate -w apps/api` runs `drizzle-kit migrate`
  (`drizzle.config.ts` reads `DATABASE_URL`)
- `npm run db:seed:genres -w apps/api` runs `tsx src/db/seed/genres.ts`
  (uses `db/client.ts` which reads `config.database.url`)

The genre seed is idempotent (`genres.ts:29`: `onConflictDoNothing`).

**Migration 0006 (notification `dedup_key`) and later schema changes.** The
first deploy does not need any special ordering: it runs migrations 0000-0006
on an empty database and no old code is running against it.

For later deploys, treat schema changes as expand/contract. Ship an additive
change first (nullable column, new index) that old and new code both work
against, deploy the code that uses it, and only then run the contract step
(NOT NULL, drop old columns or indexes). Before the NOT NULL, re-backfill
rows that old code wrote during the expand window. A targeted `ON CONFLICT`
only covers the index it names, so any other unique index still present
can still raise. Running a breaking migration and
then deploying leaves old code running against the new schema for the whole
gap: the migration is a manual SSH step, the runtime image has no
`drizzle-kit` or SQL files, and the EB Docker build on a t3.micro is slow,
so the gap can run 10-25 minutes.

Rolling back across a contract migration is unsafe. Migration 0006 is the
example: it makes `dedup_key` NOT NULL and has no down migration. Pre-0006
code running against that schema fails every notification insert in the
dispatch job. The job runs every 15 minutes (`jobs.ts:76`), and SQS retries
a failed run after the 5-minute visibility timeout. `maxReceiveCount` is 3,
so the message is received 3 times in total before it goes to the dead-letter
queue (`jobs.ts:48-51`). The cancelled, rescheduled, artist-new-event and
submission scans only look back 20 minutes, so those notifications are lost
if the mismatch lasts longer than about 15-20 minutes. Only the "event is
tomorrow" scan (25-hour window) catches up.

The opposite mismatch (new code, schema not yet migrated) fails
`GET /` on the notifications router (the bell and the page), which uses
`select()` and so names `dedup_key`; `unreadCount` ships inside that
response. `PATCH /:id/read` and `POST /read-all` keep working. The dispatch
job's inserts fail too, because the INSERT's column list and its `ON CONFLICT`
both name `dedup_key`, with the same 20-minute loss window.

### 5c. First app deploy via the workflow

The deploy workflow triggers automatically after a successful CI run on the
`main` branch (`deploy.yml:15-18`). To trigger it:

1. Push any commit to `main` (or merge a PR).
2. CI runs (lint, typecheck, test, build).
3. If CI passes, the Deploy workflow runs.

CI has no manual trigger. You can re-run the latest CI run on `main` from the
Actions tab to deploy without a new commit. The EB version label is the
commit SHA, and the workflow skips `create-application-version` when that
label already exists, so a re-run after a failed attempt is safe. It still
needs the environment to be Ready: `update-environment` is rejected while a
previous update is in progress.

The first deploy will:

1. Build and upload the API bundle to `s3://the-drop-deploy-artifacts-prod/`
2. Create an EB application version (unless one with that label exists) and
   update the environment
3. Wait until the environment is Ready on that version and not Red (up to
   20 minutes; the job fails otherwise and the frontend is not touched)
4. Sync the frontend build to `s3://the-drop-frontend-prod/`
5. Invalidate `/index.html` in CloudFront

EB will pull the Docker image, build it from the Dockerfile
(`apps/api/Dockerfile`), and start the container. On boot, the app:

1. Reads `SSM_PARAM_PREFIX=/the-drop/prod` (set by `api.ts:170-172`)
2. Calls `loadSecretsFromSsm` which fetches all params under that prefix
   (`secrets.ts:17-34`)
3. Constructs `DATABASE_URL` from `DB_HOST`, `DB_PORT`, `DB_NAME`,
   `DB_USER` (EB env vars from `api.ts:136-155`) + `DB_PASSWORD` (from SSM)
   (`secrets.ts:37-39`)
4. Validates the full env schema (`config/index.ts:10-48`)
5. Starts the Express server on port 3000 (`server.ts:22`)
6. Starts the SQS poller if `SQS_QUEUE_URL` is set (`server.ts:27-29`)

### 5d. Set CLOUDFRONT_DIST_ID (if not done already)

If you skipped this in step 5a, do it now. The deploy workflow needs it to
invalidate the CloudFront cache after frontend deploys (`deploy.yml:134-138`).

### 5e. Smoke checks

After the first deploy completes:

```bash
# Health check (via CloudFront)
curl https://CLOUDFRONT_DOMAIN/api/v1/health
# Expected: {"status":"ok"}

# Health check (direct to EB, to isolate issues)
curl http://EB_ENDPOINT/api/v1/health
# Expected: {"status":"ok"}

# Frontend (should serve index.html)
curl -I https://CLOUDFRONT_DOMAIN/
# Expected: 200, Content-Type: text/html

# Check EB environment health
aws elasticbeanstalk describe-environment-health \
  --environment-name the-drop-api-prod \
  --attribute-names All
```

Replace `CLOUDFRONT_DOMAIN` with the distribution domain from step 5a and
`EB_ENDPOINT` with the EB environment URL (visible in the AWS console or
`aws elasticbeanstalk describe-environments --environment-names the-drop-api-prod`).

## 6. Known Risks

### 6a. EB solution stack retirement

`infra/cdk/lib/constructs/api.ts:74` hardcodes:

```
64bit Amazon Linux 2023 v4.13.9 running Docker
```

This was the current Docker platform as of 2026-09-24 (it previously said
`v4.3.4`, which is long retired). AWS keeps retiring these strings, so a
deploy weeks from now may need a newer one. If the stack name is retired,
`cdk deploy` fails with an "invalid solution stack" error.

Check what is currently available:

```bash
aws elasticbeanstalk list-available-solution-stacks \
  --query "SolutionStacks[?contains(@, 'running Docker')]" \
  --output table
```

If `v4.13.9` is not listed, replace the string in `api.ts:74` with the
newest listed version before deploying.

### 6b. CloudFront-to-EB traffic is unencrypted and bypassable

**Unencrypted transit:** `frontend.ts:49` sets `HTTP_ONLY` protocol policy
for the EB origin. Traffic from CloudFront edge servers to the EB instance
travels over the public internet unencrypted. This means request/response
bodies (including auth tokens in headers) are visible to anyone on the
network path between the CloudFront edge and the EC2 instance.

**Direct EB access:** The API security group (`vpc.ts:46-50`) allows
inbound HTTP from `0.0.0.0/0`, and the EB instance has a public IP
(`api.ts:98-99`, `AssociatePublicIpAddress: true`). Anyone who discovers
the EB endpoint URL can hit the API directly, bypassing CloudFront entirely
(and any future WAF, rate limiting, or geo-restrictions you add there).

**Usual remedies** (your call which to pursue):

- **Add HTTPS to EB.** Put an ACM certificate on the instance (or add a
  load balancer with a TLS listener). Change the CloudFront origin to
  `HTTPS_ONLY`. This fixes unencrypted transit but not direct access.

- **Restrict the API security group.** Replace the `0.0.0.0/0` ingress
  with the CloudFront managed prefix list
  (`com.amazonaws.global.cloudfront.origin-facing`). This blocks direct
  access but traffic is still unencrypted unless you also add HTTPS.

- **Both.** HTTPS on EB + CloudFront prefix list. Fixes both problems.

- **Accept the risk for now.** The app uses JWTs for auth (not session
  cookies), and the data is event listings, not financial records. The
  risk is real but may be acceptable for an MVP.

### 6c. SSM parameter version pinning

`infra/cdk/lib/constructs/secrets.ts:33` defaults the SSM parameter version
to `1`:

```typescript
secureValue(name: string, version = '1'): SecretValue {
```

The CloudFormation template bakes in `{{resolve:ssm-secure:/the-drop/prod/db-password:1}}`.
If you later update the `db-password` parameter (creating version 2),
CloudFormation will still resolve version 1. To pick up a new password, you
must either re-run `cdk deploy` with a new version number or update the
`version` default.

This is not a first-deploy blocker, but be aware of it before rotating
credentials.

### 6d. No automated migrations (real gap)

Covered in detail in section 5b. The deploy pipeline has no migration step.
The first deploy will start the app against an empty database (schema
tables won't exist). The app will boot (it doesn't run queries at startup),
but the first API request that hits the database will fail.

**You must run migrations before the app receives real traffic.** See
section 5b for options.

### 6e. EB service-linked role

In a fresh AWS account that has never used Elastic Beanstalk, the
service-linked role `AWSServiceRoleForElasticBeanstalk` may not exist.
EB auto-creates it on first use, but the IAM principal running `cdk deploy`
needs `iam:CreateServiceLinkedRole` permission. If you are using an admin
role or the root account, this is not a problem. If you are using a scoped
IAM user for CDK, make sure it has this permission.

## 7. Rollback and Teardown

### EB failed deploy rollback

EB checks `/api/v1/health` (`apps/api/.ebextensions/healthcheck.config:5`).
The environment type is SingleInstance (`api.ts:114`), and EB does not
reliably roll back a failed deploy there. A failed deploy can leave the
environment degraded on the new version, and the workflow's wait step then
fails the run. Roll back manually:

```bash
aws elasticbeanstalk update-environment \
  --environment-name the-drop-api-prod \
  --version-label PREVIOUS_VERSION_LABEL
```

List available versions:

```bash
aws elasticbeanstalk describe-application-versions \
  --application-name the-drop-api-prod \
  --query "ApplicationVersions[].{Label:VersionLabel,Date:DateCreated}" \
  --output table
```

### CDK destroy

```bash
cd infra/cdk
cdk destroy TheDropStack-prod --context env=prod
```

**Resources that survive `cdk destroy`:**

| Resource                             | Removal policy                      | Why                                                                                                   | Manual cleanup                                                                                                             |
| ------------------------------------ | ----------------------------------- | ----------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| S3: `the-drop-frontend-prod`         | RETAIN (`frontend.ts:39`)           | Avoid accidental data loss in prod                                                                    | Versioned (`frontend.ts:38`), so `rb --force` fails with BucketNotEmpty. Delete all versions first (see below)             |
| S3: `the-drop-deploy-artifacts-prod` | RETAIN (`deploy-artifacts.ts:24`)   | EB re-reads the live version's bundle from here on instance replacement (`deploy-artifacts.ts:25-27`) | Empty and delete: `aws s3 rb s3://the-drop-deploy-artifacts-prod --force`                                                  |
| RDS: `the-drop-prod`                 | SNAPSHOT (`database.ts:49`)         | CloudFormation takes a final snapshot before deleting the instance. The snapshot persists.            | Delete snapshot: `aws rds delete-db-snapshot --db-snapshot-identifier SNAPSHOT_ID` (or keep it as a backup)                |
| RDS deletion protection              | Enabled for prod (`database.ts:48`) | Prevents accidental deletion                                                                          | Disable before destroy: `aws rds modify-db-instance --db-instance-identifier the-drop-prod --no-deletion-protection`       |
| SSM parameters                       | Not managed by CDK (hand-created)   | CDK only references them, does not own them                                                           | Delete each one: `aws ssm delete-parameter --name "/the-drop/prod/db-password"` (repeat for each parameter from section 2) |
| SSM: `/the-drop/prod/frontend-url`   | Managed by CDK                      | CDK created it, so `cdk destroy` deletes it                                                           | None needed                                                                                                                |

**Emptying the versioned frontend bucket.** `aws s3 rb --force` only deletes
current objects. Every `--delete` sync leaves noncurrent versions and delete
markers behind, so the bucket must have those removed too. Each
`delete-objects` call takes at most 1000 keys, so repeat both commands until
they report nothing left, then delete the bucket:

```bash
B=the-drop-frontend-prod
aws s3api list-object-versions --bucket $B \
  --query '{Objects: Versions[0:1000].{Key:Key,VersionId:VersionId}}' \
  --output json > versions.json
aws s3api delete-objects --bucket $B --delete file://versions.json
aws s3api list-object-versions --bucket $B \
  --query '{Objects: DeleteMarkers[0:1000].{Key:Key,VersionId:VersionId}}' \
  --output json > markers.json
aws s3api delete-objects --bucket $B --delete file://markers.json
aws s3api delete-bucket --bucket $B
```

A `null` `Objects` value in the JSON means that list is already empty. The
deploy artifacts bucket (`deploy-artifacts.ts`) does not enable versioning,
so `aws s3 rb --force` works there.

**Full teardown order:**

1. Disable RDS deletion protection (see above).
2. Run `cdk destroy TheDropStack-prod --context env=prod`.
3. Wait for CloudFormation to finish (RDS snapshot creation can take several
   minutes).
4. Delete the two retained S3 buckets.
5. Delete the RDS snapshot if you don't need it.
6. Delete the hand-created SSM parameters.
7. Delete the deploy IAM user: `aws iam delete-user-policy --user-name the-drop-deploy --policy-name TheDropDeployPolicy && aws iam delete-access-key --user-name the-drop-deploy --access-key-id KEY_ID && aws iam delete-user --user-name the-drop-deploy`.
8. Optionally remove the CDK bootstrap stack: `cdk bootstrap --destroy` (only
   if no other CDK stacks use it in this account/region).
