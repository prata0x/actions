import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const action = fileURLToPath(new URL(".", import.meta.url));
const token = "private-fixture-token";
const source = "discord-bots/example";
const baseConfig = {
  source,
  start: "release-start-bots",
  kit: true,
  images: [
    { name: source, context: "." },
    {
      name: source + "-backup",
      context: "backup",
      file: "Containerfile",
      inputs: ["backup"],
    },
  ],
  landing: {
    file: "landing.Dockerfile",
    production: {
      args: {
        WORKER_NAME: "example",
        LABEL: "name with spaces\nand a second line",
      },
    },
    staging: { args: { WORKER_NAME: "example-staging" } },
  },
};
const wrangler = (name) => ({
  name,
  compatibility_date: "2026-11-01",
  workers_dev: false,
  preview_urls: false,
  assets: { directory: "./pages" },
});

async function fixture(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), "check-release-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const work = join(root, "checkout");
  const bin = join(root, "bin");
  mkdirSync(work);
  mkdirSync(bin);
  const write = (path, text) => writeFileSync(join(work, path), text);
  mkdirSync(join(work, "backup"));
  mkdirSync(join(work, "apps/landing"), { recursive: true });
  write("backup/Containerfile", "FROM scratch\n");
  write("Dockerfile", "FROM scratch\n");
  write("landing.Dockerfile", "FROM scratch\n");
  const git = (...args) =>
    execFileSync("git", args, { cwd: work, encoding: "utf8" });
  git("init", "-q");
  git("add", ".");
  const tag = execFileSync(
    "bash",
    ["-c", "git ls-files -s -- backup | sha256sum | cut -c1-16"],
    {
      cwd: work,
      encoding: "utf8",
    },
  ).trim();
  const prefix = "git.fn0.net/";
  const bot = prefix + source;
  const backup = bot + "-backup";
  const compose = (extra = {}) =>
    JSON.stringify({
      services: Object.fromEntries(
        Object.entries({
          bot: bot + ":v1.2.3",
          backup: backup + ":content-" + tag,
          gateway: prefix + "discord-bots/gateway:v1.0.0",
          ...extra,
        }).map(([key, image]) => [key, { image }]),
      ),
    });
  write("compose.prod.yml", compose(options.references));

  // Fake Docker accepts Compose JSON (a subset of YAML) and records the build argv.
  const docker = join(bin, "docker");
  writeFileSync(
    docker,
    `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (process.env.RELEASE_TOKEN) throw new Error("release token was inherited");
if (args[0] === "compose") {
  process.stdout.write(fs.readFileSync(args[args.indexOf("-f") + 1]));
} else {
  fs.appendFileSync(process.env.BUILD_LOG, JSON.stringify({ args, kit: process.env.KIT_TOKEN }) + "\\n");
  const index = args.indexOf("--output");
  if (index !== -1) {
    const output = args[index + 1].split("dest=")[1];
    fs.mkdirSync(path.join(output, "pages"), { recursive: true });
    fs.writeFileSync(path.join(output, "pages", "index.html"), "rendered");
    fs.writeFileSync(path.join(output, "wrangler.jsonc"), "unused source config");
    if (process.env.BAD_PAGES) fs.symlinkSync("index.html", path.join(output, "pages", "redirect"));
  }
}
`,
  );
  chmodSync(docker, 0o755);
  const config = structuredClone(baseConfig);
  options.change?.(config);
  const files = {
    "release.json": JSON.stringify(config),
    "wrangler.production.json": JSON.stringify(wrangler("example")),
    "wrangler.staging.json": JSON.stringify(wrangler("example-staging")),
    ...options.files,
  };
  const requests = [];
  const server = createServer((request, response) => {
    requests.push(request.url);
    const match =
      /^\/api\/v1\/repos\/release\/example\/raw\/([\w.]+)\?ref=main$/.exec(
        request.url,
      );
    if (
      request.method !== "GET" ||
      request.headers.authorization !== "token " + token ||
      !match
    ) {
      response.writeHead(403).end();
    } else if (!Object.hasOwn(files, match[1])) {
      response.writeHead(404).end();
    } else {
      response.end(files[match[1]]);
    }
  });
  server.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const output = join(root, "output");
  const buildLog = join(root, "builds");
  const env = {
    ...process.env,
    PATH: bin + ":" + process.env.PATH,
    RUNNER_TEMP: root,
    RELEASE_ACTION_PATH: action,
    RELEASE_NAME: "",
    RELEASE_SERVER: "http://127.0.0.1:" + server.address().port,
    RELEASE_BUILD_IMAGES: "false",
    RELEASE_BUILD_LANDING: "false",
    RELEASE_COMPOSE_FILES: "compose.prod.yml",
    RELEASE_ROLLING_IMAGE: "",
    RELEASE_BRANCH: "",
    GITHUB_REPOSITORY: source,
    KIT_TOKEN: "kit-fixture-token",
    GITHUB_OUTPUT: output,
    BUILD_LOG: buildLog,
    ...options.env,
  };
  writeFileSync(output, "");
  writeFileSync(buildLog, "");
  const run = async (script, overrides) => {
    const child = spawn("bash", [join(action, script)], {
      cwd: work,
      env: { ...env, ...overrides },
    });
    let log = "";
    child.stdout.on("data", (data) => (log += data));
    child.stderr.on("data", (data) => (log += data));
    const [code] = await once(child, "close");
    assert.ok(!log.includes(token), log);
    return { code, log };
  };
  const fetch = () =>
    run("fetch.sh", { RELEASE_TOKEN: token, ...options.fetchEnv });
  const outputs = () =>
    Object.fromEntries(
      readFileSync(output, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => line.split("=")),
    );
  const check = () =>
    run("check.sh", {
      RELEASE_DIRECTORY: outputs().directory,
      RELEASE_TOKEN: "",
    });
  const verify = async () => {
    const fetched = await fetch();
    assert.equal(fetched.code, 0, fetched.log);
    return check();
  };
  const builds = () =>
    readFileSync(buildLog, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map(JSON.parse);
  return {
    fetch,
    verify,
    outputs,
    requests,
    builds,
    write,
    tag,
    compose,
    bot,
    backup,
    git,
  };
}

