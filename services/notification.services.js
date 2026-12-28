const mongoose = require("mongoose");
const { Service } = require("../core");
const { Notification } = require("../models");

const MAX_LISTED = 30;

class NotificationService extends Service {
    async getByUser(userId) {
        return Notification.find({ user: userId, del_flag: { $ne: 1 } }).sort({ createdAt: -1 }).limit(MAX_LISTED);
    }

    async countUnseen(userId) {
        return Notification.countDocuments({ user: userId, seen: false, del_flag: { $ne: 1 } });
    }

    /** Marks one notification as seen, or all of them without an id. Only the user's own. */
    async markSeen(userId, id) {
        await Notification.updateMany({ user: userId, seen: false, ...(id && { _id: id }) }, { $set: { seen: true } });
    }

    /** An author finished an article: tells every admin. */
    async notifySubmitted(adminIds, details) {
        if (adminIds.length === 0) return;
        await Notification.insertMany(
            adminIds.map((user) => ({ ...details, _id: new mongoose.Types.ObjectId(), user, type: "post_submitted" }))
        );
    }

    /** The article no longer waits, so admins need not look at the request. */
    async closeSubmitted(post, locale) {
        await Notification.updateMany({ type: "post_submitted", post, locale, seen: false }, { $set: { seen: true } });
    }

    /** An admin decided: tells the author. */
    async notifyDecision(type, user, details) {
        await Notification.create({ ...details, _id: new mongoose.Types.ObjectId(), user, type });
        await this.closeSubmitted(details.post, details.locale);
    }
}

module.exports = new NotificationService();
