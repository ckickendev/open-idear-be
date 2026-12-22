const express = require("express");
const rateLimit = require("express-rate-limit");
const { Controller } = require("../core");
const { userService } = require("../services");
const { mediaService } = require("../services");
const { AdminMiddleware, AuthMiddleware } = require("../middlewares/auth.middleware");
const { ServerException } = require("../exceptions");
const asyncHandler = require("../utils/asyncHandler");

// Limits guessing of the current password: 10 failed attempts per 15 minutes per user
const changePasswordLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  keyGenerator: (req) => String(req.userInfo._id),
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many attempts. Please try again in 15 minutes." },
});

class UserController extends Controller {
  _rootPath = "/user";
  _router = express.Router();
  constructor() {
    super();
    this.initController();
  }

  getAll = asyncHandler(async (req, res) => {
    const { status } = req.query;
    const users = await userService.getAllUser(status);
    res.json({ users });
  });

  updateImage = asyncHandler(async (req, res) => {
    const { _id } = req.userInfo;
    if (!_id) {
      throw new ServerException("User ID not found in token");
    }
    const { avatar, background } = req.body;

    if (avatar) {
      await userService.updateUser(_id, { avatar });
      await mediaService.addMedia(_id, avatar, "image");
    } else if (background) {
      await userService.updateUser(_id, { background });
      await mediaService.addMedia(_id, background, "image");
    } else {
      return res.status(400).json({ error: "No image data provided" });
    }

    return res.status(200).json({
      message: "Image updated successfully",
    });
  });

  updateProfile = asyncHandler(async (req, res) => {
    const { _id } = req.userInfo;
    if (!_id) {
      throw new ServerException("User ID not found in token");
    }

    const updateData = req.body.data || req.body;
    const { name, bio } = updateData;

    if (!name && !bio) {
      return res.status(400).json({ error: "No profile data provided" });
    }

    await userService.updateUser(_id, { name, bio });

    return res.status(200).json({
      message: "Profile updated successfully",
    });
  });

  changePassword = asyncHandler(async (req, res) => {
    const { currentPassword, newPassword } = req.body || {};
    if (typeof currentPassword !== "string" || !currentPassword) {
      return res.status(400).json({ message: "Current password is required" });
    }
    if (typeof newPassword !== "string" || newPassword.length < 6) {
      return res.status(400).json({ message: "New password must be at least 6 characters" });
    }
    // bcrypt ignores everything after 72 bytes
    if (Buffer.byteLength(newPassword) > 72) {
      return res.status(400).json({ message: "New password is too long" });
    }

    const changed = await userService.changePassword(req.userInfo._id, currentPassword, newPassword);
    if (!changed) {
      return res.status(400).json({ message: "Current password is incorrect" });
    }
    return res.status(200).json({ message: "Password updated successfully" });
  });

  lockUser = asyncHandler(async (req, res) => {
    const { userId } = req.query;
    const user = await userService.updateUser(userId, { activate: false });
    return res.status(200).json({ message: "User locked successfully", user });
  });

  updateRole = asyncHandler(async (req, res) => {
    const { userId, roleNum } = req.query;
    const user = await userService.updateUser(userId, { role: Number(roleNum) });
    return res.status(200).json({ message: "Role updated successfully", user });
  });

  createUser = asyncHandler(async (req, res) => {
    const user = await userService.createUser(req.body);
    return res.status(201).json({ message: "User created successfully", user });
  });

  updateUser = asyncHandler(async (req, res) => {
    const { id } = req.params;
    const user = await userService.updateUser(id, req.body);
    return res.status(200).json({ message: "User updated successfully", user });
  });

  deleteUser = asyncHandler(async (req, res) => {
    const { id } = req.params;
    await userService.deleteUser(id);
    return res.status(200).json({ message: "User deleted successfully" });
  });

  restoreUser = asyncHandler(async (req, res) => {
    const { id } = req.params;
    await userService.restoreUser(id);
    return res.status(200).json({ message: "User restored successfully" });
  });

  toggleStatus = asyncHandler(async (req, res) => {
    const { id } = req.params;
    const user = await userService.toggleUserStatus(id);
    return res.status(200).json({ message: "Status toggled successfully", user });
  });

  initController = () => {
    this._router.get(`${this._rootPath}`, AdminMiddleware, this.getAll);
    this._router.patch(
      `${this._rootPath}/updateImage`, AuthMiddleware, this.updateImage
    );
    this._router.patch(
      `${this._rootPath}/updateProfile`, AuthMiddleware, this.updateProfile
    );
    this._router.patch(
      `${this._rootPath}/changePassword`, AuthMiddleware, changePasswordLimiter, this.changePassword
    );
    this._router.post(`${this._rootPath}/updateRole`, AdminMiddleware, this.updateRole);
    this._router.post(`${this._rootPath}/lockUser`, AdminMiddleware, this.lockUser);
    this._router.post(`${this._rootPath}/create`, AdminMiddleware, this.createUser);
    this._router.patch(`${this._rootPath}/update/:id`, AdminMiddleware, this.updateUser);
    this._router.delete(`${this._rootPath}/delete/:id`, AdminMiddleware, this.deleteUser);
    this._router.patch(`${this._rootPath}/restore/:id`, AdminMiddleware, this.restoreUser);
    this._router.patch(`${this._rootPath}/toggle-status/:id`, AdminMiddleware, this.toggleStatus);
  };

}

module.exports = UserController;

