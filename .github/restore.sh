#!/usr/bin/env bash
# Only mount fresh, disposable volumes. Never use a Compose project volume.
set -euo pipefail
image=${1:-failstage}
name=failstage-drill-$(openssl rand -hex 8)
token=$(openssl rand -hex 32)
source_volume=$(docker volume create "$name-source")
target_volume=$(docker volume create "$name-target")
cleanup() {
  docker rm -f "$name" >/dev/null 2>&1 || true
  docker volume rm "$source_volume" "$target_volume" >/dev/null
}
trap cleanup EXIT
start() {
  docker run --detach --name "$name" --env "ADMIN_TOKEN=$token" --publish 127.0.0.1::8787 --volume "$1:/data" "$image" >/dev/null
  url="http://$(docker port "$name" 8787/tcp | head -1)"
  curl -fs --retry 15 --retry-all-errors --retry-delay 1 "$url/api/config" >/dev/null
  cookie=$(curl -fsS -c - -o /dev/null -H "Origin: $url" --data "{\"token\":\"$token\"}" "$url/api/auth/admin" | awk '$6=="failstage"{print $6"="$7}')
  test -n "$cookie"
}
api() {
  curl -fsS -b "$cookie" -H "Origin: $url" "$url/api/$1" "${@:2}"
}
start "$source_volume"
project=$(api workspaces/main/projects --data '{"name":"Restore drill","origins":["https://staging.test"]}' | jq -er .id)
run=$(api "projects/$project/experiments" --data '{"name":"Restore","label":"drill","durationSec":5,"targets":[{"method":"GET","origin":"https://staging.test","path":"/cart"}]}' | jq -er .id)
docker stop -t 2 "$name" >/dev/null
docker rm "$name" >/dev/null
docker run --network none --rm -v "$source_volume:/data:ro" "$image" tar cz -C /data . |
  docker run --network none --rm -i -v "$target_volume:/data" "$image" tar xz -C /data
start "$target_volume"
path="projects/$project/experiments/$run"
test "$(curl -sS -o /dev/null -w '%{http_code}' "$url/api/$path")" = 401
for attempt in {1..30}; do
  if api "$path" | jq -e '.name=="Restore" and .status=="done"' >/dev/null; then
    date -u '+Restored project and verified outage expiry at %FT%TZ'
    exit 0
  fi
  sleep 1
done
exit 1
