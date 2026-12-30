def object($where; $allowed):
  if type != "object" then error("\($where): expected an object")
  elif (keys - $allowed | length) != 0 then error("\($where): unknown fields \(keys - $allowed)")
  else . end;

def require($where; condition):
  if condition then . else error("\($where): missing or invalid value") end;

def path:
  type == "string" and test("\\A[A-Za-z0-9._/-]+\\z") and
  (startswith("/") | not) and (split("/") | index("..") == null);

def args($where):
  require($where; type == "object" and all(to_entries[];
    (.key | test("\\A[A-Za-z_][A-Za-z0-9_]*\\z")) and
    (.value | type == "string" and (contains("\u0000") | not))));

def environment($where):
  object($where; ["args"]) |
  if has("args") then
    .args |= (args($where + ".args") | require($where + ".args.WORKER_NAME";
      (has("WORKER_NAME") | not) or (.WORKER_NAME | test("\\A[a-z0-9-]+\\z"))))
  else . end;

object("release.json"; ["source", "start", "kit", "images", "landing"]) |
require("source"; .source == $source) |
require("start"; (has("start") | not) or (.start | type == "string" and length > 0)) |
require("kit"; (has("kit") | not) or (.kit | type == "boolean")) |
require("images"; .images | type == "array" and length > 0) |
(.source) as $source |
.images |= map(
  object("images[]"; ["name", "context", "dockerfile", "args", "inputs"]) |
  require("images[].name"; .name | type == "string" and
    test("\\A[a-z0-9_-]+/[a-z0-9_-]+\\z") and (. == $source or startswith($source + "-"))) |
  .name as $name |
  require($name + ".context"; .context | path) |
  require($name + ".dockerfile"; (has("dockerfile") | not) or (.dockerfile | path)) |
  require($name + ".inputs"; (has("inputs") | not) or
    (.inputs | type == "array" and length > 0 and all(.[]; path))) |
  if has("args") then .args |= args($name + ".args") else . end
) |
require("images[].name (duplicate)"; [.images[].name] | length == (unique | length)) |
if has("landing") then
  .landing |= (
    object("landing"; ["file", "production", "staging"]) |
    require("landing.file"; .file | path) |
    .production |= environment("landing.production") |
    .staging |= environment("landing.staging")
  )
else . end