test("validates all three files, compares JSONC and builds only when asked", async (t) => {
  const f = await fixture(t);
  const config = JSON.stringify(wrangler("example"), null, 2);
  f.write(
    "apps/landing/wrangler.jsonc",
    "// local config\n" + config.replace(/\n}$/, ", /* trailing comma */\n}"),
  );
  const result = await f.verify();
  assert.equal(result.code, 0, result.log);
  assert.equal(f.requests.length, 3);
  assert.equal(f.outputs().checked, "true");
  assert.deepEqual(f.builds(), []);
});

test("loads images and exports only the release pages and fetched Wrangler config", async (t) => {
  const f = await fixture(t, {
    env: { RELEASE_BUILD_IMAGES: "true", RELEASE_BUILD_LANDING: "true" },
  });
  const result = await f.verify();
  assert.equal(result.code, 0, result.log);
  const builds = f.builds();
  assert.equal(builds.length, 4);
  for (const { args, kit } of builds) {
    assert.ok(args.includes("linux/amd64"));
    assert.ok(args.includes("id=kit_token,env=KIT_TOKEN"));
    assert.equal(kit, "kit-fixture-token");
    assert.ok(!args.includes("--push"));
  }
  assert.ok(builds[0].args.includes(f.bot + ":pull-request-check"));
  assert.ok(builds[1].args.includes("--load"));
  assert.match(
    builds[1].args[builds[1].args.indexOf("--file") + 1],
    /\/backup\/Containerfile$/,
  );
  assert.ok(
    builds[2].args.includes("LABEL=name with spaces\nand a second line"),
  );
  assert.ok(builds[2].args.includes("RELEASE_CHECKS=0"));
  for (const [environment, name] of [
    ["production", "example"],
    ["staging", "example-staging"],
  ]) {
    const output = join(f.outputs()["landing-directory"], environment);
    assert.equal(
      readFileSync(join(output, "pages/index.html"), "utf8"),
      "rendered",
    );
    assert.deepEqual(
      JSON.parse(readFileSync(join(output, "wrangler.jsonc"), "utf8")),
      wrangler(name),
    );
  }
});

