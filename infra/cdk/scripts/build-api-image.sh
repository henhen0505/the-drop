#!/usr/bin/env bash
# Builds the API image off the EB instance, pushes it to ECR tagged with the commit SHA, and writes
# the EB bundle (Dockerrun.aws.json v1 + .ebextensions) that points EB at that image. Shared by the
# deploy workflow and a workstation, so the first deploy and every later one run the same steps.
#
# Why: the prod t3.micro (1 GB) can't build the image. The first deploy built it there and timed
# out (DEPLOY.md 6g). EB must only ever pull and run a prebuilt image.
#
# Inputs (environment):
#   SHA             required. Full 40-character commit SHA. Image tag and EB version label.
#   AWS_REGION      default us-east-2
#   ENV_NAME        default prod. The repository is the-drop-api-$ENV_NAME (infra/cdk api-image.ts).
#   AWS_ACCOUNT_ID  default: asked from STS. Required with DRY_RUN=1.
#   OUT             default deploy.zip (relative to the monorepo root)
#   DRY_RUN=1       build the image and the bundle, make no AWS call and push nothing.
#
# Run from anywhere: `bash infra/cdk/scripts/build-api-image.sh`. Needs docker and zip (or python).
set -euo pipefail

: "${SHA:?SHA is required (the full commit SHA)}"
case "$SHA" in
  *[!0-9a-f]* | "") echo "SHA must be lowercase hex: $SHA" >&2; exit 1 ;;
esac
if [ "${#SHA}" -ne 40 ]; then
  echo "SHA must be 40 characters, got ${#SHA}" >&2
  exit 1
fi

REGION="${AWS_REGION:-us-east-2}"
ENV_NAME="${ENV_NAME:-prod}"
DRY_RUN="${DRY_RUN:-0}"
OUT="${OUT:-deploy.zip}"
REPO="the-drop-api-$ENV_NAME"

ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
cd "$ROOT"

# The container port comes from the Dockerfile's EXPOSE, so the bundle can't drift from it.
PORT="$(sed -n 's/^EXPOSE[[:space:]]\{1,\}\([0-9]\{1,\}\).*/\1/p' apps/api/Dockerfile | head -n 1 | tr -d '\r')"
if [ -z "$PORT" ]; then
  echo "No EXPOSE port found in apps/api/Dockerfile" >&2
  exit 1
fi

if [ "$DRY_RUN" = "1" ]; then
  : "${AWS_ACCOUNT_ID:?AWS_ACCOUNT_ID is required with DRY_RUN=1 (a placeholder is fine)}"
  ACCOUNT="$AWS_ACCOUNT_ID"
else
  ACCOUNT="${AWS_ACCOUNT_ID:-$(aws sts get-caller-identity --query Account --output text | tr -d '\r')}"
fi
case "$ACCOUNT" in
  *[!0-9]* | "") echo "Account id must be digits: $ACCOUNT" >&2; exit 1 ;;
esac
REGISTRY="$ACCOUNT.dkr.ecr.$REGION.amazonaws.com"
IMAGE="$REGISTRY/$REPO:$SHA"

# The Dockerfile copies this into the image; /api/v1/health reports it for the CloudFront check.
printf '{"sha":"%s"}\n' "$SHA" > apps/api/build-info.json

push_needed=1
if [ "$DRY_RUN" != "1" ]; then
  aws ecr get-login-password --region "$REGION" \
    | docker login --username AWS --password-stdin "$REGISTRY"

  # Tags are immutable, so a re-run must not push again. Anything other than "image not found"
  # (denied, throttled, no such repository) fails the script instead of being read as "absent".
  if found="$(aws ecr describe-images --region "$REGION" --repository-name "$REPO" \
      --image-ids "imageTag=$SHA" --query 'length(imageDetails)' --output text 2>&1)"; then
    echo "Image $REPO:$SHA already exists, not building or pushing"
    push_needed=0
  elif printf '%s' "$found" | grep -q 'ImageNotFoundException'; then
    :
  else
    echo "ecr describe-images failed: $found" >&2
    exit 1
  fi
fi

if [ "$push_needed" = "1" ] && [ "$DRY_RUN" != "1" ]; then
  # The tag names a commit and can't be overwritten, so the image must come from exactly that
  # commit: HEAD at the SHA, and nothing uncommitted in what the Dockerfile copies.
  head="$(git rev-parse HEAD | tr -d '\r')"
  if [ "$head" != "$SHA" ]; then
    echo "HEAD is $head, not $SHA. Check out that commit before building its image." >&2
    exit 1
  fi
  dirty="$(git status --porcelain -- apps/api packages/types package.json package-lock.json \
    turbo.json tsconfig.json .dockerignore)"
  if [ -n "$dirty" ]; then
    echo "Uncommitted changes would go into the image tagged $SHA:" >&2
    printf '%s\n' "$dirty" >&2
    exit 1
  fi
fi

if [ "$push_needed" = "1" ]; then
  # amd64 because the instance is x86 (t3). The context is the monorepo root; .dockerignore keeps
  # node_modules and build output out of it.
  docker build --platform linux/amd64 --provenance=false -f apps/api/Dockerfile -t "$IMAGE" .
  if [ "$DRY_RUN" = "1" ]; then
    echo "DRY_RUN: built $IMAGE, not pushing"
  else
    docker push "$IMAGE"
  fi
fi

# EB reads Dockerrun.aws.json v1 for a single container. Update=true makes it pull on every deploy.
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
cat > "$STAGE/Dockerrun.aws.json" <<JSON
{
  "AWSEBDockerrunVersion": "1",
  "Image": {
    "Name": "$IMAGE",
    "Update": "true"
  },
  "Ports": [
    {
      "ContainerPort": "$PORT"
    }
  ]
}
JSON
cp -R apps/api/.ebextensions "$STAGE/.ebextensions"

case "$OUT" in
  /* | [A-Za-z]:*) OUT_ABS="$OUT" ;;
  *) OUT_ABS="$ROOT/$OUT" ;;
esac
# Zip from inside the stage with relative names, so a native Windows zip or python never sees a
# Git Bash /tmp or /c/ path. The result is moved into place afterwards.
if command -v zip > /dev/null 2>&1; then
  (cd "$STAGE" && zip -q -r bundle.zip Dockerrun.aws.json .ebextensions)
else
  (cd "$STAGE" && python -c 'import os,zipfile
z=zipfile.ZipFile("bundle.zip","w",zipfile.ZIP_DEFLATED)
z.write("Dockerrun.aws.json")
for d,_,fs in os.walk(".ebextensions"):
    for f in fs:
        z.write(os.path.join(d,f).replace(os.sep,"/"))
z.close()')
fi
rm -f "$OUT_ABS"
mv "$STAGE/bundle.zip" "$OUT_ABS"
echo "Wrote $OUT_ABS for $IMAGE"
