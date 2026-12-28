const express = require("express");
const mongoose = require("mongoose");
const { Controller } = require("../core");
const { notificationService } = require("../services");
const asyncHandler = require("../utils/asyncHandler");
const { AuthMiddleware } = require("../middlewares/auth.middleware");

class NotificationController extends Controller {
    _rootPath = "/notification";
    _router = express.Router();

    constructor() {
        super();
        this.initController();
    }

    getMine = asyncHandler(async (req, res) => {
        const [notifications, unseen] = await Promise.all([
            notificationService.getByUser(req.userInfo._id),
            notificationService.countUnseen(req.userInfo._id),
        ]);
        res.status(200).json({
            status: "success",
            data: notifications,
            unseen,
        });
    });

    markSeen = asyncHandler(async (req, res) => {
        const { id } = req.body || {};
        if (id !== undefined && !mongoose.isObjectIdOrHexString(id)) {
            return res.status(400).json({ message: "Invalid notification id" });
        }
        await notificationService.markSeen(req.userInfo._id, id);
        res.status(200).json({ status: "success" });
    });

    initController = () => {
        this._router.get(`${this._rootPath}`, AuthMiddleware, this.getMine);
        this._router.patch(`${this._rootPath}/seen`, AuthMiddleware, this.markSeen);
    };
}

module.exports = NotificationController;
