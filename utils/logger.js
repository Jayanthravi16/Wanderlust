const crypto = require("crypto");
const pino = require("pino");
const pinoHttp = require("pino-http");

const isTestEnv = process.env.NODE_ENV === "test";

const logger = pino({
  level: process.env.LOG_LEVEL || (isTestEnv ? "silent" : "info"),
  base: { service: "wanderlust" },
  timestamp: pino.stdTimeFunctions.isoTime,
  redact: {
    paths: [
      "req.headers.cookie",
      "req.headers.authorization",
      "req.headers['x-razorpay-signature']",
      "res.headers['set-cookie']",
      "password",
      "keySecret",
    ],
    censor: "[REDACTED]",
  },
});

/**
 * Resolve or mint a correlation ID for each incoming HTTP request and echo it via X-Request-Id.
 */
function resolveRequestId(req, res) {
  const incoming = req.headers["x-request-id"];
  const requestId =
    typeof incoming === "string" && incoming.trim()
      ? incoming.trim().slice(0, 128)
      : crypto.randomUUID();
  res.setHeader("X-Request-Id", requestId);
  return requestId;
}

const httpLogger = pinoHttp({
  logger,
  genReqId: resolveRequestId,
  customLogLevel(req, res, err) {
    if (err || res.statusCode >= 500) {
      return "error";
    }
    if (res.statusCode >= 400) {
      return "warn";
    }
    return "info";
  },
  serializers: {
    req(req) {
      return {
        id: req.id,
        method: req.method,
        url: req.url,
        remoteAddress: req.ip || req.socket?.remoteAddress,
      };
    },
    res(res) {
      return {
        statusCode: res.statusCode,
      };
    },
  },
});

module.exports = logger;
module.exports.httpLogger = httpLogger;
module.exports.resolveRequestId = resolveRequestId;
