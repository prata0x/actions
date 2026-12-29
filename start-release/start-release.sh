#!/usr/bin/env bash
# release/<name> の release.yml を起動し、その実行の結果で終わる。使うのは bash、curl、jq だけ。
set +x
set -euo pipefail

fail() {
  echo "::error::$*"
  exit 1
}

# export を外し、子プロセスの環境にトークンを残さない。
token="${RELEASE_TOKEN:-}"
unset RELEASE_TOKEN
token="${token//[$' \t\r\n']/}"
[ -n "$token" ] || fail "token が空です。このリポジトリの秘密 RELEASE_START_TOKEN を設定してください。"

case "${RELEASE_REF:-}" in
  refs/tags/?*) tag="${RELEASE_REF#refs/tags/}" ;;
  *) fail "タグの push から呼んでください (ref: ${RELEASE_REF:-なし})。" ;;
esac
name="${RELEASE_NAME:-${GITHUB_REPOSITORY##*/}}"
[[ "$name" =~ ^[A-Za-z0-9._-]+$ ]] || fail "name が不正です: $name"
[[ "$DEADLINE_SECONDS" =~ ^[1-9][0-9]*$ ]] || fail "deadline-seconds は秒の整数にしてください。"
[[ "$POLL_SECONDS" =~ ^(0|[1-9][0-9]*)$ ]] || fail "poll-seconds は秒の整数にしてください。"

server="${API_SERVER%/}"
repo_api="$server/api/v1/repos/release/$name"

# HTTP のステータスを code に、本文を body に入れる。応答がなければ code は 000。
# トークンはコマンドラインに載せず標準入力で渡す。リダイレクトは追わない。
request() {
  local max_time="$1" out rc=0
  shift
  out="$(printf 'Authorization: token %s\n' "$token" |
    curl -q -sS --connect-timeout 10 --max-time "$max_time" -H @- -w '\n%{http_code}' "$@")" || rc=$?
  code="${out##*$'\n'}"
  body="${out%$'\n'*}"
  # 途中で切れた成功の応答は、応答がないのと同じに扱う。4xx と 5xx はステータスを残す。
  if [ "$rc" -ne 0 ] && [[ "$code" == 2?? ]]; then code=000; fi
}

# 起動は、届いたかどうか分からないときも繰り返さない。
rerun="このジョブを再実行してください (同じタグをもう一度起動しても、公開済みのイメージは作り直されません)。"
# 期限には起動にかかる時間も含める。
SECONDS=0
payload="$(jq -cn --arg tag "$tag" '{ref: "main", inputs: {tag: $tag}}')"
request "$((DEADLINE_SECONDS < 60 ? DEADLINE_SECONDS : 60))" -H 'Content-Type: application/json' --data "$payload" \
  "$repo_api/actions/workflows/release.yml/dispatches?return_run_details=true"
case "$code" in
  200) ;;
  4??) fail "release/$name の起動が HTTP $code で拒否されました。トークン (RELEASE_START_TOKEN) の権限、name、release.yml を確認してください。" ;;
  *) fail "release/$name の起動が届いたか分かりません (HTTP $code)。$rerun" ;;
esac
run_id="$(jq -r '.workflow_run_id | select(type == "number")' <<<"$body" 2>/dev/null)" || run_id=""
[[ "$run_id" =~ ^[1-9][0-9]*$ ]] || fail "起動の応答に実行の番号がありません。$rerun"
# 人が開くリンクは Gitea の公開 URL を使う。runner が接続する URL とは違うことがある。
link="$(jq -r '.html_url // empty' <<<"$body")"
link="${link:-$server/release/$name/actions/runs/$run_id}"
echo "$tag のリリースを起動しました: $link"

while true; do
  left=$((DEADLINE_SECONDS - SECONDS))
  if [ "$left" -le 0 ]; then
    fail "${DEADLINE_SECONDS} 秒待っても終わりません。リリースはまだ実行中かもしれません: $link"
  fi
  request "$((left < 30 ? left : 30))" "$repo_api/actions/runs/$run_id"
  case "$code" in
    200)
      state="$(jq -r '"\(.status) \(.conclusion // "")"' <<<"$body" 2>/dev/null)" || state=""
      case "$state" in
        "completed success")
          echo "リリースは成功しました: $link"
          exit 0
          ;;
        "completed "*) fail "リリースは成功しませんでした (${state#completed }): $link" ;;
        "") echo "実行の状態を読めません。もう一度読みます。" ;;
      esac
      ;;
    000 | 5??) echo "実行の状態を読めません (HTTP $code)。もう一度読みます。" ;;
    *) fail "実行の状態の読み取りが HTTP $code で失敗しました。リリースはまだ実行中かもしれません: $link" ;;
  esac
  left=$((DEADLINE_SECONDS - SECONDS))
  if [ "$left" -gt 0 ]; then
    sleep "$((left < POLL_SECONDS ? left : POLL_SECONDS))"
  fi
done
