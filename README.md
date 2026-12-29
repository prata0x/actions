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
