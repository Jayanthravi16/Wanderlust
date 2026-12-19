/**
 * Determine whether the incoming request expects a JSON response rather than HTML.
 */
function wantsJsonResponse(req) {
  if (req.originalUrl && req.originalUrl.startsWith("/webhooks/")) {
    return true;
  }
  const acceptHeader = req.get("accept") || "";
  return Boolean(req.is("application/json")) || acceptHeader.includes("application/json");
}

module.exports = { wantsJsonResponse };
