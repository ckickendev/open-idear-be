const express = require("express");
const { Controller } = require("../core");
const { subService } = require("../services");
const asyncHandler = require("../utils/asyncHandler");
const { AuthMiddleware } = require("../middlewares/auth.middleware");

class SubController extends Controller {
    _rootPath = "/sub";
    _router = express.Router();

    constructor() {
        super();
        this.initController();
    }

    getMine = asyncHandler(async (req, res) => {
        const subs = await subService.getByUser(req.userInfo._id);
        res.status(200).json({
            status: "success",
            data: subs,
        });
    });

    initController = () => {
        this._router.get(`${this._rootPath}`, AuthMiddleware, this.getMine);
    };
}

module.exports = SubController;