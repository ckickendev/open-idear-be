const express = require("express");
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
        const notifications = await notificationService.getByUser(req.userInfo._id);
        res.status(200).json({
            status: "success",
            data: notifications,
        });
    });

    initController = () => {
        this._router.get(`${this._rootPath}`, AuthMiddleware, this.getMine);
    };
}

module.exports = NotificationController;