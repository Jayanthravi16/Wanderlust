process.env.NODE_ENV = "test";
process.env.SECRET = process.env.SECRET || "test-session-secret";
process.env.LOGIN_RATE_LIMIT_MAX = process.env.LOGIN_RATE_LIMIT_MAX || "20";
process.env.SIGNUP_RATE_LIMIT_MAX = process.env.SIGNUP_RATE_LIMIT_MAX || "20";
process.env.SEARCH_RATE_LIMIT_MAX = process.env.SEARCH_RATE_LIMIT_MAX || "10";
