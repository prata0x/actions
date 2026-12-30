#!/usr/bin/env bash
set +x
set -euo pipefail

fail() {
  echo "::error::$*" >&2
  exit 1
}

token="${RELEASE_TOKEN:-}"
unset RELEASE_TOKEN
if [[ -z "$token" ]]; then
  echo "::notice::RELEASE_START_TOKEN が空のため、リリースの検証とビルドをスキップします。"
  exit 0
fi
[[ "$token" != *[$' \t\r\n']* ]] || fail "token に空白が含まれています。"
name="${RELEASE_NAME:-${GITHUB_REPOSITORY##*/}}"
[[ "$name" =~ ^[A-Za-z0-9_-]+$ ]] || fail "release の name が不正です。"
source="${GITHUB_REPOSITORY:?}"
directory=$(mktemp -d "${RUNNER_TEMP:-/tmp}/check-release.XXXXXXXX")
trap 'rm -rf -- "$directory"' EXIT

fetch() {
  local file="$1" code
  code="$(printf 'Authorization: token %s\n' "$token" |
    curl -q -sS --connect-timeout 10 --max-time 30 -H @- -o "$directory/$file" -w '%{http_code}' \
      "${RELEASE_SERVER%/}/api/v1/repos/release/$name/raw/$file?ref=main")" ||
    fail "release/$name/$file の取得に失敗しました。"
  [[ "$code" == 200 ]] || fail "release/$name/$file を取得できません (HTTP $code)。"
}

fetch release.json
# エラー応答や JSON の構文エラーでサーバーの本文をログに出さない。
jq -e -s 'length == 1 and (.[0] | type == "object")' "$directory/release.json" >/dev/null 2>&1 ||
  fail "release/$name/release.json に JSON オブジェクトが 1 個必要です。"
jq -e --arg source "$source" -f "$RELEASE_ACTION_PATH/release.jq" "$directory/release.json" >/dev/null
if jq -e 'has("landing")' "$directory/release.json" >/dev/null; then
  for environment in production staging; do
    file="wrangler.$environment.json"
    fetch "$file"
    jq -e -s 'length == 1 and (.[0] | type == "object")' "$directory/$file" >/dev/null 2>&1 ||
      fail "$file に JSON オブジェクトが 1 個必要です。"
    jq -e -f "$RELEASE_ACTION_PATH/wrangler.jq" "$directory/$file" >/dev/null
    jq -e --arg environment "$environment" --slurpfile wrangler "$directory/$file" '
      (.landing[$environment].args // {}) |
      (has("WORKER_NAME") | not) or .WORKER_NAME == $wrangler[0].name
    ' "$directory/release.json" >/dev/null || fail "$file の name と release.json の WORKER_NAME が一致しません。"
  done
fi

echo "directory=$directory" >> "$GITHUB_OUTPUT"
trap - EXIT
