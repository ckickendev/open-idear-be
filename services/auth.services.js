const path = require("path");
const { Service } = require("../core");
const jwt = require("jsonwebtoken");
require("dotenv").config({ path: path.resolve(__dirname, "../.env") });

function _requireSecret() {
  if (!process.env.SECRET_KEY || !String(process.env.SECRET_KEY).trim()) {
    throw new Error("JWT SECRET_KEY is not configured");
  }
  return process.env.SECRET_KEY;
}

class AuthService extends Service {
  generateToken(data) {
    return jwt.sign(data, _requireSecret(), {
      algorithm: "HS256",
      expiresIn: process.env.JWT_EXPIRED || "1d",
    });
  }

  generateRefreshToken(data) {
    return jwt.sign(data, _requireSecret(), {
      algorithm: "HS256",
      expiresIn: process.env.JWT_REFRESH_EXPIRED || "7d",
    });
  }
}

module.exports = new AuthService();
