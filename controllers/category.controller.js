const express = require("express");
const { Controller } = require("../core");
const { categorieService } = require("../services");
const { AdminMiddleware, OptionalAuthMiddleware, isAdminUser } = require("../middlewares/auth.middleware");
const asyncHandler = require("../utils/asyncHandler");
const { revalidateOnSuccess } = require("../utils/revalidateFrontend");

const extractLocale = (req) => {
    const raw = req?.query?.locale || req?.headers?.["x-locale"] || req?.cookies?.["NEXT_LOCALE"] || req?.body?.locale || (req?.headers?.["accept-language"]?.toLowerCase().startsWith("vi") ? "vi" : null);
    return ["en", "vi"].includes(raw) ? raw : "en";
};

class CategoryController extends Controller {
    _rootPath = "/category";
    _router = express.Router();

    constructor() {
        super();
        this.initController();
    }

    getAll = asyncHandler(async (req, res) => {
        const { status } = req.query;
        if (status === "trash") {
            if (!req.userInfo?._id) {
                return res.status(401).json({ message: "Unauthorized" });
            }
            if (!isAdminUser(req.userInfo)) {
                return res.status(403).json({ message: "Forbidden: Admin access required" });
            }
        }
        const categories = await categorieService.getAll(status);
        res.json({ categories });
    });

    getRandomTopic = asyncHandler(async (req, res) => {
        const { limit = 10, page = 1 } = req.query;
        const categories = await categorieService.getRandomTopics(limit, page);
        if (categories.length === 0) {
            return res.status(404).json({ message: "No categories found" });
        }
        res.json({
            success: true,
            topic: categories,
            pagination: {
                currentPage: parseInt(page),
                totalCategories: categories.length,
                totalPages: Math.ceil(categories.length / limit),
            },
        });
    });

    getCategoryBySlug = asyncHandler(async (req, res) => {
        const { slug } = req.params;
        if (!slug) {
            return res.status(400).json({ message: "Slug is required" });
        }

        const category = await categorieService.getCategoryBySlug(slug);
        console.log("getCategoryBySlug category:", category);

        if (!category) {
            return res.status(404).json({ message: "Category not found" });
        }

        res.json({ category });
    });

    getPostsByCategorySlug = asyncHandler(async (req, res) => {
        const { slug, page } = req.params;
        if (!slug) {
            return res.status(400).json({ message: "Slug is required" });
        }
        const locale = extractLocale(req);

        const posts = await categorieService.getPostsByCategorySlug(slug, page, locale);
        if (!posts) {
            return res.status(404).json({ message: "No posts found for this category" });
        }

        res.json({ posts });
    });

    getPostsInAnotherCategorySlug = asyncHandler(async (req, res) => {
        const { slug, number } = req.params;
        if (!slug) {
            return res.status(400).json({ message: "Slug is required" });
        }
        const locale = extractLocale(req);
        const posts = await categorieService.getPostsInAnotherCategorySlug(slug, number, locale);
        if (!posts) {
            return res.status(404).json({ message: "No posts found for this category" });
        }
        res.json({ posts });
    });

    createCategory = asyncHandler(async (req, res) => {
        const { name, description, background_image } = req.body;

        if (!name || !name.trim()) {
            return res.status(400).json({ message: "Name is required" });
        }

        const category = await categorieService.createCategory({
            name: name.trim(),
            description: description ? description.trim() : "",
            background_image,
        });
        res.status(201).json({
            message: "Category created successfully",
            category,
        });
    });

    updateCategory = asyncHandler(async (req, res) => {
        const { id } = req.params;
        const { name, description, background_image } = req.body;
        if (!name || !name.trim()) {
            return res.status(400).json({ message: "Name is required" });
        }

        const category = await categorieService.updateCategory(id, {
            name: name.trim(),
            description: description ? description.trim() : "",
            background_image,
        });
        if (!category) {
            return res.status(404).json({ message: "Category not found" });
        }

        res.json({
            message: "Category updated successfully",
            category,
        });
    });

    deleteCategory = asyncHandler(async (req, res) => {
        const { id } = req.params;
        const category = await categorieService.deleteCategory(id);

        if (!category) {
            return res.status(404).json({ message: "Category not found" });
        }

        res.json({
            message: "Category deleted successfully",
            category,
        });
    });

    restoreCategory = asyncHandler(async (req, res) => {
        const { id } = req.params;
        const category = await categorieService.restoreCategory(id);

        if (!category) {
            return res.status(404).json({ message: "Category not found" });
        }

        res.json({
            message: "Category restored successfully",
            category,
        });
    });

    initController = () => {
        this._router.get(`${this._rootPath}`, OptionalAuthMiddleware, this.getAll);
        this._router.get(`${this._rootPath}/getRandomTopic`, this.getRandomTopic);
        this._router.get(`${this._rootPath}/getCategoryBySlug/:slug`, this.getCategoryBySlug);
        this._router.get(`${this._rootPath}/getPostsByCategorySlug/:slug/:page`, this.getPostsByCategorySlug);
        this._router.get(`${this._rootPath}/getPostsInAnotherCategorySlug/:slug/:number`, this.getPostsInAnotherCategorySlug);
        this._router.post(`${this._rootPath}/create`, AdminMiddleware, revalidateOnSuccess("category"), this.createCategory);
        this._router.patch(`${this._rootPath}/update/:id`, AdminMiddleware, revalidateOnSuccess("category"), this.updateCategory);
        this._router.patch(`${this._rootPath}/restore/:id`, AdminMiddleware, revalidateOnSuccess("category"), this.restoreCategory);
        this._router.delete(`${this._rootPath}/delete/:id`, AdminMiddleware, revalidateOnSuccess("category"), this.deleteCategory);
    };
}

module.exports = CategoryController;