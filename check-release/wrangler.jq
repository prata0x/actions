def fields($where; $allowed):
  if type != "object" then error("\($where): expected an object")
  elif (keys - $allowed | length) != 0 then error("\($where): unknown fields \(keys - $allowed)")
  else . end;

fields("wrangler"; ["name", "main", "compatibility_date", "workers_dev", "preview_urls", "assets", "observability"]) |
.assets |= fields("wrangler.assets"; ["directory", "not_found_handling", "binding", "run_worker_first"]) |
if (.name | type != "string" or (test("\\A[a-z0-9-]+\\z") | not))
then error("wrangler.name: missing or invalid value")
else . end |
if has("observability") then
  .observability |= fields("wrangler.observability"; ["enabled", "redact_query_string"])
else . end |
if .workers_dev != false or .preview_urls != false or .assets.directory != "./pages" or
  (.compatibility_date | type != "string") or
  (has("main") and (.main | type != "string" or (test("\\A\\./pages/[A-Za-z0-9_.-]+\\z") | not)))
then error("wrangler: expected workers_dev: false, preview_urls: false, compatibility_date and ./pages assets")
else . end
