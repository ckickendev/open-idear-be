const express = require("express");
const { z } = require("zod");
const { Controller } = require("../core");
const { writingStyleService } = require("../services");
const { AuthMiddleware } = require("../middlewares/auth.middleware");
const { BadRequestException } = require("../exceptions");
const asyncHandler = require("../utils/asyncHandler");

const locale = z.enum(["en", "vi"]);
const objectId = z.string().regex(/^[0-9a-fA-F]{24}$/, "Invalid id");
const newExample = z
  .object({
    locale,
    postId: objectId.optional(),
    title: z.string().trim().max(200).optional(),
    text: z.string().max(100_000).optional(),
  })
  .refine((body) => Boolean(body.postId) !== Boolean(body.text?.trim()), "Send either postId or text");

const parse = (schema, value) => {
  const result = schema.safeParse(value);
  if (!result.success) throw new BadRequestException(result.error.issues[0].message);
  return result.data;
};

class WritingStyleController extends Controller {
  _rootPath = "/writing-style";
  _router = express.Router();

  constructor() {
    super();
    this.initController();
  }

  getStyle = asyncHandler(async (req, res) => {
    res.json(await writingStyleService.getStyle(req.userInfo._id));
  });

  listArticles = asyncHandler(async (req, res) => {
    const articles = await writingStyleService.listOwnArticles(req.userInfo._id, parse(locale, req.query.locale));
    res.json({ articles });
  });

  addExample = asyncHandler(async (req, res) => {
    res.status(201).json(await writingStyleService.addExample(req.userInfo._id, parse(newExample, req.body)));
  });

  removeExample = asyncHandler(async (req, res) => {
    res.json(await writingStyleService.removeExample(req.userInfo._id, parse(objectId, req.params.id)));
  });

  setEnabled = asyncHandler(async (req, res) => {
    const { enabled } = parse(z.object({ enabled: z.boolean() }), req.body);
    res.json(await writingStyleService.setEnabled(req.userInfo._id, enabled));
  });

  initController = () => {
    this._router.get(this._rootPath, AuthMiddleware, this.getStyle);
    this._router.patch(this._rootPath, AuthMiddleware, this.setEnabled);
    this._router.get(`${this._rootPath}/articles`, AuthMiddleware, this.listArticles);
    this._router.post(`${this._rootPath}/examples`, AuthMiddleware, this.addExample);
    this._router.delete(`${this._rootPath}/examples/:id`, AuthMiddleware, this.removeExample);
  };
}

module.exports = WritingStyleController;
