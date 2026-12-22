# The Drop: First AWS Deploy Runbook

Last verified on 2026-12-22: this document against commit `0c8af24`
(migrations on boot, RDS TLS, us-east-2), plus three read-only AWS checks: the EB platform
`64bit Amazon Linux 2023 v4.15.3 running Docker` exists in us-east-2, the CloudFront
origin-facing prefix list there is `pl-b6a144df`, and the EB CNAME prefix is available. If the
infra code changes, re-verify.

Deploy status: the prod stack was deployed on 2026-12-22 (us-east-2). The first app rollout failed
because EB built the image on the instance (section 6g). The prebuilt-image flow in 5c replaced
it the same day: `cdk deploy` added the ECR repository, and commit `6c2f21f` was deployed from a
workstation. 5e steps 1-5 and F1-F3 and F6 passed; F5 (a second deploy) and BFD-3 (deep links
return 403 until the SPA fallback lands) are open. The deploy user still needs the ECR statements
in section 3 before the workflow can run.

## 1. Prerequisites

**AWS account.** A personal account, the "Sign up for AWS (new)"
project RC. Not the PathPulse account, which is pinned to a region by the same
kind of SCP and denies EC2 in us-east-1. Free-tier eligible for the resources
this stack creates (t3.micro EB instance, db.t3.micro RDS, S3, CloudFront, SQS,
EventBridge).

This account type allows only the services on AWS's "Supported AWS services
for Sign up for AWS (new)" list. Everything this stack uses is on it: EB, RDS,
EC2 and EC2 Auto Scaling (the instance EB launches), CloudFront (without Lambda@Edge), S3, SQS,
EventBridge, SSM, CloudFormation, IAM, KMS, ECR and CloudWatch. The one EC2 exception is
Purchase Capacity Block / Capacity Block Extension, which this stack doesn't use (checked against
the saved page on 2026-12-22). ACM exportable certificates are not supported,
which matters for BFD-5.

**AWS CLI v2** (2.32 or later). Install from https://aws.amazon.com/cli/ and
sign in through the browser. This gives short-lived credentials and needs no
access keys:

```bash
aws login --profile the-drop
```

The profile assumes `AccountFullAccessRole`, which CDK bootstrap and deploy
need. Fallback if `aws login` is unavailable: `aws configure --profile the-drop`
with an access key.

**Region: us-east-2.** An AWS-managed SCP fixes this account's region at
us-east-2. Only global services (CloudFront, IAM, ACM, Route 53, STS) work in
us-east-1. The CloudFront viewer certificate for a future custom domain still
goes in ACM us-east-1, which the SCP allows. The deploy workflow hardcodes
`us-east-2` (`.github/workflows/deploy.yml:56`). No CDK code bakes in a region
(`infra/cdk/bin/cdk.ts:12-16`), so the CDK CLI picks one from your environment: `AWS_REGION`,
then `AWS_DEFAULT_REGION`, then the profile's region, then instance metadata, and **us-east-1** if
none is set. `CDK_DEFAULT_REGION` does not steer it (the CLI overwrites it with that result), and
the AWS CLI ignores it too. Set the region explicitly, both in the shell and on the profile:

```bash
aws configure set region us-east-2 --profile the-drop
export AWS_PROFILE=the-drop
export AWS_REGION=us-east-2
export CDK_DEFAULT_ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
```

Without this, `cdk deploy` and the `aws` commands in this runbook go to us-east-1, where the SCP
rejects them; the error reads "not bootstrapped" or "not authorized", not "wrong region". Check with
`aws configure get region`. (`CDK_DEFAULT_ACCOUNT` is only a shell variable here, used by the
bootstrap command below.)

**Node 24** (matches CI, `.github/workflows/ci.yml:20`, and the API image,
`apps/api/Dockerfile`). Node 22 also works for the CDK commands.

**CDK CLI:**

```bash
npm install -g aws-cdk
```

**CDK bootstrap** (once per account/region). Creates the CDK staging bucket
and execution role:

```bash
cdk bootstrap aws://$CDK_DEFAULT_ACCOUNT/us-east-2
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

### 2a. Required parameters

These must exist before `cdk deploy` (the stack references `db-password` at
deploy time via a CloudFormation dynamic reference) and before the first app
boot (the app validates all required env vars at startup).

| SSM name                               | Type         | Becomes env var         | Where it is read                                                                                                                         |
| -------------------------------------- | ------------ | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `/the-drop/prod/db-password`           | SecureString | `DB_PASSWORD`           | `secrets.ts:37-39` (constructs `DATABASE_URL`); also `database.ts:37-39` (`rds.Credentials.fromPassword` resolves it at CFN deploy time) |
| `/the-drop/prod/jwt-secret`            | SecureString | `JWT_SECRET`            | `secrets.ts:28-29` -> `config/index.ts:25` (must be >= 32 chars)                                                                         |
| `/the-drop/prod/login-throttle-secret` | SecureString | `LOGIN_THROTTLE_SECRET` | `config/index.ts` (required when deployed; >= 32 chars and different from `JWT_SECRET`)                                                  |
| `/the-drop/prod/support-contact`       | String       | `SUPPORT_CONTACT`       | `config/index.ts` (required when deployed; an email address, shown on the throttle 429)                                                  |

Generate the secrets in the shell so they are never typed or printed. Hex keeps the DB password safe
inside a connection string:

```bash
export MSYS_NO_PATHCONV=1   # Git Bash on Windows only: stops /the-drop/... becoming a Windows path
aws ssm put-parameter --name "/the-drop/prod/db-password" --type SecureString \
  --value "$(openssl rand -hex 24)"
aws ssm put-parameter --name "/the-drop/prod/jwt-secret" --type SecureString \
  --value "$(openssl rand -hex 32)"
aws ssm put-parameter --name "/the-drop/prod/login-throttle-secret" --type SecureString \
  --value "$(openssl rand -hex 32)"
aws ssm put-parameter --name "/the-drop/prod/support-contact" --type String \
  --value "SUPPORT_EMAIL_ADDRESS"
