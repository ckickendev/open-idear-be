const express = require("express");
const { Controller } = require("../core");
const { postReviewService } = require("../services");
const asyncHandler = require("../utils/asyncHandler");
const { revalidateOnSuccess } = require("../utils/revalidateFrontend");
const { AdminMiddleware } = require("../middlewares/auth.middleware");
const { BadRequestException } = require("../exceptions");

/** Each language version is reviewed on its own, so there is no default. */
const requireLocale = (value) => {
  if (!["en", "vi"].includes(value)) throw new BadRequestException("locale must be en or vi");
  return value;
};

/**
 * Admin review of finished articles. This is the only way an article becomes public.
 * Authors send and withdraw their articles in `post.controller.js`.
 */
class PostReviewController extends Controller {
  _rootPath = "/post/reviews";
  _router = express.Router();

  constructor() {
    super();
    this.initController();
  }

  list = asyncHandler(async (req, res) => {
    res.status(200).json({ reviews: await postReviewService.listPending() });
  });

  getOne = asyncHandler(async (req, res) => {
    const locale = requireLocale(req.query.locale);
    res.status(200).json(await postReviewService.getForReview(req.params.postId, locale));
  });

  approve = asyncHandler(async (req, res) => {
    const { locale, revision } = req.body || {};
    const { publicPath } = await postReviewService.approve(
      req.params.postId, requireLocale(locale), revision, req.userInfo._id
    );
    res.status(200).json({ message: "Article approved and published", publicPath });
  });

  reject = asyncHandler(async (req, res) => {
    const { locale, note } = req.body || {};
    await postReviewService.reject(req.params.postId, requireLocale(locale), note, req.userInfo._id);
    res.status(200).json({ message: "Article sent back to the author" });
  });

  initController = () => {
    this._router.get(`${this._rootPath}`, AdminMiddleware, this.list);
    this._router.get(`${this._rootPath}/:postId`, AdminMiddleware, this.getOne);
    this._router.post(`${this._rootPath}/:postId/approve`, AdminMiddleware, revalidateOnSuccess("post"), this.approve);
    this._router.post(`${this._rootPath}/:postId/reject`, AdminMiddleware, this.reject);
  };
}

module.exports = PostReviewController;
