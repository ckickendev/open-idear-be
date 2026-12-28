const mongoose = require("mongoose");

const { Schema } = mongoose;
const notificationSchema = new Schema(
    {
        _id: {
            type: mongoose.Schema.Types.ObjectId,
            required: true,
        },
        user: { type: mongoose.Schema.Types.ObjectId, ref: "user", required: true },
        type: { type: String, enum: ["like", "comment", "new_post", "post_submitted", "post_approved", "post_rejected"], required: true },
        post: { type: mongoose.Schema.Types.ObjectId, ref: "post" },
        fromUser: { type: mongoose.Schema.Types.ObjectId, ref: "user" }, // Who triggered the notification
        /** Review notifications: the language version, its title then, and where it can be read. */
        locale: { type: String, enum: ["en", "vi"] },
        title: { type: String },
        path: { type: String },
        /** What the author has to change, when an article is sent back. */
        note: { type: String },
        seen: { type: Boolean, default: false },
        del_flag: {
            type: Number,
            default: 0
        },
    },
    {
        timestamps: true,
    }
);

module.exports = mongoose.model("notification", notificationSchema);
