#!/usr/bin/env bash
# Runs the API and storage tests against a throwaway MinIO container.
# Uses `docker` (Podman's docker alias works too). Port defaults to 9100.
set -euo pipefail
PORT="${KIWI_MINIO_PORT:-9100}"
NAME="kiwi-minio-test-$$"
BUCKET="kiwi-test"

docker run -d --rm --name "$NAME" -p "127.0.0.1:${PORT}:9000" \
  -e MINIO_ROOT_USER=minioadmin -e MINIO_ROOT_PASSWORD=minioadmin \
  docker.io/minio/minio:latest server /data >/dev/null
trap 'docker stop "$NAME" >/dev/null 2>&1 || true' EXIT

for _ in $(seq 1 50); do
  curl -fs "http://127.0.0.1:${PORT}/minio/health/ready" >/dev/null && break
  sleep 0.2
done
curl -fs --aws-sigv4 "aws:amz:us-east-1:s3" --user minioadmin:minioadmin \
  -X PUT "http://127.0.0.1:${PORT}/${BUCKET}" >/dev/null

KIWI_S3_ENDPOINT="http://127.0.0.1:${PORT}" KIWI_S3_BUCKET="$BUCKET" \
  npx vitest run --project s3 --project s3-regions "$@"
