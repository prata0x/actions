# actions

個人プロジェクト群で使い回す、再利用可能な composite action 集。

## セットアップ

```bash
git clone https://git.fn0.net/discord-bots/actions.git
cd actions
pnpm install
```

## Actions

### setup-mise

[jdx/mise-action](https://github.com/jdx/mise-action) を薄くラップし、mise 本体の
バージョンをこの action 側で固定する。

mise を使うプロジェクトごとに `version:` 固定を個別管理すると、Sigstore 証明書
ローテーションのような upstream 側の破壊的変更へ追従漏れが起きやすい。この
action に固定バージョンを1箇所だけ持ち、利用側は `uses:` の参照を更新するだけで
追従できるようにする。

```yaml
- uses: https://git.fn0.net/discord-bots/actions/setup-mise@<commit-sha> # v1.0.0
  with:
    cache: "true"
```

GitHub の控えからは `prata0x/actions/setup-mise@<commit-sha>` で取る。

`github_token` は mise が GitHub の公開物を取得するときに api.github.com へ送る
トークンで、既定は空。空なら、github.com で動くときは `github.token` を送り、
Gitea など github.com 以外で動くときは何も送らず認証なしで取得する(そこの自動
トークンは api.github.com では通らないため)。回数制限を避けたいときは、
github.com の公開物だけを読めるトークンを渡す。

mise のデータディレクトリは `$HOME/.local/share/mise/by-version/<mise のバージョン>`
で、`MISE_DATA_DIR` として後の step にも渡る。ジョブをまたいで残る runner で、別の版の
mise が入れたツールを読まないようにするため。前の版のディレクトリは自動では消えない。

`MISE_NODE_MIRROR_URL` がある runner では、同じ取得元を `MISE_URL_REPLACEMENTS` で
渡し直す。前者のままだと、mise は `mise.lock` の node を使わない。

mise のバージョンを上げる時は `setup-mise/action.yml` の `version:` を書き換えて
タグを打つだけでよい。利用側リポジトリは Renovate が
`uses:` の SHA 更新 PR を自動で出す。

### start-release

push されたタグのリリースを、Gitea の `release/<name>` の `release.yml`(ref は `main`、
入力 `tag` はタグの名前)で起動し、その実行が終わるまで待って結果を引き継ぐ。実行が成功
すれば成功、それ以外は失敗する。実行へのリンクは、起動したときと失敗したときに出す。
bash、curl、jq だけを使い、checkout は要らない。

次のワークフローを、そのまま呼び出し側のリポジトリに置く。

```yaml
name: Release

on:
  push:
    # gateway と db-pool は "v*" だけにする。
    tags: ["v*", "prod/v*"]

permissions:
  contents: read

jobs:
  start-release:
    name: Start release
    runs-on: [self-hosted, linux, x64]
    timeout-minutes: 60
    steps:
      - name: Start the release and wait for it
        uses: https://git.fn0.net/discord-bots/actions/start-release@3f901533677237be0e3ba400b7ee75e0cddbb895 # v1.2.0
        with:
          token: ${{ secrets.RELEASE_START_TOKEN }}
```

- `concurrency` は付けない。タグの実行を取り消したり、飛ばしたりしないため。
- `token` には、リポジトリの秘密 `RELEASE_START_TOKEN` を渡す。空ならすぐに失敗する。
- `name` の既定は、呼び出し側のリポジトリ名(gateway は `gateway`、db-pool は `db-pool`)。
  `release/` 側の名前が違う場合だけ指定する。
- 待つ上限は `deadline-seconds`(既定 3000 秒)。超えると、リリースがまだ実行中かも
  しれないことをリンクと一緒に出して失敗する。起動した実行は取り消さない。
- 状態の読み取りがネットワークエラーや 5xx で失敗したら、上限まで読み直す。起動は
  繰り返さない。届いたか分からないときは失敗するので、ジョブを再実行する(公開済みの
  イメージは作り直されない)。4xx はすぐに失敗する。
- 待っている間、ジョブは runner を1つ使い続ける。

### check-release

PR のチェックアウトで、Gitea の `release/<name>` の `main` から `release.json` と、
ランディングがある場合は両環境の `wrangler.*.json` を読む。Compose に記載された自分の
イメージと発行対象が一致することを確かめる。既定では全 PR で `inputs` から content タグを
再計算するため、そのファイルを変更する PR では Compose のタグも更新する。
`release-v*` ブランチでは、その他のイメージの v タグをブランチ名のタグと照合する。

`actions/checkout` と従来の差分判定ステップ (`id: changes`、出力 `build` と
`landing`) のあとに次を追加する。初回は `v1.3.0` のコミット SHA に置き換える。

```yaml
- name: Check and build the release
  id: release
  uses: https://git.fn0.net/discord-bots/actions/check-release@<commit-sha> # v1.3.0
  with:
    token: >-
      ${{ (github.event_name != 'pull_request' ||
           (github.event.pull_request.user.login != 'renovate' &&
            github.event.pull_request.head.repo.full_name == github.repository)) &&
          secrets.RELEASE_START_TOKEN || '' }}
    kit-token: ${{ github.token }}
    build-images: ${{ steps.changes.outputs.build }}
    build-landing: ${{ steps.changes.outputs.landing }}
```

- 同じリポジトリの信頼できる PR と手動実行に、homelab が用意する
  `RELEASE_START_TOKEN` を渡す。例では Renovate とフォークの PR に渡さない。
  トークンが空の実行では、通知を出して検証とビルドをスキップし、必須チェックは成功する。
  この設定では Renovate の自動マージ前にビルドと content タグを確認できない。
  Renovate が `inputs` を変更すると、次にトークンを渡す PR はピンを更新するまで失敗する。
  更新をリリース PR にまとめる場合は `content-tag-check: release` を設定する。
  Renovate の PR 自体を検証する場合はその PR 用に発行定義の読み取り専用トークンを
  用意し、検証が必要な PR にトークンを渡せない場合は自動マージから外す。
  トークンを渡して取得が拒否された場合や、未知の設定項目がある場合は失敗する。
- イメージは linux/amd64 でビルドし、`git.fn0.net/<image>:pull-request-check` にロードする。
  後続の import チェックなどは、`steps.release.outputs.checked == 'true'` と従来の
  `steps.changes.outputs.build == 'true'` を条件にする。kit が必要なビルドには
  `kit-token` を BuildKit secret の `kit_token` として渡す。
- ランディングの後続チェックは、同じ `checked` と `steps.changes.outputs.landing == 'true'`
  を条件にして、`steps.release.outputs.landing-directory` の `production/` と
  `staging/` を読む。各ディレクトリには発行用の `wrangler.jsonc` と、通常ファイルと
  ディレクトリだけの `pages/` が入る。通常の PR では、発行定義が値を指定していなければ
  `RELEASE_CHECKS=0` を渡す。Dockerfile が `ARG LEGAL_DATES_REQUIRED` を使う Bot は
  `landing-relax-arg: LEGAL_DATES_REQUIRED` を指定する。リリース PR では発行定義の引数でビルドする。
- runner には bash、curl、jq、Git、Compose のピン検証には
  `config --no-env-resolution` を使える Docker Compose、
  ビルドには Docker Buildx が必要。`apps/landing/wrangler.jsonc` を残す場合は Node.js も用意する。

#### 呼び出し側の移行

- `docker-bake.hcl`、`scripts/check-release-images.mjs` とその専用テストを削除し、
  ワークフローでの旧チェッカーと bake の呼び出しを置き換える。既存の差分判定から
  削除したファイルを外し、リリース PR でのランディングビルド条件を引き継ぐ。
  `apps/landing/__tests__/staging.test.ts` などで bake を読むテストも発行定義を使う形に直す。
  タグ更新に使う `scripts/content-tag.sh` は残せる。計算方法は Git のインデックスに対する
  `git ls-files -s` と SHA-256 の先頭 16 桁で、対象パスは `release.json` の `inputs` から取る。
  移行時に古いピンを更新する。更新を従来どおりリリース PR でまとめる Bot は
  `content-tag-check: release` を指定できる。通常の PR ではピンの形式と整合性を確認し、
  `release-v*` で必ず再計算値と照合する。
- ランディング Dockerfile の `wrangler.jsonc` の置換・検証・出力を外せば、Bot 側の
  `apps/landing/wrangler.jsonc` は削除できる。ほかにローカルで読む処理があれば先に置き換える。
  残す場合はコメント、末尾カンマ、キーの順序を除き、発行用の本番設定と一致させる。
  `check-landing-site.ts` は発行用の設定を受け入れるよう更新する。Whelk では
  `observability` が本番とステージングで異なる。
- Voicepipe は `compose-files` に `compose.prod.yml`、`deploy/agent/voicevox/compose.yml`、
  `deploy/agent/kokoro/compose.yml` を改行区切りで渡し、`rolling-image` に
  `discord-bots/voicepipe-voice-worker` を指定する。現行 content タグと、最大 1 個の旧タグを許す。
  `content-tag-check: release` を使う場合は、次のステップでリリース PR の最新世代の
  スロットに現行タグがあることを確認する。通常の PR でも content タグを照合する場合は、
  このステップのブランチ条件を外す。音声ワーカーのビルド後のチェックはロード済みタグを使う。
  本アクションは Kokoro も含めて全イメージをビルドする。独立した Kokoro smoke test で
  単体のイメージが必要なら
  `docker buildx build --platform linux/amd64 --load -t voicepipe-kokoro:smoke apps/kokoro` を使う。

  ```yaml
  - name: Check voice worker slots
    if: steps.release.outputs.checked == 'true' && startsWith(github.head_ref || github.ref_name, 'release-v')
    shell: bash
    run: |
      tag=$(scripts/content-tag.sh voice-worker)
      scripts/check-worker-slots.sh compose.prod.yml "git.fn0.net/discord-bots/voicepipe-voice-worker:$tag"
  ```

- Gateway、db-pool、image-service は `compose-files: ""` を指定して
  `build-landing` を省く。Gateway と db-pool には本番 Compose がなく、image-service の
  Compose はデプロイ側からイメージを受け取る。image-service は `scripts/dev/instance.sh` の
  bake の呼び出しも切り替える。db-pool のタグ用ワークフローの
  bake も `start-release` への切り替えが済んでから削除する。

## Renovate の共通設定

全 Bot リポジトリが読む Renovate の設定は、このリポジトリの `default.json` に1つだけある。
各リポジトリの `renovate.json` は次のように読み込み、そのリポジトリだけの規則を足す。

```json
{
  "$schema": "https://docs.renovatebot.com/renovate-schema.json",
  "extends": ["local>discord-bots/actions"]
}
```

- 小さな更新(minor、patch、digest、pin)は、月曜(JST)に週1本のPRにまとまり、CIに通ると
  Renovate が自動でマージする。main に入っても、デプロイはされない。リリースは
  ステージングと pair-check を通る。
- 週1本のPRに入らず、自動でもマージしないもの：メジャー更新、Postgres のドライバー、
  `discord.js`、`discord-api-types`、`@discordjs/*`(音声を含む)、`prism-media`、
  `@snazzah/davey`、`opusscript`、sodium 系、PGlite の socket。これらの更新は、その
  パッケージだけのPRになり、手でマージする。kit は git の依存で、Renovate は読まないので、
  タグを手で上げる。
- Postgres のイメージのメジャー更新と、PGlite 0.6 以降(本番の Postgres は 18、0.6 は 19)は、
  PR を出さない。
- Postgres のイメージは、Alpine の版まで書いたタグ(`18.7-alpine3.24@sha256:…`)で固定する。別の
  Alpine の musl では、テキストの索引の順序が警告なしに変わりうる。Renovate は同じ Alpine の
  digest と Postgres の minor だけを出し、Alpine の版は上げない。版のないタグ(`18.7-alpine`)には、
  タグを書き換えるまで何も出さない。
- 公式イメージが固定中の Alpine 向けのビルドをやめると、新しい minor も digest も出なくなる。
  その時だけ、`postgres alpine` の PR が出る(手でマージする)。この PR はタグの Alpine の版だけを
  書き換えるので、digest は手で直し(その minor のタグがなければ minor も上げる)、テキストの索引の作り直しを計画する。
- `renovate.json` に足す規則は、そのリポジトリだけのものにする。自動マージから外したい
  パッケージは、`groupName` を別の名前にして、`automerge` を `false` にする。同じ
  グループに自動マージしないものが1つ混じると、週1本のPR全体が自動マージされなくなる。
- 設定を変えると全リポジトリに及ぶ。Renovate の token はこのリポジトリを読める必要がある。
- このリポジトリの `renovate.json` も同じ設定を読む。`setup-mise/action.yml` の `jdx/mise-action` と、その `version:` で固定する mise 本体(Renovate は `jdx/mise` として読む)の更新は、あわせて見直すため、自動マージから外して1本のPRにしている。

## バージョニング

[セマンティックバージョニング](https://semver.org/lang/ja/) でタグを管理する。
利用側はフルバージョンタグのコミット SHA を pin する
(40 桁 commit SHA 固定 + 末尾コメントでタグ表記する運用方針に合わせる)。

## コミット規約

[Conventional Commits](https://www.conventionalcommits.org/ja/v1.0.0/) に従う。
commitlint + husky でコミット時に検証する。
