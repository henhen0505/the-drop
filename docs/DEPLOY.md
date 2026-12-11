# The Drop: First AWS Deploy Runbook

Last verified on 2026-11-04 against the commit that adds this file. Every
command and parameter name was checked against the CDK constructs and
application code at that commit. If the infra code changes, re-verify.

## 1. Prerequisites

**AWS account.** Henry's personal account. Not the PathPulse account: its
SCP denies EC2 in us-east-1. Free-tier eligible for the resources this stack
creates (t3.micro EB instance, db.t3.micro RDS, S3, CloudFront, SQS,
EventBridge).

**AWS CLI v2.** Install from https://aws.amazon.com/cli/ and configure a
profile with admin-level access (needed for CDK bootstrap and deploy):

```bash
aws configure --profile the-drop
# Access key, secret key, region, output format
```

**Region: us-east-1.** A custom domain on CloudFront needs its ACM
certificate in us-east-1, so this keeps everything in one region. The deploy
workflow hardcodes `us-east-1`
(`.github/workflows/deploy.yml:56`). No CDK code bakes in a region
(`infra/cdk/bin/cdk.ts:12-16`), but you must set it in your environment so
CDK and CloudFormation target the same region as the workflow:

```bash
export AWS_PROFILE=the-drop
export CDK_DEFAULT_ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
export CDK_DEFAULT_REGION=us-east-1
```

**Node 24** (matches CI, `.github/workflows/ci.yml:20`, and the API image,
`apps/api/Dockerfile`). Node 22 also works for the CDK commands.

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

### 2a. Required parameters

These must exist before `cdk deploy` (the stack references `db-password` at
deploy time via a CloudFormation dynamic reference) and before the first app
boot (the app validates all required env vars at startup).

| SSM name                     | Type         | Becomes env var | Where it is read                                                                                                                         |
| ---------------------------- | ------------ | --------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `/the-drop/prod/db-password` | SecureString | `DB_PASSWORD`   | `secrets.ts:37-39` (constructs `DATABASE_URL`); also `database.ts:37-39` (`rds.Credentials.fromPassword` resolves it at CFN deploy time) |
| `/the-drop/prod/jwt-secret`  | SecureString | `JWT_SECRET`    | `secrets.ts:28-29` -> `config/index.ts:25` (must be >= 32 chars)                                                                         |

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

- `DISTRIBUTION_ID` is a placeholder until step 5a creates the distribution;
  5a says when to fill it in. Until then the workflow's CloudFront check fails
  at once with AccessDenied, after the API deploy and before the frontend.
- The deploy step reads `DescribeEnvironments` and `DescribeEvents` while it
  waits. Both the deploy step (on a re-run) and the CloudFront check read the
  distribution's domain name with `GetDistribution`
  (`infra/cdk/scripts/deploy-api.mjs`).
- `aws s3 sync --delete` (`deploy.yml:133-140`) compares local and remote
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
| `CLOUDFRONT_DIST_ID`    | CloudFront distribution ID | `deploy.yml:109,122,147` (not known until after step 5a; come back for this) |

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
   (`vpc.ts`, currently `us-east-1` and `us-east-2`). In any other region the
   deploy fails on purpose rather than opening the group. Confirm the ID and
   the list's size in your deploy region:

   ```bash
   aws ec2 describe-managed-prefix-lists \
     --region REGION \
     --filters Name=prefix-list-name,Values=com.amazonaws.global.cloudfront.origin-facing \
     --query "PrefixLists[].{Id:PrefixListId,MaxEntries:MaxEntries}"
   ```

   The `Id` must match the mapping. The list counts as `MaxEntries` rules
   against the security group's inbound rule quota (default 60), and the
   group holds one rule on port 80, so the default quota is enough. If
   `MaxEntries` is larger than the quota, request an increase before deploying.

2. **Origin hostname.** CloudFront refuses an IP address as an origin, so the
   API environment sets a CNAME prefix (`the-drop-api-prod`, in `api.ts`) and
   the origin is `the-drop-api-prod.REGION.elasticbeanstalk.com`. Check the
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

**This is a real gap in the deploy pipeline.** Neither `cdk deploy` nor the
GitHub Actions workflow runs migrations or seeds. You must run them
manually, and the database is not reachable from outside the VPC.

RDS is in private-isolated subnets (`database.ts:35`,
`publiclyAccessible: false` at `database.ts:45`). Only the API security
group can reach it on port 5432 (`vpc.ts:81-85`). There is no NAT gateway
(`vpc.ts:20-21`), no bastion host, and no VPN.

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
   role. The instance role created in `api.ts:48-54` does not include this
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

Re-running CI for a commit from before this check existed fails at the missing
`deploy-api.mjs`, after the bundle upload. Deploy a newer commit instead; a
rollback is the manual `update-environment` in section 7.

The first deploy will:

1. Write the commit SHA to `apps/api/build-info.json`, then build and upload
   the API bundle to `s3://the-drop-deploy-artifacts-prod/`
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
failure, not GitHub. The job has a 60-minute timeout. Step 5 needs section 5b
done first: without the tables, `/api/v1/genres` returns 500 and the run stops
there.

The event cutoff for step 4 comes from EB's own clock where it can. Before
`update-environment` the script reads EB's recent events (back to one minute
before the runner's clock) and starts the ERROR check 1 ms after the newest one,
so an earlier deploy's errors, such as the failed deploy this one queued behind,
don't fail this run. With no recent event the cutoff is the runner's clock one
minute before, and the minute covers any skew between the two clocks. An ERROR
event that appears after the cutoff and isn't from this update means something
else changed the environment during the deploy.

EB will pull the Docker image, build it from the Dockerfile
(`apps/api/Dockerfile`), and start the container. On boot, the app:

1. Reads `SSM_PARAM_PREFIX=/the-drop/prod` (set by `api.ts:196-200`)
2. Calls `loadSecretsFromSsm` which fetches all params under that prefix
   (`secrets.ts:17-34`)
3. Constructs `DATABASE_URL` from `DB_HOST`, `DB_PORT`, `DB_NAME`,
   `DB_USER` (EB env vars from `api.ts:161-180`) + `DB_PASSWORD` (from SSM)
   (`secrets.ts:37-39`)
4. Validates the full env schema (`config/index.ts:17-178`)
5. Starts the Express server on port 3000 (`server.ts:22`)
6. Starts the SQS poller if `SQS_QUEUE_URL` is set (`server.ts:27-29`)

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
EB_CNAME=the-drop-api-prod.REGION.elasticbeanstalk.com
```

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
`REGION` with the deploy region, `SG_ID` with the ID from the first command, and
`CLOUDFRONT_DIST_ID` with the distribution ID.

Rerun step 1 after every EB platform update, and rerun steps 1-5 after HTTPS is
added to the instance (its nginx server block must append `X-Forwarded-For`).

## 6. Known Risks

### 6a. EB solution stack retirement

`infra/cdk/lib/constructs/api.ts:82` hardcodes:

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

If `v4.13.9` is not listed, replace the string in `api.ts:82` with the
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

## 7. Rollback and Teardown

### EB failed deploy rollback

The environment type is SingleInstance (`api.ts:133`). EB doesn't use an HTTP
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
it.** The API origin is a hostname (`the-drop-api-prod.REGION.elasticbeanstalk.com`).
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
