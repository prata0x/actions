// start-release が使う2つのエンドポイントだけを持つ、テスト用の偽の Gitea。
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

// dispatch と runs は [ステータス, 本文] の列。runs は順に返し、最後の1つは繰り返す。
export async function fakeGitea({ dispatch, runs = [] }) {
  const requests = [];
  let read = 0;
  const server = createServer((req, res) => {
    let data = "";
    req.on("data", (chunk) => (data += chunk));
    req.on("end", () => {
      requests.push({ method: req.method, url: req.url, auth: req.headers.authorization, data });
      let answer = [404, {}];
      const base = "/api/v1/repos/release/";
      if (req.method === "POST" && req.url.startsWith(base)) {
        answer = dispatch;
      } else if (req.method === "GET" && req.url.startsWith(base)) {
        answer = runs[Math.min(read++, runs.length - 1)];
      }
      res.writeHead(answer[0], { "Content-Type": "application/json" });
      res.end(JSON.stringify(answer[1]));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

// 直接実行すると、成功する実行を返すサーバーを立てて URL を出す (CI が action 本体を通す)。
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const fake = await fakeGitea({
    dispatch: [200, { workflow_run_id: 7 }],
    runs: [[200, { status: "completed", conclusion: "success" }]],
  });
  console.log(fake.url);
}
