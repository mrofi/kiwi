#!/usr/bin/env bash
# Runs the API and storage tests against a throwaway S3-compatible server.
# Uses `docker` (Podman's docker alias works too). Port defaults to 9100.
#
# The server is Versity Gateway (Apache-2.0, actively maintained); MinIO no
# longer publishes container images.
set -euo pipefail
PORT="${KIWI_S3_TEST_PORT:-9100}"
IMAGE="${KIWI_S3_TEST_IMAGE:-docker.io/versity/versitygw:v1.12.0}"
NAME="kiwi-s3-test-$$"
BUCKET="kiwi-test"
KEY_ID="kiwitest"
SECRET="kiwitestsecret"

docker run -d --rm --name "$NAME" -p "127.0.0.1:${PORT}:7070" \
  --tmpfs /data --entrypoint sh "$IMAGE" \
  -c "mkdir -p /data/$BUCKET && exec versitygw --access $KEY_ID --secret $SECRET --port :7070 posix /data" >/dev/null
trap 'docker stop "$NAME" >/dev/null 2>&1 || true' EXIT

# Ready once the bucket answers a signed HEAD.
for i in $(seq 1 50); do
  curl -fs -o /dev/null -I --aws-sigv4 "aws:amz:us-east-1:s3" --user "$KEY_ID:$SECRET" \
    "http://127.0.0.1:${PORT}/${BUCKET}" && break
  [ "$i" = 50 ] && { echo "S3 test server did not become ready" >&2; docker logs "$NAME" >&2; exit 1; }
  sleep 0.2
done

KIWI_S3_ENDPOINT="http://127.0.0.1:${PORT}" KIWI_S3_BUCKET="$BUCKET" \
KIWI_S3_ACCESS_KEY_ID="$KEY_ID" KIWI_S3_SECRET_ACCESS_KEY="$SECRET" \
  npx vitest run --project s3 --project s3-regions --project s3-secure "$@"