test("allows a deferred content tag on a normal PR but rejects it on the release PR", async (t) => {
  for (const branch of ["feature", "release-v1.2.3"]) {
    const f = await fixture(t, {
      env: { RELEASE_CONTENT_TAG_CHECK: "release", RELEASE_BRANCH: branch },
      references: {
        backup: "git.fn0.net/" + source + "-backup:content-0000000000000000",
      },
    });
    const result = await f.verify();
    if (branch === "feature") {
      assert.equal(result.code, 0, result.log);
      assert.match(result.log, /::notice::.*再計算値/);
    } else {
      assert.equal(result.code, 1, result.log);
      assert.match(result.log, new RegExp("content-" + f.tag + " が必要"));
    }
  }
});

test("uses the caller's landing relaxation argument if the release does not set it", async (t) => {
  const f = await fixture(t, {
    env: {
      RELEASE_BUILD_LANDING: "true",
      RELEASE_LANDING_RELAX_ARG: "LEGAL_DATES_REQUIRED",
    },
    change: (config) => {
      config.landing.production.args.LEGAL_DATES_REQUIRED = "1";
    },
  });
  const result = await f.verify();
  assert.equal(result.code, 0, result.log);
  const [production, staging] = f.builds();
  assert.ok(production.args.includes("LEGAL_DATES_REQUIRED=1"));
  assert.ok(!production.args.includes("LEGAL_DATES_REQUIRED=0"));
  assert.ok(staging.args.includes("LEGAL_DATES_REQUIRED=0"));
  assert.ok(!staging.args.includes("RELEASE_CHECKS=0"));
});

test("matches the current tag across multiple Compose files with one old slot on release branches", async (t) => {
  const f = await fixture(t, {
    env: {
      RELEASE_BRANCH: "release-v1.2.3",
      RELEASE_COMPOSE_FILES: "compose.prod.yml\nvoice.yml",
      RELEASE_ROLLING_IMAGE: source + "-backup",
      RELEASE_BUILD_LANDING: "true",
    },
  });
  f.write(
    "voice.yml",
    f.compose({ backup: f.backup + ":content-0000000000000000" }),
  );
  const result = await f.verify();
  assert.equal(result.code, 0, result.log);
  assert.ok(f.builds().every(({ args }) => !args.includes("RELEASE_CHECKS=0")));
});

for (const [scenario, options, prepare, message] of [
  [
    "stale content",
    {},
    (f) => {
      f.write("backup/Containerfile", "FROM scratch\n# changed\n");
      f.git("add", ".");
    },
    /content-/,
  ],
  [
    "a missing image",
    { references: { backup: "alpine:3" } },
    null,
    /Compose にありません/,
  ],
  [
    "an undeclared image",
    { references: { extra: "git.fn0.net/" + source + "-other:v1.2.3" } },
    null,
    /images にありません/,
  ],
  [
    "a release tag mismatch",
    { env: { RELEASE_BRANCH: "release-v2.0.0" } },
    null,
    /v2\.0\.0 が必要/,
  ],
  [
    "a second tag outside a rolling slot",
    {},
    (f) =>
      f.write(
        "compose.prod.yml",
        f.compose({ extra: f.backup + ":content-0000000000000000" }),
      ),
    /Compose タグ/,
  ],
  [
    "a symlink inside pages",
    { env: { RELEASE_BUILD_LANDING: "true", BAD_PAGES: "1" } },
    null,
    /pages\/ に通常ファイル/,
  ],
  [
    "drift in the checkout's Wrangler config",
    {},
    (f) => f.write("apps/landing/wrangler.jsonc", '{"name":"old"}'),
    /設定が一致しません/,
  ],
]) {
  test("rejects " + scenario, async (t) => {
    const f = await fixture(t, options);
    prepare?.(f);
    const result = await f.verify();
    assert.equal(result.code, 1, result.log);
    assert.match(result.log, message);
  });
}