```

**Origin secret (prod only).** CloudFront sends this value in an `X-Origin-Verify`
header on every `/api/*` request, and the API returns 403 for any other
`/api/*` request except health. The prefix-list security group admits every
CloudFront customer's edge servers, so this header is what ties a request to
_our_ distribution.

| SSM name                       | Type       | Becomes env var | Where it is read                                                                                 |
| ------------------------------ | ---------- | --------------- | ------------------------------------------------------------------------------------------------ |
| `/the-drop/prod/origin-secret` | **String** | `ORIGIN_SECRET` | `frontend.ts` (template parameter, header value); the API reads it at boot like the others above |

It must be a **String**, not a SecureString: CloudFront can't take an
`ssm-secure` reference, and the value is visible in the distribution config
anyway. Create it before `cdk deploy`, because CloudFormation resolves it as a
template parameter and the deploy fails without it. Generate a fresh value, and
never reuse another secret (the API refuses to boot if it equals `JWT_SECRET` or
a login-throttle secret):

```bash
aws ssm put-parameter \
  --name "/the-drop/prod/origin-secret" \
  --type String \
  --value "$(openssl rand -hex 32)"
```

### 2b. Optional SecureString parameters

These correspond to optional fields in the env schema
(`config/index.ts:46-50`). The app boots without them, but the features
that use them will be disabled.

| SSM name                               | Type         | Becomes env var         | Where it is read     |
| -------------------------------------- | ------------ | ----------------------- | -------------------- |
| `/the-drop/prod/google-client-id`      | SecureString | `GOOGLE_CLIENT_ID`      | `config/index.ts:46` |
| `/the-drop/prod/spotify-client-id`     | SecureString | `SPOTIFY_CLIENT_ID`     | `config/index.ts:47` |
| `/the-drop/prod/spotify-client-secret` | SecureString | `SPOTIFY_CLIENT_SECRET` | `config/index.ts:48` |
| `/the-drop/prod/lastfm-api-key`        | SecureString | `LASTFM_API_KEY`        | `config/index.ts:49` |
| `/the-drop/prod/ticketmaster-api-key`  | SecureString | `TICKETMASTER_API_KEY`  | `config/index.ts:50` |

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

Never create a `trust-proxy-hops` parameter. It would become `TRUST_PROXY_HOPS`,
and `loadSecretsFromSsm` would overwrite the value the CDK sets as an EB option
(`infra/cdk/lib/constructs/api.ts`). The hop count is an infra fact: 2 in prod
(CloudFront and nginx), 1 in dev (nginx only).

Before any dev-stack deploy, create the `/the-drop/dev/frontend-url` String
parameter by hand (no IaC creates it: `frontend.ts` returns before creating it
for dev). Without it the API refuses to boot, because `FRONTEND_URL` is required
under `NODE_ENV=production`. The dev stack also has no CloudFront or TLS, and
under `NODE_ENV=production` the refresh cookie is `Secure`, so browsers will not
keep it over http. The dev stack is effectively API-only until it has TLS.

### 2c. CDK-managed parameters (do NOT create by hand)

| SSM name                      | Type   | Created by                                                              |
| ----------------------------- | ------ | ----------------------------------------------------------------------- |
| `/the-drop/prod/frontend-url` | String | CDK (`frontend.ts:88-91`). Value is the CloudFront distribution domain. |

If you pre-create this parameter, `cdk deploy` will fail with a
"parameter already exists" error from CloudFormation.

## 3. Deploy IAM User for GitHub Actions

Create a dedicated IAM user for the deploy workflow. The workflow
(`.github/workflows/deploy.yml`) calls ECR, S3, Elastic Beanstalk, and
CloudFront. The same permissions cover a first deploy from a workstation
(section 5c).

### Least-privilege policy

The resource names below are deterministic, set by CDK constructs.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "EcrLogin",
      "Effect": "Allow",
      "Action": ["ecr:GetAuthorizationToken"],
      "Resource": "*"
    },
    {
      "Sid": "PushApiImage",
      "Effect": "Allow",
      "Action": [
        "ecr:BatchCheckLayerAvailability",
        "ecr:InitiateLayerUpload",
        "ecr:UploadLayerPart",
        "ecr:CompleteLayerUpload",
        "ecr:PutImage",
        "ecr:DescribeImages",
        "ecr:BatchGetImage"
      ],
      "Resource": "arn:aws:ecr:us-east-2:*:repository/the-drop-api-prod"
    },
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
        "arn:aws:elasticbeanstalk:us-east-2:*:application/the-drop-api-prod",
        "arn:aws:elasticbeanstalk:us-east-2:*:environment/the-drop-api-prod/the-drop-api-prod",
        "arn:aws:elasticbeanstalk:us-east-2:*:applicationversion/the-drop-api-prod/*"
      ]
    },
    {
      "Sid": "CloudFrontInvalidation",
      "Effect": "Allow",
      "Action": ["cloudfront:CreateInvalidation"],
      "Resource": "arn:aws:cloudfront::*:distribution/*"
    },
    {
      "Sid": "CloudFrontReadDomain",
      "Effect": "Allow",
      "Action": ["cloudfront:GetDistribution"],
      "Resource": "arn:aws:cloudfront::*:distribution/DISTRIBUTION_ID"
    }
  ]
}
```

Notes:

- `GetAuthorizationToken` can't be scoped to a repository, so it is on `*`. Everything
  else ECR is on the one repository (`api-image.ts`, name `the-drop-api-prod`).
  `DescribeImages` is for the "tag already pushed?" check in
  `infra/cdk/scripts/build-api-image.sh`. The script reads the account id with
  `sts:GetCallerIdentity`, which needs no permission. The deploy user can push but
  can't delete images or change the repository; the stack owns those.
- `DISTRIBUTION_ID` is a placeholder until step 5a creates the distribution;
  5a says when to fill it in. Until then the workflow's CloudFront check fails
  at once with AccessDenied, after the API deploy and before the frontend.
- The deploy step reads `DescribeEnvironments` and `DescribeEvents` while it
  waits. Both the deploy step (on a re-run) and the CloudFront check read the
  distribution's domain name with `GetDistribution`
  (`infra/cdk/scripts/deploy-api.mjs`).
- `aws s3 sync --delete` (`deploy.yml:134-141`) compares local and remote
  objects through ListObjectsV2, which needs `s3:ListBucket`. The
  `s3:GetObject` on the frontend bucket is not required for sync. It is
  left in the policy but can be dropped.
- The `CloudFrontInvalidation` resource uses a wildcard because the
  distribution ID is not known until after `cdk deploy`. You can scope it down
  to the exact distribution ARN after the first deploy if you want.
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

| Secret name             | Value                      | Source                                                                       |
| ----------------------- | -------------------------- | ---------------------------------------------------------------------------- |
| `AWS_ACCESS_KEY_ID`     | Access key from step 3     | `deploy.yml:54`                                                              |
| `AWS_SECRET_ACCESS_KEY` | Secret key from step 3     | `deploy.yml:55`                                                              |
| `CLOUDFRONT_DIST_ID`    | CloudFront distribution ID | `deploy.yml:110,123,148` (not known until after step 5a; come back for this) |

Also add yourself as a required reviewer on the `prod` environment, so no
run reaches the secrets without your approval. The job is gated to CI runs
from a push to this repo (`deploy.yml:25-28`), but the reviewer is the
second lock. A deployment-branch policy does not help here: a
`workflow_run` job always runs on the default branch ref, so it passes
whatever the policy says.

## 5. First Deploy Order

### 5a. Deploy the CDK stack

Before `cdk deploy`, check these (all read-only except the parameter you create
in section 2a):

1. **Region.** The API security group admits only the CloudFront origin-facing
   prefix list, and the stack carries a region-to-ID mapping for it
   (`vpc.ts`, currently `us-east-1` and `us-east-2`; this account deploys to
   `us-east-2`, prefix list `pl-b6a144df`). In any other region the
   deploy fails on purpose rather than opening the group. Confirm the ID and
   the list's size in your deploy region:

   ```bash
   aws ec2 describe-managed-prefix-lists \
     --region us-east-2 \
     --filters Name=prefix-list-name,Values=com.amazonaws.global.cloudfront.origin-facing \
     --query "PrefixLists[].{Id:PrefixListId,MaxEntries:MaxEntries}"
   ```

   The `Id` must match the mapping. The list counts as `MaxEntries` rules
   against the security group's inbound rule quota (default 60), and the
   group holds one rule on port 80, so the default quota is enough. If
   `MaxEntries` is larger than the quota, request an increase before deploying.

2. **Origin hostname.** CloudFront refuses an IP address as an origin, so the
   API environment sets a CNAME prefix (`the-drop-api-prod`, in `api.ts`) and
   the origin is `the-drop-api-prod.us-east-2.elasticbeanstalk.com`. Check the
   name is free:

   ```bash
   aws elasticbeanstalk check-dns-availability --cname-prefix the-drop-api-prod
   # Expected: "Available": true
   ```

   Changing the CNAME prefix later means replacing the EB environment. Never
   do that out of band: see the teardown order in section 7.

3. **`/the-drop/prod/origin-secret`** exists (section 2a).

From the repo root:

```bash
cd infra/cdk
cdk deploy TheDropStack-prod --context env=prod
```

This creates:

- VPC with public and private-isolated subnets (`vpc.ts`)
- RDS PostgreSQL in private-isolated subnets (`database.ts`)
- Elastic Beanstalk application and environment, with the API security group
  attached and EB's default instance group disabled (`api.ts`)
- SQS queue + DLQ + EventBridge rules (`jobs.ts`)
- S3 frontend bucket + CloudFront distribution, with the `/api/*` origin on the
  EB CNAME and the `X-Origin-Verify` header (`frontend.ts`)
- S3 deploy-artifacts bucket (`deploy-artifacts.ts`)
- ECR repository `the-drop-api-prod` for the API image (`api-image.ts`)
- SSM String parameter `/the-drop/prod/frontend-url` (`frontend.ts:88-91`)

Note the CloudFront distribution ID from the CDK outputs (or from the AWS
console). You need it for the `CLOUDFRONT_DIST_ID` GitHub secret in step 4.

```bash
aws cloudfront list-distributions \
  --query "DistributionList.Items[?Comment=='TheDropStack-prod/Frontend/Distribution'].{Id:Id,Domain:DomainName}" \
  --output table
```

If the comment-based filter doesn't match, list all distributions and find
the one whose origin points to the EB endpoint.

Go back to step 4 and set `CLOUDFRONT_DIST_ID` in the GitHub environment. Then
replace `DISTRIBUTION_ID` in the deploy policy's `CloudFrontReadDomain`
statement (section 3) with the same ID and rerun its `put-user-policy`.

### 5b. Database migrations and genre seed

The API applies pending migrations and the genre seed when its container starts, before it
listens (`apps/api/src/db/migrate.ts`, called from `server.ts` only when deployed). Nothing is run
by hand and nothing needs access to RDS from outside the VPC: RDS stays in private-isolated
subnets, and the container reaches it the way it always has.

- **What runs.** drizzle-orm's migrator applies every journal entry newer than the last applied
  one, all in one transaction, then the idempotent genre seed. The SQL files and the journal are
  copied into the image (`dist/db/migrations`, by the Dockerfile). `drizzle-kit` is not in the image.
- **Lock.** One `pg.Client` holds a session advisory lock (key `7331003`, bigint form) for the whole
  run, so two containers starting together apply each migration once. A lock held by someone else
  for more than 120 s fails boot.
- **Timeouts.** Once it holds the lock, each statement gets a 5 s `lock_timeout` and a 60 s
  `statement_timeout`. The session ends itself after 60 s idle, so a dead host frees the lock.
- **TLS.** The connection to RDS is verified TLS against the AWS RDS global CA bundle committed in
  `apps/api/certs/rds-global-bundle.pem` (RDS PG 16 refuses plaintext by default). `DB_HOST` must be
  the RDS endpoint name, not an IP, because the certificates carry no IP name. When deployed, config
  refuses a `DATABASE_URL` with a query string and `NODE_TLS_REJECT_UNAUTHORIZED=0`.
- **Logs.** The container logs a line with `"event":"migrations"` and an `outcome`: `done` (with
  `applied`, `total`, `schemaAhead`, `genresInserted`, `ms`), `waiting_for_lock`, `db_unreachable`
  (a retry) or `failed`. A `failed` line carries `code`, `phase` and `committed`: `committed:false`
  (`phase` `before_commit`) means the batch rolled back and the database is as it was;
  `committed:true` (`phase` `committed` or `seed`) means the batch **is applied** and a later step
  failed. The two need opposite fixes (below). The `committed:false` reading is certain only when `code` is the migration's own SQLSTATE (42xxx, 22xxx, 23xxx, 55P03, 57014). With no `code`, a Node code, 57P01/57P02 or 08xxx the connection may have dropped while the COMMIT was in flight, so edit nothing and re-run the failed Deploy run unchanged (`gh run rerun RUN_ID`); its `done` line shows `applied:0` if the batch had committed and applies it now if not. The journal can't be checked from outside the VPC, and a rerun is safe either way.
  The line's `error` object is an allowlist: `type`, `pgCode`, `pgConstraint`, and pg's `schema`, `table`,
  `column`, `dataType` and `routine`, plus drizzle's `query` (the migration's SQL, never its params). It
  has no message, stack or `detail`, because pg's message can quote a user's value. A failure with no
  `pgCode` (a TLS or network error) is identified by `code` and `type` alone. Retrieval commands are in
  section 7.
- **If it fails.**
  - `committed:false`: a bad migration, a timeout or a lock wait rolls the whole batch back. The
    database is unchanged, the process exits non-zero and nothing listens on the new SHA, so
    `verify` (5c step 5) times out on "health reports version X" and the frontend is not synced.
  - `committed:true`: the batch committed and the genre seed (or the check after the commit) then
    failed, for example a lock timeout on `genres`. The new migrations **are applied**, the process
    still exits and nothing listens on the new SHA. Do not edit those migration files: drizzle
    skips an edit to a migration already in `drizzle.__drizzle_migrations`, so prod's schema would
    differ from the repo's. Fix the cause (usually a transient lock; a redeploy of the same SHA
    then applies nothing and re-runs the seed) or ship a new migration; section 7 has the steps.
  - RDS unreachable: the process retries with a growing wait (1 s up to 30 s) and listens once the
    database is back. The log is a warning for the first 10 attempts, then an error.
  - A wrong password, RDS refusing plaintext, a missing database, or any TLS failure (a wrong CA
    or name, a server without TLS) is permanent: it exits at once with the code in the log.
  - On SingleInstance, if EB stops the old container first, a failed migration leaves nothing
    serving until you roll back (section 7). That is accepted for now.

**Rules for migration authors.**

1. Pending migrations run in **one transaction**: no `CONCURRENTLY`, no explicit
   `BEGIN`/`COMMIT`, nothing else that can't run in a transaction block. A fresh database applies
   the whole journal in one transaction, so **no migration ever uses a value added by `ADD VALUE`**;
   only application code may use it.
2. Each statement must finish in under **60 s** on prod data, and the whole batch well under
   **2 minutes**, because boot waits for it and `verify` allows 3. A long backfill ships as a job,
   not a migration.
3. **Expand/contract:** every migration must be safe for the previous release's code, because of
   rollback and possible overlap. Contract steps go in a later release than the code that stops
   needing the old shape.
4. A migration that **fails before the commit** (`committed:false`) never applied there (one
   transaction). Fix it in place, and recreate any dev database that applied the old text; a later
   migration can't help, since drizzle runs the failing one first. A migration that is **already
   applied** (`committed:true`, or any earlier deploy) is never edited: drizzle ignores the edit, so
   the file and the database would silently diverge. Fix forward with a new migration. Only trust
   `committed:false` when `code` is the migration's own SQLSTATE (42xxx, 22xxx, 23xxx, 55P03, 57014);
   otherwise the connection may have dropped mid-COMMIT, so edit nothing and re-run the failed Deploy
   run unchanged (5c).
5. Advisory key `7331003` is the migration lock. No other code takes it.
6. **No personal data in a migration.** A failed statement's text is logged (the `error.query`
   field), and the file is in git anyway. Data fixes that touch users run as a job, not a migration.

Local and CI databases still use `npm run db:migrate -w apps/api` (`drizzle-kit migrate`, the same
migrator and table) and `npm run db:seed:genres -w apps/api`.

**Migration 0006 (notification `dedup_key`) and later schema changes.** The
first deploy does not need any special ordering: it runs migrations 0000-0006
on an empty database and no old code is running against it.

For later deploys, treat schema changes as expand/contract. Ship an additive
change first (nullable column, new index) that old and new code both work
against, deploy the code that uses it, and only then run the contract step
(NOT NULL, drop old columns or indexes). Before the NOT NULL, re-backfill
rows that old code wrote during the expand window. A targeted `ON CONFLICT`
only covers the index it names, so any other unique index still present
can still raise. New code never runs on an unmigrated schema: the container migrates
before it listens. Old code meets the new schema only on a rollback, or during the container swap
if EB starts the new container before it stops the old one (UNVERIFIED; check F5 in 5e settles it).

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

EB never builds the image. The workflow (or a workstation, below) builds
`apps/api/Dockerfile` for `linux/amd64`, pushes it to the ECR repository
`the-drop-api-prod` tagged with the commit SHA, and hands EB a bundle that holds
only `Dockerrun.aws.json` (version 1, naming that image, container port 3000) and
`.ebextensions/`. EB pulls the image with the instance role's pull-only ECR
permissions and starts it. The repository has immutable tags, so the script skips
the build and push when the SHA's tag already exists, which keeps re-runs safe. It
keeps the newest 20 images; the version labels in EB point at tags, so a rollback
past 20 deploys has no image to pull (section 7).

The deploy workflow triggers automatically after a successful CI run on the
`main` branch (`deploy.yml:15-18`). To trigger it:

1. Push any commit to `main` (or merge a PR).
2. CI runs (lint, typecheck, test, build).
3. If CI passes, the Deploy workflow runs.

CI has no manual trigger. You can re-run the latest CI run on `main` from the
Actions tab to deploy without a new commit. The EB version label is the
commit SHA, and the workflow skips `create-application-version` when that
label already exists, so a re-run after a failed attempt is safe. If EB says
the environment is Ready and Green on that SHA and a request through
CloudFront already shows that SHA in `/api/v1/health`, the re-run skips
`update-environment` too and goes straight to the checks. EB's label alone
doesn't prove the instance runs the SHA: after a failed build EB can keep the
new label and report Green while the old container still serves. So when
CloudFront shows another version, or the request fails, the re-run updates the
environment again. If a previous update is still in progress, the run waits for
it to finish (inside the 20 minutes below) before calling `update-environment`,
which EB rejects until the environment is Ready. If EB stays busy so long that
less than 12 minutes of the 20 are left, the run fails without updating; re-run
it once EB is Ready.

Re-running CI for a commit from before the image flow fails at the missing
`build-api-image.sh`, before anything is uploaded, so EB is never handed that commit's
Dockerfile bundle (section 6g). Deploy a newer commit instead; a rollback is the manual
`update-environment` in section 7.

The first deploy will:

1. Write the commit SHA to `apps/api/build-info.json`, build the image with it
   inside, push it to ECR (unless the tag exists), then upload the small EB
   bundle to `s3://the-drop-deploy-artifacts-prod/`
2. Create an EB application version (unless one with that label exists)
3. Wait for any update still running to finish, then update the environment to
   that version, unless a re-run finds it Ready and Green there with CloudFront
   already serving it (`infra/cdk/scripts/deploy-api.mjs rollout`)
4. Poll EB every 15 seconds until the environment is Ready on that version with
   Green health on 3 polls in a row. After an update, EB must also have logged
   at least one event since the update started (it logs one when an update
   begins), so an events query that silently returns nothing can't pass the run.
   Any ERROR or FATAL event from EB since the update fails the run, as does Red
   health once Ready on the new version or an Aborting, Terminating or
   Terminated environment. After an ERROR event the run keeps polling until EB
   leaves Updating before it fails, so the job holds the deploy lock until EB is
   done and a queued deploy doesn't start into a half-finished update. A describe
   call that fails transiently (throttling, a network error) is retried on the
   next poll; a permission or credential error, a bad parameter or an unknown
   distribution is not. Steps 3 and 4 share one 20-minute limit.
5. Check the API through CloudFront (`deploy-api.mjs verify`): look up the
   distribution's domain, poll `/api/v1/health` until its `version` is the
   deployed SHA, then require a 200 JSON response from `/api/v1/genres`. Health
   skips the origin-secret and proxy-chain guards, so the genres call is what
   catches a wrong `X-Origin-Verify` value or a short proxy chain. It passes
   only on 2 good checks in a row, 5 seconds apart. Up to 3 minutes.
6. Sync the frontend build to `s3://the-drop-frontend-prod/`
7. Invalidate `/index.html` in CloudFront

If step 3, 4 or 5 fails, the job stops and the frontend is not touched. The
steps have timeouts above the scripts' worst cases (35 and 8 minutes, which
allow for AWS CLI calls killed after 120 seconds), so the scripts report the
failure, not GitHub. The job has a 75-minute timeout (the image build and push get 15 minutes).

A migration failure shows up as step 5 timing out (health never reports the new
SHA), not as an EB error. Look in the EB logs for `"event":"migrations"` (log
retrieval is in section 7). If the line says `"outcome":"failed"`, nothing is
serving on the new SHA. Read its `committed` field before touching the migration:

- `"committed":false`: the batch rolled back and the database is unchanged. Roll back first
  (section 7, "After a failed migration"), then fix the migration in place and redeploy. **Only when
  `code` is the migration's own SQLSTATE** (42xxx, 22xxx, 23xxx, 55P03, 57014). With no `code`, a Node
  code, 57P01/57P02 or 08xxx the connection may have dropped while the COMMIT was in flight and the batch
  may be applied: edit nothing and re-run the failed Deploy run unchanged (`gh run rerun RUN_ID`). Its
  `done` line shows `applied:0` if the batch had committed and applies it now if not. The journal can't
  be checked from outside the VPC, and a rerun is safe either way.
- `"committed":true`: the batch is applied; only the seed (or the check after the commit) failed.
  Do not edit the migration files: drizzle ignores edits to an applied migration. Roll back if
  nothing is serving (section 7), then fix forward: a new migration, or the seed or its cause, and
  redeploy.

The event cutoff for step 4 comes from EB's own clock where it can. Before
`update-environment` the script reads EB's recent events (back to one minute
before the runner's clock) and starts the ERROR check 1 ms after the newest one,
so an earlier deploy's errors, such as the failed deploy this one queued behind,
don't fail this run. With no recent event the cutoff is the runner's clock one
minute before, and the minute covers any skew between the two clocks. An ERROR
event that appears after the cutoff and isn't from this update means something
else changed the environment during the deploy.

EB will pull the image from ECR and start the container. On boot, the app:

1. Reads `SSM_PARAM_PREFIX=/the-drop/prod` (set by `api.ts:217-221`)
2. Calls `loadSecretsFromSsm` which fetches all params under that prefix
   (`secrets.ts:17-34`)
3. Constructs `DATABASE_URL` from `DB_HOST`, `DB_PORT`, `DB_NAME`,
   `DB_USER` (EB env vars from `api.ts:182-201`) + `DB_PASSWORD` (from SSM)
   (`secrets.ts:37-39`)
4. Validates the full env schema (`config/index.ts`), including that `DATABASE_URL`
   has no query string
5. Reads the RDS CA bundle (`db/client.ts`); a missing file fails boot here
6. Applies pending migrations and the genre seed over verified TLS (`db/migrate.ts`,
   section 5b). Nothing below runs until this finishes; a failure exits the process
7. Starts the Express server on port 3000 (`server.ts`)
8. Starts the SQS poller if `SQS_QUEUE_URL` is set (`server.ts`)

### First app deploy from a workstation

Do this once, after `cdk deploy` has created the repository (5a), instead of waiting
for the workflow. Run it in Git Bash from the repo root, on a commit that is pushed
and passed CI, with credentials for the deploy user (or an admin). Docker must be
running. The SHA must be a commit made after the image flow landed: an older label
such as the failed source bundle `069df192...` already exists in EB, so the label
check would skip creating it and EB would redeploy that bundle.

```bash
export AWS_REGION=us-east-2
export SHA=$(git rev-parse HEAD)
export EB_ENVIRONMENT=the-drop-api-prod
export CLOUDFRONT_DIST_ID=EZVMLKLD7NY39

# Build, push to ECR (skipped if the tag exists), write deploy.zip.
# Refuses unless HEAD is $SHA and the image's inputs are committed.
bash infra/cdk/scripts/build-api-image.sh

aws s3 cp deploy.zip "s3://the-drop-deploy-artifacts-prod/api/$SHA.zip"
aws elasticbeanstalk create-application-version \
  --application-name the-drop-api-prod --version-label "$SHA" \
  --source-bundle "S3Bucket=the-drop-deploy-artifacts-prod,S3Key=api/$SHA.zip"

# Roll out, then check through CloudFront (same scripts as the workflow)
node infra/cdk/scripts/deploy-api.mjs rollout
node infra/cdk/scripts/deploy-api.mjs verify

# Frontend, only after verify passes. The SPA build is not in the repo checkout.
npm ci && npx turbo run build --filter=@the-drop/web
aws s3 sync apps/web/dist/assets/ s3://the-drop-frontend-prod/assets/ \
  --delete --cache-control "public, max-age=31536000, immutable"
aws s3 sync apps/web/dist/ s3://the-drop-frontend-prod/ \
  --delete --exclude "assets/*" --exclude "index.html" \
  --cache-control "public, max-age=300"
aws s3 cp apps/web/dist/index.html s3://the-drop-frontend-prod/index.html \
  --cache-control "public, max-age=0, must-revalidate"

# MSYS_NO_PATHCONV=1: without it Git Bash rewrites "/index.html" into a Windows path
MSYS_NO_PATHCONV=1 aws cloudfront create-invalidation \
  --distribution-id "$CLOUDFRONT_DIST_ID" --paths "/index.html"
```

If the `create-application-version` call says the label exists, that is fine on a
re-run (the bundle was uploaded again, which is harmless); go on to `rollout`.

On Windows, `docker login` to ECR can fail with `error storing credentials ... The stub received
bad data`: the ECR token is too large for Windows Credential Manager, and the Docker CLI uses it
whenever `docker-credential-wincred` is on PATH, even with an empty config. For one run, give
Docker a throwaway config and hide Docker Desktop's `resources/bin` from PATH, then delete the
config (it holds the 12-hour token in plain text):

```bash
cfg=$(mktemp -d); shim=$(mktemp -d); bin="$LOCALAPPDATA/Programs/DockerDesktop/resources/bin"
printf '{"cliPluginsExtraDirs":["%s"]}\n' "$(cygpath -w ~/.docker/cli-plugins | sed 's/\\/\\\\/g')" > "$cfg/config.json"
printf '#!/usr/bin/env bash\nexec "%s/docker.exe" "$@"\n' "$(cygpath -u "$bin")" > "$shim/docker"
chmod +x "$shim/docker"
PATH="$shim:$(echo "$PATH" | tr ':' '\n' | grep -v 'DockerDesktop/resources/bin' | paste -sd:)" \
  DOCKER_CONFIG="$(cygpath -w "$cfg")" bash infra/cdk/scripts/build-api-image.sh
rm -rf "$cfg" "$shim"
```

### 5d. Set CLOUDFRONT_DIST_ID (if not done already)

If you skipped this in step 5a, do it now, along with the `DISTRIBUTION_ID` in
the deploy policy. The deploy workflow needs it to check the API through
CloudFront (before the API deploy on a re-run, and before the frontend goes out)
and to invalidate the CloudFront cache afterwards. Without the secret the deploy
step fails before it touches EB. With the secret but without the policy
`DISTRIBUTION_ID`, the run fails after the API deploy and the frontend is not
touched. Re-run it once both are set.

### 5e. Smoke checks

After the first deploy completes, run these in order. **The site stays
unannounced until all of them pass.** If a step fails, stop and keep the output;
don't widen the security group or change the hop count to make it pass.

In prod the chain is viewer -> CloudFront -> nginx on the instance -> the
container, and the API trusts two proxy hops (`TRUST_PROXY_HOPS=2`). Steps 1-3
confirm that chain is what the API assumes.

```bash
CF=CLOUDFRONT_DOMAIN   # distribution domain from step 5a
EB_CNAME=the-drop-api-prod.us-east-2.elasticbeanstalk.com
```

**Migrations and TLS (first deploy).** Pull the EB logs (section 7) and confirm:

- **F1.** The deploy's `verify` passed. That implies the tables exist, since `/genres` returning
  200 needs them.
- **F2.** The tail shows `"event":"migrations","outcome":"done"` with `applied` equal to `total`
  (the journal's entry count) and a `genresInserted` count, and no `db_unreachable` or
  `waiting_for_lock` lines.
- **F3.** `/api/v1/genres` through CloudFront returns the whole seeded tree, not an empty list
  (`verify` only checks for 200 JSON).
- **F4.** If the migrator fails with code `28000` or `28P01` and a "no encryption" style message,
  or with a TLS code (`SELF_SIGNED_CERT_IN_CHAIN`, `ERR_TLS_CERT_ALTNAME_INVALID`, ...), stop: the
  CA bundle or `DB_HOST` is wrong. It fails closed; don't set `sslmode` in the URL (config refuses
  it) and don't turn certificate checking off.
- **F5.** **Before announcing, deploy a second, trivial commit.** Its log should show `applied:0`.
  Read `/var/log/eb-engine.log` in the bundle logs for the order of image pull, old-container
  stop, new-container start and hooks, and compare the old container's last log time with the new
  container's `migrations` line. This settles whether EB stops the old container before it
  starts the new one (the README's "releases must not overlap" contract depends on it).
- **F6.** Time from container start to "listening" on the first deploy, against `verify`'s 3-minute
  budget.
- **F7.** If any deploy fails at the migrator, note whether EB logged an ERROR event or only
  `verify` caught it, and whether EB restarted the container. Never induce this in prod.

**0. Your own IPv4.**

```bash
curl -4 -s https://checkip.amazonaws.com
```

**1. A clean request through CloudFront returns 200.**

```bash
curl -s -o /dev/null -w "%{http_code}\n" https://$CF/api/v1/genres
# Expected: 200
```

This is a non-health route on purpose: health is exempt from the origin-secret
check and the proxy-chain guard, so it can't catch either. A 403 means the
`X-Origin-Verify` value CloudFront sends doesn't match `ORIGIN_SECRET` in the
app (see 6f). A 5xx with `proxy_chain_short` in the logs means the chain is
shorter than the hop count (nginx isn't appending): stop there.

Also check the rest:

```bash
curl https://$CF/api/v1/health
# Expected: {"status":"ok","version":"<the deployed commit SHA>"}

curl -I https://$CF/
# Expected: 200, Content-Type: text/html

aws elasticbeanstalk describe-environment-health \
  --environment-name the-drop-api-prod \
  --attribute-names All
```

If EB health turns Red or Severe because it can't confirm port 80 is open (the
instance group allows port 80 only from the prefix list), stop there. Don't
open the group.

**2. A forged `X-Forwarded-For` is ignored.**

The API writes one `proxy_chain` log line per process, on the first request
that carries `X-Forwarded-For`. Step 1 used it up, so restart the app server
first, wait for the environment to be healthy again, then send the request
immediately, before any other traffic:

```bash
aws elasticbeanstalk restart-app-server --environment-name the-drop-api-prod

curl -s -H 'X-Forwarded-For: 203.0.113.7' https://$CF/api/v1/genres
```

Fetch the logs and find the `proxy_chain` line:

```bash
aws elasticbeanstalk request-environment-info --environment-name the-drop-api-prod --info-type tail
# wait a few seconds, then:
aws elasticbeanstalk retrieve-environment-info --environment-name the-drop-api-prod --info-type tail
# open the returned URL
```

In that line:

- `ip` equals your IPv4 from step 0;
- `xff` has 3 entries: `203.0.113.7, <your IP>, <edge IP>`;
- the second entry from the right is your IP, and the rightmost is not.

If the line shows a different request (someone else's request came first),
restart the app server and repeat.

**3. Two `X-Forwarded-For` headers.** Every request line logs the raw header, so
check that the joined value still ends `<your IP>, <edge IP>`:

```bash
curl -s -H 'X-Forwarded-For: 203.0.113.7' -H 'X-Forwarded-For: 203.0.113.8' https://$CF/api/v1/genres
```

**4. Security group and instance.**

The direct request below must **time out** (the one check in this document that
is meant to fail to connect):

```bash
curl --max-time 10 http://$EB_CNAME/api/v1/health
# Expected: times out (curl exit code 28). Any response means the lockdown failed.
```

The instance has exactly one security group, the API group:

```bash
aws ec2 describe-instances \
  --filters "Name=tag:elasticbeanstalk:environment-name,Values=the-drop-api-prod" \
            "Name=instance-state-name,Values=running" \
  --query "Reservations[].Instances[].SecurityGroups[].GroupId"
# Expected: one ID

aws ec2 describe-security-group-rules \
  --filters Name=group-id,Values=SG_ID \
  --query "SecurityGroupRules[?IsEgress==\`false\`]"
# Expected: one rule: tcp 80 from the CloudFront prefix list
```

**5. The origin is our own environment.**

```bash
aws elasticbeanstalk describe-environments --environment-names the-drop-api-prod \
  --query 'Environments[0].CNAME'

aws cloudfront get-distribution-config --id CLOUDFRONT_DIST_ID \
  --query "DistributionConfig.Origins.Items[?CustomOriginConfig].DomainName"

nslookup $EB_CNAME
```

The first two must be the same name, and `nslookup` must return the instance's
public IP (`aws ec2 describe-instances` shows it). If the CNAME differs, the
distribution is pointing at a hostname we don't own: disable the distribution
at once.

Replace `CLOUDFRONT_DOMAIN` with the distribution domain from step 5a,
`SG_ID` with the ID from the first command, and `CLOUDFRONT_DIST_ID` with the
distribution ID.

Rerun step 1 after every EB platform update, and rerun steps 1-5 after HTTPS is
added to the instance (its nginx server block must append `X-Forwarded-For`).

## 6. Known Risks

### 6a. EB solution stack retirement

`infra/cdk/lib/constructs/api.ts:96` hardcodes:

```
64bit Amazon Linux 2023 v4.15.3 running Docker
```

This was the current Docker platform as of 2026-12-22 (it previously said
`v4.13.9`, since retired). AWS keeps retiring these strings, so a
deploy weeks from now may need a newer one. If the stack name is retired,
`cdk deploy` fails with an "invalid solution stack" error.

Check what is currently available:

```bash
aws elasticbeanstalk list-available-solution-stacks \
  --region us-east-2 \
  --query "SolutionStacks[?contains(@, 'running Docker')]" \
  --output table
```

If `v4.15.3` is not listed, replace the string in `api.ts:96` with the
newest listed version before deploying.

### 6b. CloudFront-to-EB traffic is unencrypted

**Unencrypted transit (open).** `frontend.ts` sets the `HTTP_ONLY` protocol
policy for the EB origin. Traffic from CloudFront edge servers to the EB
instance travels over the public internet unencrypted. Request and response
bodies, including auth tokens in headers and the `X-Origin-Verify` value, are
visible to anyone on the network path between the CloudFront edge and the EC2
instance. This is owned by BFD-5 (T0): put an ACM certificate on the instance
(or a load balancer with a TLS listener), change the CloudFront origin to
`HTTPS_ONLY`, and swap the one security group rule from port 80 to 443.

**Direct access (closed).** The API security group admits only the CloudFront
origin-facing managed prefix list
(`com.amazonaws.global.cloudfront.origin-facing`) on port 80, nothing else, and
it is the only group on the instance (EB's default group is disabled). That
list covers every CloudFront customer, so the API also rejects `/api/*`
requests (health excepted) that don't carry the `X-Origin-Verify` secret. Both
controls are checked in section 5e. Dev has no CloudFront, so its group stays
open on port 80.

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

### 6d. Migrations run at container start

Covered in section 5b. Things to know:

- Whether EB stops the old container before it starts the new one is UNVERIFIED (check F5 in
  5e). If it starts the new one first, old code runs against the new schema from the migration's
  commit until the old container stops. Expand/contract migrations (5b rule 3) make that safe.
- A migration lock held by another session for more than 120 s fails boot.
- A migration slower than `verify`'s 3-minute budget gives a false failure: the schema is migrated and
  the new SHA serves a little late, but the job has already failed and the frontend is not synced.
  Re-run the deploy: CloudFront already serves the SHA, so the re-run skips the update and syncs the
  frontend. The same applies after `db_unreachable` retries that outlast the budget.
- A failed migration leaves nothing serving if EB stopped the old container first. Nothing rolls
  back by itself (7, "After a failed migration").
- The app connects as the RDS master user, so it holds DDL rights until SEC-INF-10 moves the pool to
  a separate role. The migrator runs in-process with the same credentials.
- Every restart (`restart-app-server`, a configuration deployment, an instance replacement) runs
  the migrator again. With nothing pending it takes one lock, one select and an empty transaction.
- The CA bundle in `apps/api/certs` is pinned by a unit test that fails when any certificate in it
  expires within 12 months. Refresh it from AWS's truststore (see `apps/api/certs/README.md`) when
  that happens.

### 6e. EB service-linked role

In a fresh AWS account that has never used Elastic Beanstalk, the
service-linked role `AWSServiceRoleForElasticBeanstalk` may not exist.
EB auto-creates it on first use, but the IAM principal running `cdk deploy`
needs `iam:CreateServiceLinkedRole` permission. If you are using an admin
role or the root account, this is not a problem. If you are using a scoped
IAM user for CDK, make sure it has this permission.

### 6f. Rotating the origin secret

The API reads `ORIGIN_SECRET` at boot and CloudFront takes its copy from the
same parameter at `cdk deploy`, so a rotation needs a deploy and an app
restart. There's no window where both values work: expect a few minutes of 403s
on `/api/*`.

```bash
aws ssm put-parameter --name "/the-drop/prod/origin-secret" \
  --type String --overwrite --value "$(openssl rand -hex 32)"

cd infra/cdk
cdk deploy TheDropStack-prod --context env=prod

# Confirm CloudFront's header value actually changed before restarting the app
aws cloudfront get-distribution-config --id CLOUDFRONT_DIST_ID \
  --query "DistributionConfig.Origins.Items[?CustomOriginConfig].CustomHeaders"

aws elasticbeanstalk restart-app-server --environment-name the-drop-api-prod
```

Compare the header value with the new parameter. If it is still the old value,
the deploy didn't pick up the change; don't restart the app, or every request
gets a 403. Then rerun step 1 of section 5e.

### 6g. The t3.micro can't build the image

The first prod deploy (2026-12-22) gave EB a source bundle with the Dockerfile, so EB
built the image on the instance. It failed: no response from the instance for about
14 minutes (21:06 to 21:20 UTC), "instances have not responded in the allowed command
timeout", then "Failed to deploy application". The health agent reported "No data
received from the instance" for 13+ minutes, and CPU sat flat near 53% (one core
pegged) with a 0 credit balance in unlimited mode, which points at Node GC thrash in
`npm ci` and `tsc` under 1 GB of RAM. No OOM kill showed in the console output, so the
memory cause is inferred, not proven.

A bigger instance would break the budget, so the image is built off the instance
(section 5c) and EB only pulls it. **Never hand EB a bundle with a Dockerfile again.**
`build-api-image.sh` is the only thing that should write the bundle. If the bundle is
ever changed, `unzip -l` it: it must hold `Dockerrun.aws.json` and `.ebextensions/` only.

## 7. Rollback and Teardown

### After a failed migration

First response to a `verify` failure whose log shows `"event":"migrations","outcome":"failed"`.
Read the line's `committed` field first (section 5b says why it matters):

- `"committed":false`: the batch rolled back, the database is unchanged and the previous image
  boots on it. Certain only when `code` is the migration's own SQLSTATE (42xxx, 22xxx, 23xxx, 55P03, 57014); with no `code`, a Node code, 57P01/57P02 or 08xxx the COMMIT may have been in flight when the connection dropped, so edit nothing and `gh run rerun RUN_ID` the failed Deploy run unchanged: its `done` line shows `applied:0` if the batch had committed and applies it now if not. The journal can't be checked from outside the VPC, and a rerun is safe either way.
- `"committed":true`: the batch is applied (the migrations are in `drizzle.__drizzle_migrations`).
  The previous image still boots on it only if the applied migrations are expand steps (5b rule 3).

1. Find the label to roll back to: **the last version that was actually healthy**, not the one
   created just before the failed SHA (that one may have failed too). The verify step of every
   successful Deploy run logs `CloudFront serves <sha> (2/2)`. A run whose jobs were skipped can
   also count as `success`, so take the newest of the last ten whose log has that line. `gh` must be
   logged in (`gh auth status`) and run from the repo checkout, or given `-R owner/repo`:

   ```bash
   gh run list --workflow deploy.yml --status success --limit 10 --json databaseId,createdAt
   gh run view RUN_ID --log | grep "CloudFront serves"   # first RUN_ID from the list that matches
   ```

   If the logs have expired (GitHub keeps them 90 days by default) and the old container still
   serves, `GET https://<distribution domain>/api/v1/health` returns `{"status":"ok","version":"<sha>"}`
   (`apps/api/src/app.ts:55-57`); that SHA is the running label.

   Check that the label still exists in EB, and see what the environment runs now:

   ```bash
   aws elasticbeanstalk describe-application-versions \
     --application-name the-drop-api-prod --version-labels LABEL \
     --query "ApplicationVersions[0].VersionLabel" --output text
   aws elasticbeanstalk describe-environments --environment-names the-drop-api-prod \
     --query "Environments[0].VersionLabel" --output text
   ```

   The environment's current label is not a safe choice by itself: after a failed update EB keeps
   the new label. Nothing has been deployed before the first deploy, so a first-deploy failure has
   no label to roll back to; fix and redeploy.

2. Roll back with the `update-environment` command below, then wait for Ready and Green.
3. Fix it, by `committed`:
   - `false`, with `code` the migration's own SQLSTATE (42xxx, 22xxx, 23xxx, 55P03, 57014): fix the
     migration in place (5b rule 4) and deploy again. With any other `code` (or none), edit nothing and
     `gh run rerun RUN_ID` the failed Deploy run unchanged; the journal can't be checked from outside the
     VPC, and a rerun is safe either way (see the first bullet).
   - `true`: do **not** edit the applied migration; drizzle ignores the edit and prod's schema would
     differ from the repo's. Fix forward with a new migration, or fix the seed or the lock that
     blocked it, and deploy again. A redeploy of the same SHA applies nothing and re-runs the seed.

If EB stopped the old container before the new one failed, nothing serves until step 2 finishes.
This is accepted for now.

After a **successful** migration, rolling back is safe only across expand steps (5b rule 3): old
code then runs on the new schema, and the migrator treats it as a no-op (`"schemaAhead":true`).

### Reading the container logs

```bash
aws elasticbeanstalk request-environment-info --environment-name the-drop-api-prod --info-type tail
# wait about 30 seconds, then:
aws elasticbeanstalk retrieve-environment-info --environment-name the-drop-api-prod --info-type tail
# open the returned URL and search for "event":"migrations"
```

### EB failed deploy rollback

The environment type is SingleInstance (`api.ts:147`). EB doesn't use an HTTP
health-check URL there (`healthcheck.config` only takes effect behind a load
balancer), and it does not reliably roll back a failed deploy. A failed deploy
can leave the environment degraded on the new version. The workflow's deploy
step or its CloudFront check then fails the run before the frontend changes.
Roll back manually:

```bash
aws elasticbeanstalk update-environment \
  --environment-name the-drop-api-prod \
  --version-label PREVIOUS_VERSION_LABEL
```

Each label is a commit SHA, and its bundle names the image tagged with that SHA in
ECR, so this works for any label from the image flow while that image still exists.
The repository keeps the newest 20 images; a label older than that has no image to
pull and the update fails. Labels from before the image flow hold a Dockerfile bundle
(section 6g), so never roll back to one. Check the image exists first:

```bash
aws ecr describe-images --repository-name the-drop-api-prod \
  --image-ids imageTag=PREVIOUS_VERSION_LABEL --query 'imageDetails[0].imagePushedAt'
```

List available versions:

```bash
aws elasticbeanstalk describe-application-versions \
  --application-name the-drop-api-prod \
  --query "ApplicationVersions[].{Label:VersionLabel,Date:DateCreated}" \
  --output table
```

### CDK destroy

The prod stack has termination protection (`the-drop-stack.ts`), so
`cdk destroy` fails until you turn it off. The next `cdk deploy` turns it
back on.

```bash
cd infra/cdk
aws cloudformation update-termination-protection \
  --no-enable-termination-protection --stack-name TheDropStack-prod
cdk destroy TheDropStack-prod --context env=prod
```

**Resources that survive `cdk destroy`:**

| Resource                             | Removal policy                      | Why                                                                                                   | Manual cleanup                                                                                                             |
| ------------------------------------ | ----------------------------------- | ----------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| S3: `the-drop-frontend-prod`         | RETAIN (`frontend.ts:42`)           | Avoid accidental data loss in prod                                                                    | Versioned (`frontend.ts:41`), so `rb --force` fails with BucketNotEmpty. Delete all versions first (see below)             |
| S3: `the-drop-deploy-artifacts-prod` | RETAIN (`deploy-artifacts.ts:24`)   | EB re-reads the live version's bundle from here on instance replacement (`deploy-artifacts.ts:25-27`) | Empty and delete: `aws s3 rb s3://the-drop-deploy-artifacts-prod --force`                                                  |
| ECR: `the-drop-api-prod`             | RETAIN (`api-image.ts`)             | Same as the artifacts bucket: no CDK-provisioned Lambda to empty it                                   | Delete: `aws ecr delete-repository --repository-name the-drop-api-prod --force`                                            |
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

**Never terminate the EB environment while the distribution still points at
it.** The API origin is a hostname (`the-drop-api-prod.us-east-2.elasticbeanstalk.com`).
Once the environment is gone, another AWS account can claim that name and would
receive every `/api/*` request, with passwords, tokens and the origin secret.
`cdk destroy` deletes the distribution first (an explicit
dependency in `frontend.ts`), but a console or `eb terminate` shortcut doesn't.
If the environment has already been terminated or replaced out of band:

1. Disable the distribution at once (or remove its `/api/*` origin).
2. Then rotate the origin secret (section 6f).

**Full teardown order:**

1. Disable the CloudFront distribution, or remove its `/api/*` origin, before
   anything touches the EB environment. Disabling takes a few minutes to deploy.
2. Disable RDS deletion protection (see above).
3. Run `cdk destroy TheDropStack-prod --context env=prod`. If the environment
   was ever terminated outside CloudFormation, rotate the origin secret
   (section 6f) before reusing the parameter.
4. Wait for CloudFormation to finish (RDS snapshot creation can take several
   minutes).
5. Delete the two retained S3 buckets.
6. Delete the RDS snapshot if you don't need it.
7. Delete the hand-created SSM parameters (including `origin-secret`).
8. Delete the deploy IAM user: `aws iam delete-user-policy --user-name the-drop-deploy --policy-name TheDropDeployPolicy && aws iam delete-access-key --user-name the-drop-deploy --access-key-id KEY_ID && aws iam delete-user --user-name the-drop-deploy`.
9. Optionally remove the CDK bootstrap stack: `cdk bootstrap --destroy` (only
   if no other CDK stacks use it in this account/region).
