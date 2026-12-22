const { Service } = require("../core");
const { Sub } = require("../models");

class SubService extends Service {
    async getByUser(userId) {
        const subs = await Sub.find({ user: userId });
        return subs;
    }
}

module.exports = new SubService();
