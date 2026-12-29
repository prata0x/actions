#!/usr/bin/env bash
set +x
set -euo pipefail

fail() {
  echo "::error::$*" >&2
  exit 1
}

kit_token="${KIT_TOKEN:-}"
unset KIT_TOKEN
manifest="$RELEASE_DIRECTORY/release.json"
root=$(git rev-parse --show-toplevel)
cd "$root"
registry=git.fn0.net
source=$(jq -r .source "$manifest")
release_tag=
if [[ "${RELEASE_BRANCH:-}" == release-v* ]]; then
  release_tag="${RELEASE_BRANCH#release-}"
fi
content_check="${RELEASE_CONTENT_TAG_CHECK:-always}"
relax_arg="${RELEASE_LANDING_RELAX_ARG:-RELEASE_CHECKS}"
[[ "$content_check" == always || "$content_check" == release ]] ||
  fail "content-tag-check は always または release を指定してください。"
[[ "$relax_arg" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || fail "landing-relax-arg はビルド引数名を指定してください。"
if [[ "$content_check" == release && -z "$release_tag" ]]; then
  echo "::notice::content タグの再計算値との照合は release-v* ブランチで実施します。"
fi
for option in "$RELEASE_BUILD_IMAGES" "$RELEASE_BUILD_LANDING"; do
  [[ "$option" == true || "$option" == false ]] || fail "build-images と build-landing は true または false を指定してください。"
done

# Resolve paths before passing them to Docker or reading files from the checkout.
inside() {
  local absolute
  absolute=$(realpath -e -- "$1") || fail "$1 が見つかりません。"
  [[ "$absolute" == "$root" || "$absolute" == "$root/"* ]] || fail "$1 はチェックアウトの外を指しています。"
  printf '%s\n' "$absolute"
}

read_args() {
  local entry="$1" arg
  # NUL 区切りにして、ビルド引数の空白、引用符、改行をそのまま渡す。
  local encoded
  encoded=$(jq -c '.args // {}' <<<"$entry")
  build_args=()
  while IFS= read -r -d '' arg; do
    build_args+=(--build-arg "$arg")
  done < <(jq -j 'to_entries[] | "\(.key)=\(.value)\u0000"' <<<"$encoded")
}

declare -A expected=() refs=()
mapfile -t images < <(jq -c '.images[]' "$manifest")
for image in "${images[@]}"; do
  name=$(jq -r .name <<<"$image")
  context=$(jq -r .context <<<"$image")
  dockerfile=$(jq -r '.dockerfile // "Dockerfile"' <<<"$image")
  context_path=$(inside "$context")
  file_path=$(inside "$context/$dockerfile")
  [[ -d "$context_path" && -f "$file_path" ]] || fail "$name の context または dockerfile が不正です。"
  expected[$name]="$release_tag"
  if jq -e 'has("inputs")' <<<"$image" >/dev/null; then
    mapfile -t inputs < <(jq -r '.inputs[]' <<<"$image")
    for input in "${inputs[@]}"; do inside "$input" >/dev/null; done
    listing=$(git --literal-pathspecs ls-files -s -- "${inputs[@]}")
    [[ -n "$listing" ]] || fail "$name の inputs に追跡対象ファイルがありません。"
    expected[$name]=content
    if [[ "$content_check" == always || -n "$release_tag" ]]; then
      digest=$(printf '%s\n' "$listing" | sha256sum)
      expected[$name]="content-${digest:0:16}"
    fi
  fi
done

if [[ -z "$RELEASE_COMPOSE_FILES" ]]; then
  [[ -z "$RELEASE_ROLLING_IMAGE" ]] || fail "rolling-image には compose-files の指定が必要です。"
  echo "::notice::compose-files が空のため、Compose のピンを検証しません。"
else
  if [[ -n "$RELEASE_ROLLING_IMAGE" ]]; then
    [[ "${expected[$RELEASE_ROLLING_IMAGE]:-}" == content* ]] ||
      fail "rolling-image は inputs を持つイメージを指定してください。"
  fi
  # Compose handles quoting, YAML anchors, extends and disabled profiles.
  # Do not interpolate environment variables or resolve service env files.
  while IFS= read -r compose; do
    [[ -n "$compose" ]] || continue
    compose_path=$(inside "$compose")
    model=$(docker compose --env-file /dev/null --profile '*' -f "$compose_path" config \
      --no-interpolate --no-env-resolution --no-path-resolution --no-consistency --format json) ||
      fail "$compose を解析できません。"
    image_refs=$(jq -r '.services[].image // empty' <<<"$model")
    while IFS= read -r ref; do
      [[ -n "$ref" ]] || continue
      [[ "$ref" != *'$'* ]] || fail "$compose の image に変数があります。固定された参照が必要です。"
      name="${ref#"$registry/"}"
      name="${name%%[:@]*}"
      [[ "$ref" == "$registry/"* && ( "$name" == "$source" || "$name" == "$source-"* ) ]] || continue
      [[ -v 'expected[$name]' ]] || fail "$compose の $ref は release.json の images にありません。"
      pin="${ref#"$registry/$name"}"
      [[ "$pin" =~ ^:([a-zA-Z0-9_.-]+)(@sha256:[a-f0-9]{64})?$ ]] ||
        fail "$compose の $ref に有効なタグがありません。"
      tag="${BASH_REMATCH[1]}"
      if [[ "${expected[$name]}" == content* ]]; then
        [[ "$tag" =~ ^content-[a-f0-9]{16}$ ]] || fail "$compose の $ref に content タグが必要です。"
      else
        [[ "$tag" =~ ^v[0-9][a-zA-Z0-9_.-]{0,126}$ ]] || fail "$compose の $ref に v タグが必要です。"
      fi
      refs[$name]+="$tag"$'\n'
    done <<<"$image_refs"
  done <<<"$RELEASE_COMPOSE_FILES"

  for image in "${images[@]}"; do
    name=$(jq -r .name <<<"$image")
    [[ -v 'refs[$name]' ]] || fail "$name が Compose にありません。"
    mapfile -t tags < <(printf '%s' "${refs[$name]}" | LC_ALL=C sort -u)
    want="${expected[$name]}"
    if [[ -z "$want" || "$want" == content ]]; then want="${tags[0]}"; fi
    if [[ "$name" == "$RELEASE_ROLLING_IMAGE" && "${#tags[@]}" == 2 ]]; then
      [[ "${tags[0]}" == "$want" || "${tags[1]}" == "$want" ]] ||
        fail "$name の現在の content タグ ($want) が Compose にありません。"
    else
      [[ "${#tags[@]}" == 1 && "${tags[0]}" == "$want" ]] ||
        fail "$name の Compose タグは $want が必要です (現在: ${tags[*]})。"
    fi
  done
fi

landing=$(jq -c '.landing // empty' "$manifest")
local_wrangler=apps/landing/wrangler.jsonc
if [[ -n "$landing" ]]; then
  landing_file=$(jq -r .file <<<"$landing")
  landing_path=$(inside "$landing_file")
  [[ -f "$landing_path" ]] || fail "$landing_file はファイルではありません。"
  if [[ -e "$local_wrangler" || -L "$local_wrangler" ]]; then
    local_path=$(inside "$local_wrangler")
    node "$RELEASE_ACTION_PATH/compare-wrangler.mjs" "$local_path" "$RELEASE_DIRECTORY/wrangler.production.json"
  fi
elif [[ "$RELEASE_BUILD_LANDING" == true || -e "$local_wrangler" || -L "$local_wrangler" ]]; then
  fail "release.json に landing の定義がありません。"
fi

docker_options=(--platform linux/amd64)
if [[ "$(jq -r '.kit // false' "$manifest")" == true ]]; then
  if [[ "$RELEASE_BUILD_IMAGES" == true || "$RELEASE_BUILD_LANDING" == true ]]; then
    [[ -n "$kit_token" ]] || fail "ビルドに kit-token が必要です。"
  fi
  docker_options+=(--network host --allow network.host --secret "id=kit_token,env=KIT_TOKEN")
else
  kit_token=""
fi
if [[ "$RELEASE_BUILD_IMAGES" == true ]]; then
  for image in "${images[@]}"; do
    name=$(jq -r .name <<<"$image")
    context=$(jq -r .context <<<"$image")
    dockerfile=$(jq -r '.dockerfile // "Dockerfile"' <<<"$image")
    read_args "$image"
    KIT_TOKEN="$kit_token" docker buildx build "${docker_options[@]}" "${build_args[@]}" \
      --file "$root/$context/$dockerfile" --tag "$registry/$name:pull-request-check" --load "$root/$context"
  done
fi
if [[ "$RELEASE_BUILD_LANDING" == true ]]; then
  out=$(mktemp -d "${RUNNER_TEMP:-/tmp}/check-landing.XXXXXXXX")
  trap 'rm -rf -- "$out"' EXIT
  for environment in production staging; do
    entry=$(jq -c --arg environment "$environment" '.[$environment]' <<<"$landing")
    read_args "$entry"
    if [[ -z "$release_tag" ]] && jq -e --arg arg "$relax_arg" '.args | has($arg) | not' <<<"$entry" >/dev/null; then
      build_args+=(--build-arg "$relax_arg=0")
    fi
    raw="$out/$environment-raw"
    KIT_TOKEN="$kit_token" docker buildx build "${docker_options[@]}" "${build_args[@]}" \
      --file "$landing_path" --output "type=local,dest=$raw" "$root"
    pages="$raw/pages"
    [[ -d "$pages" && ! -L "$pages" ]] || fail "$environment の出力に pages/ がありません。"
    unexpected=$(find "$pages" ! -type f ! -type d -print -quit)
    [[ -z "$unexpected" ]] || fail "$environment の pages/ に通常ファイルとディレクトリ以外が含まれています。"
    mkdir "$out/$environment"
    mv -- "$pages" "$out/$environment/pages"
    cp -- "$RELEASE_DIRECTORY/wrangler.$environment.json" "$out/$environment/wrangler.jsonc"
    rm -rf -- "$raw"
  done
  echo "landing-directory=$out" >> "$GITHUB_OUTPUT"
  trap - EXIT
fi

echo "checked=true" >> "$GITHUB_OUTPUT"
echo "リリース定義を検証しました。"
