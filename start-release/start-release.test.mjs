import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { fakeGitea } from "./fake-gitea.mjs";

const script = fileURLToPath(new URL("./start-release.sh", import.meta.url));
const token = "s3cr3t-release-token";
const started = [200, { workflow_run_id: 42, html_url: "https://git.example/run/42" }];
const running = [200, { status: "in_progress" }];
const done = (conclusion) => [200, { status: "completed", conclusion }];

async function run(t, answers, env = {}) {
  const fake = await fakeGitea(answers);
  t.after(fake.close);
  const child = spawn("bash", [script], {
    env: {
      PATH: process.env.PATH,
      RELEASE_REF: "refs/tags/prod/v1.2.3",
      GITHUB_REPOSITORY: "discord-bots/whelk",
      RELEASE_TOKEN: token,
      RELEASE_NAME: "",
      DEADLINE_SECONDS: "20",
      POLL_SECONDS: "0",
      API_SERVER: fake.url,
      ...env,
    },
  });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  const code = await new Promise((resolve) => child.on("close", resolve));
  assert.ok(!output.includes(token), "token in the output");
  return { code, output, requests: fake.requests };
}

test("starts the tag, waits and passes", async (t) => {
  const r = await run(t, { dispatch: started, runs: [running, done("success")] });
  assert.equal(r.code, 0, r.output);
  assert.match(r.output, /https:\/\/git\.example\/run\/42/);
  const [post, ...gets] = r.requests;
  assert.equal(
    post.url,
    "/api/v1/repos/release/whelk/actions/workflows/release.yml/dispatches?return_run_details=true",
  );
  assert.equal(post.auth, `token ${token}`);
  assert.deepEqual(JSON.parse(post.data), { ref: "main", inputs: { tag: "prod/v1.2.3" } });
  assert.deepEqual(
    gets.map((g) => g.url),
    Array(2).fill("/api/v1/repos/release/whelk/actions/runs/42"),
  );
});

test("name overrides the repository name", async (t) => {
  const r = await run(t, { dispatch: started, runs: [done("success")] }, { RELEASE_NAME: "other" });
  assert.equal(r.code, 0, r.output);
  assert.match(r.requests[0].url, /\/release\/other\//);
});

for (const conclusion of ["failure", "cancelled", "skipped"]) {
  test(`fails on a ${conclusion} run and repeats the link`, async (t) => {
    const r = await run(t, { dispatch: started, runs: [done(conclusion)] });
    assert.equal(r.code, 1, r.output);
    assert.match(r.output, new RegExp(`\\(${conclusion}\\): https://git\\.example/run/42`));
  });
}

test("reads again after a failed read", async (t) => {
  const r = await run(t, { dispatch: started, runs: [[502, {}], done("success")] });
  assert.equal(r.code, 0, r.output);
  assert.equal(r.requests.length, 3);
});

test("does not trust a success that was cut off", async (t) => {
  const r = await run(t, { dispatch: started, runs: [[...done("success"), "cut"], done("failure")] });
  assert.equal(r.code, 1, r.output);
  assert.equal(r.requests.length, 3);
});

test("fails at once on a 4xx while waiting", async (t) => {
  const r = await run(t, { dispatch: started, runs: [[404, {}]] });
  assert.equal(r.code, 1, r.output);
  assert.match(r.output, /HTTP 404.*https:\/\/git\.example\/run\/42/);
  assert.equal(r.requests.length, 2);
});

for (const status of [403, 500]) {
  test(`does not repeat the start on ${status} and hides the response`, async (t) => {
    const r = await run(t, { dispatch: [status, { message: `bad token ${token}` }] });
    assert.equal(r.code, 1, r.output);
    assert.match(r.output, new RegExp(`HTTP ${status}`));
    assert.equal(r.requests.length, 1);
  });
}

test("an empty token fails before any request", async (t) => {
  const r = await run(t, { dispatch: started }, { RELEASE_TOKEN: "" });
  assert.equal(r.code, 1, r.output);
  assert.match(r.output, /RELEASE_START_TOKEN/);
  assert.equal(r.requests.length, 0);
});

test("rejects a number bash would read as octal, before starting", async (t) => {
  const r = await run(t, { dispatch: started }, { DEADLINE_SECONDS: "08" });
  assert.equal(r.code, 1, r.output);
  assert.equal(r.requests.length, 0);
});

test("says at the deadline that the release may still be running", async (t) => {
  const r = await run(
    t,
    { dispatch: started, runs: [running] },
    { DEADLINE_SECONDS: "2", POLL_SECONDS: "1" },
  );
  assert.equal(r.code, 1, r.output);
  assert.match(r.output, /まだ実行中かもしれません: https:\/\/git\.example\/run\/42/);
});