for (const [shape, change] of [
  [
    "args without WORKER_NAME",
    (environment) => {
      delete environment.args.WORKER_NAME;
    },
  ],
  [
    "no args",
    (environment) => {
      delete environment.args;
    },
  ],
]) {
  test("accepts a landing definition with " + shape, async (t) => {
    const f = await fixture(t, {
      env: { RELEASE_BUILD_LANDING: "true" },
      change: ({ landing }) => {
        change(landing.production);
        change(landing.staging);
      },
    });
    const result = await f.verify();
    assert.equal(result.code, 0, result.log);
    const builds = f.builds();
    assert.equal(builds.length, 2);
    for (const { args } of builds) {
      assert.ok(args.includes("RELEASE_CHECKS=0"));
      assert.ok(!args.some((arg) => arg.startsWith("WORKER_NAME=")));
    }
  });
}

for (const environment of ["production", "staging"]) {
  test("rejects a wrong WORKER_NAME in " + environment, async (t) => {
    const f = await fixture(t, {
      change: ({ landing }) => {
        landing[environment].args.WORKER_NAME = "other";
      },
    });
    const result = await f.fetch();
    assert.equal(result.code, 1, result.log);
    assert.match(result.log, /WORKER_NAME が一致しません/);
  });
}

for (const value of ["", "Example", "example\n", 1, null]) {
  test("rejects WORKER_NAME " + JSON.stringify(value), async (t) => {
    const f = await fixture(t, {
      change: ({ landing }) => {
        landing.staging.args.WORKER_NAME = value;
      },
    });
    const result = await f.fetch();
    assert.notEqual(result.code, 0, result.log);
    assert.match(result.log, /landing\.staging\.args(\.WORKER_NAME)?: missing/);
  });
}

for (const value of [null, [], "text"]) {
  test("rejects landing args " + JSON.stringify(value), async (t) => {
    const f = await fixture(t, {
      change: ({ landing }) => {
        landing.staging.args = value;
      },
    });
    const result = await f.fetch();
    assert.notEqual(result.code, 0, result.log);
    assert.match(result.log, /landing\.staging\.args: missing or invalid/);
  });
}

for (const name of [undefined, "", "Example", "example\n", 1]) {
  test(
    "rejects a Wrangler name " + JSON.stringify(name) + " without WORKER_NAME",
    async (t) => {
      const f = await fixture(t, {
        change: ({ landing }) => {
          delete landing.staging.args;
        },
        files: { "wrangler.staging.json": JSON.stringify(wrangler(name)) },
      });
      const result = await f.fetch();
      assert.notEqual(result.code, 0, result.log);
      assert.match(result.log, /wrangler\.name: missing or invalid/);
    },
  );
}

test("allows dependency repositories to explicitly omit Compose and landing", async (t) => {
  const f = await fixture(t, {
    env: { RELEASE_COMPOSE_FILES: "" },
    change: (config) => {
      delete config.landing;
      config.images.pop();
    },
  });
  const result = await f.verify();
  assert.equal(result.code, 0, result.log);
  assert.match(result.log, /::notice::.*Compose/);
  assert.equal(f.requests.length, 1);
});

test("a missing token produces a notice and no requests", async (t) => {
  const f = await fixture(t, { fetchEnv: { RELEASE_TOKEN: "" } });
  const result = await f.fetch();
  assert.equal(result.code, 0, result.log);
  assert.match(result.log, /::notice::.*スキップ/);
  assert.deepEqual(f.requests, []);
  assert.deepEqual(f.outputs(), {});
});

for (const [options, message] of [
  [
    {
      change: (config) => {
        config.images[1].dockerfile = "Containerfile";
      },
    },
    /unknown fields.*dockerfile/,
  ],
  [
    {
      change: (config) => {
        config.images[0].platform = "linux/arm64";
      },
    },
    /unknown fields.*platform/,
  ],
  [
    {
      change: (config) => {
        config.landing.staging.something = true;
      },
    },
    /unknown fields.*something/,
  ],
  [
    { files: { "wrangler.staging.json": '{"unknown":true}' } },
    /unknown fields.*unknown/,
  ],
  [{ fetchEnv: { RELEASE_NAME: "missing" } }, /HTTP 403/],
]) {
  test("fails before running Docker: " + message.source, async (t) => {
    const f = await fixture(t, options);
    const result = await f.fetch();
    assert.notEqual(result.code, 0, result.log);
    assert.match(result.log, message);
    assert.deepEqual(f.builds(), []);
  });
}
