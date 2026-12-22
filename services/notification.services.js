const { Service } = require("../core");
const { Notification } = require("../models");

class NotificationService extends Service {
    async getByUser(userId) {
        const notis = await Notification.find({ user: userId, del_flag: { $ne: 1 } }).sort({ createdAt: -1 });
        return notis;
    }
}

module.exports = new NotificationService();
