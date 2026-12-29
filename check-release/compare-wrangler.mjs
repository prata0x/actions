// JSONC allows comments and trailing commas. Keep JSON strings intact in both passes.
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";

const [local, production] = process.argv.slice(2);
try {
  const text = readFileSync(local, "utf8")
    .replace(/"(?:\\[\s\S]|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, (part) =>
      part.startsWith('"') ? part : " ",
    )
    .replace(/"(?:\\[\s\S]|[^"\\])*"|,(?=\s*[}\]])/g, (part) =>
      part === "," ? "" : part,
    );
  const localConfig = JSON.parse(text);
  const productionConfig = JSON.parse(readFileSync(production, "utf8"));
  if (!isDeepStrictEqual(localConfig, productionConfig)) {
    throw new Error("wrangler.production.json と設定が一致しません。");
  }
} catch (error) {
  console.error(`::error::apps/landing/wrangler.jsonc: ${error.message}`);
  process.exitCode = 1;
}
