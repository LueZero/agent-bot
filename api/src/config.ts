export const config = {
  port: parseInt(process.env.API_PORT || "8000", 10),
  host: process.env.API_HOST || "0.0.0.0",

  pg: {
    host: process.env.DB_HOST || "192.168.8.199",
    port: parseInt(process.env.DB_PORT || "5432", 10),
    user: process.env.DB_USER || "postgres",
    password: process.env.DB_PASSWORD || "postgres",
    database: process.env.DB_NAME || "xxx",
  },

  members: {
    authMode: (process.env.MEMBER_AUTH_MODE || "manual") as "manual" | "ad",
    adSsoUrl: process.env.MEMBER_AD_SSO_URL || "",
    adAddressBookUrl: process.env.MEMBER_AD_ADDRESS_BOOK_URL || "",
    jwtSecret: process.env.MEMBER_JWT_SECRET || "dev-secret-change-me",
    jwtExpiresIn: process.env.MEMBER_JWT_EXPIRES_IN || "8h",
  },

  corsOrigins: (process.env.CORS_ORIGINS || "http://localhost:5174,http://localhost:5174").split(",").map(s => s.trim()),
};
