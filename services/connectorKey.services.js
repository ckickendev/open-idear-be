const crypto = require("crypto");
const { Service } = require("../core");
const { ConnectorKey, User } = require("../models");

const KEY_REGEX = /^oik_([0-9a-f]{24})_([A-Za-z0-9_-]{43})$/;
const LAST_USED_WRITE_INTERVAL_MS = 5 * 60 * 1000;

const hashKey = (key) => crypto.createHash("sha256").update(key).digest("hex");

const describe = (doc) => ({
  hint: doc.keyHint,
  createdAt: doc.createdAt,
  lastUsedAt: doc.lastUsedAt || null,
});

class ConnectorKeyService extends Service {
  /** Creates the user's key, replacing any earlier one. The plain key is returned only here. */
  async createKey(userId) {
    const key = `oik_${String(userId).toLowerCase()}_${crypto.randomBytes(32).toString("base64url")}`;
    const doc = await ConnectorKey.findOneAndUpdate(
      { _id: userId },
      {
        $set: {
          keyHash: hashKey(key),
          keyHint: key.slice(-4),
          createdAt: new Date(),
          lastUsedAt: null,
        },
      },
      { upsert: true, returnDocument: "after" }
    ).lean();
    return { key, ...describe(doc) };
  }

  async getKeyInfo(userId) {
    const doc = await ConnectorKey.findById(userId).lean();
    return doc ? describe(doc) : null;
  }

  async revokeKey(userId) {
    await ConnectorKey.deleteOne({ _id: userId });
  }

  /** Returns the key's owner, or null when the key or the account is not usable. */
  async authenticate(rawKey) {
    const match = typeof rawKey === "string" ? rawKey.match(KEY_REGEX) : null;
    if (!match) return null;

    const doc = await ConnectorKey.findById(match[1]).lean();
    if (!doc) return null;
    const expected = Buffer.from(doc.keyHash, "hex");
    const actual = Buffer.from(hashKey(rawKey), "hex");
    if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) return null;

    const user = await User.findById(match[1]).select("_id role activate del_flag").lean();
    if (!user || user.activate === false || user.del_flag) return null;

    if (!doc.lastUsedAt || Date.now() - new Date(doc.lastUsedAt).getTime() > LAST_USED_WRITE_INTERVAL_MS) {
      // Informational only: a failed write must not block the request
      ConnectorKey.updateOne({ _id: doc._id }, { $set: { lastUsedAt: new Date() } }).catch(() => {});
    }
    return { _id: user._id, role: user.role };
  }
}

module.exports = new ConnectorKeyService();
