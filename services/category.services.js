const { default: mongoose } = require("mongoose");
const { Service } = require("../core");
const { Category, Post, PostTranslation } = require("../models");
const { default: slugify } = require("slugify");
const { NotFoundException } = require("../exceptions");
const {
    PUBLIC_AUTHOR_SELECT,
    serializePublicPostList,
} = require("../utils/articleContract");

class CategoryService extends Service {
    async getAll(status) {
        const query = status === 'trash' ? { del_flag: 1 } : { del_flag: { $ne: 1 } };
        const categories = await Category.find(query).sort({ createdAt: -1 });

        const postMatch =
            status === 'trash'
                ? { del_flag: 1 }
                : { published: true, del_flag: 0 };
        const postCounts = await Post.aggregate([
            { $match: postMatch },
            { $group: { _id: "$category", count: { $sum: 1 } } }
        ]);

        const countMap = {};
        postCounts.forEach(item => {
            if (item._id) {
                countMap[item._id.toString()] = item.count;
            }
        });

        return categories.map(cat => ({
            ...cat._doc,
            postCount: countMap[cat._id.toString()] || 0
        }));
    }

    async getRecentlyFeatures() {
        const categories = await Category.find({ del_flag: 0 }).sort({ createdAt: -1 }).limit(10);
        return categories;
    }

    async getCategoryBySlug(slug) {
        const category = await Category.findOne({ slug, del_flag: 0 });
        if (!category) {
            throw new NotFoundException("Category not found");
        }
        const countData = await Post.countDocuments({
            category: category._id,
            published: true,
            del_flag: 0,
        });
        return { ...category._doc, countData };
    }

    async getPostsByCategorySlug(slug, page, locale = "en") {
        const validLocale = ["en", "vi"].includes(locale) ? locale : "en";
        const category = await Category.findOne({ slug, del_flag: 0 });
        if (!category) {
            return null;
        }

        const allowedPostIds = await PostTranslation.find({
            locale: validLocale,
            published: true,
        }).distinct("postId");

        const posts = await Post.find({
            category: category._id,
            _id: { $in: allowedPostIds },
            del_flag: 0,
            published: true,
        })
            .skip((page - 1) * 6)
            .limit(6)
            .sort({ publishedAt: -1, createdAt: -1 })
            .populate('category', "name")
            .populate('author', PUBLIC_AUTHOR_SELECT)
            .populate('image', 'url description');

        const postService = require("./post.services");
        const localized = await postService.overlayTranslations(posts, validLocale);
        return serializePublicPostList(localized);
    }

    async getPostsInAnotherCategorySlug(slug, number, locale = "en") {
        const validLocale = ["en", "vi"].includes(locale) ? locale : "en";
        const category = await Category.findOne({ slug, del_flag: 0 });
        if (!category) {
            return null;
        }

        const allowedPostIds = await PostTranslation.find({
            locale: validLocale,
            published: true,
        }).distinct("postId");

        const posts = await Post.find({
            category: { $ne: category._id },
            _id: { $in: allowedPostIds },
            del_flag: 0,
            published: true,
        })
            .limit(number)
            .sort({ publishedAt: -1, createdAt: -1 })
            .populate('category', "name")
            .populate('author', PUBLIC_AUTHOR_SELECT)
            .populate('image', 'url description');

        const postService = require("./post.services");
        const localized = await postService.overlayTranslations(posts, validLocale);
        return serializePublicPostList(localized);
    }

    async createCategory({ name, description, background_image }) {
        const category = new Category({
            _id: new mongoose.Types.ObjectId(),
            name, description,
            slug: slugify(name, {
                lower: true,
                strict: true,
            }),
            background_image: background_image,
        });
        await category.save();
        return category;
    }

    async updateCategory(id, { name, description, background_image }) {
        const category = await Category.findByIdAndUpdate(id, {
            name, description,
            slug: slugify(name, {
                lower: true,
                strict: true,
            }),
            background_image: background_image,
        }, { returnDocument: "after" });
        if (!category) {
            throw new NotFoundException("Category not found");
        }
        return category;
    }

    async deleteCategory(id) {
        const category = await Category.findByIdAndUpdate(id, { del_flag: 1 }, { returnDocument: "after" });
        if (!category) {
            throw new NotFoundException("Category not found");
        }
        return category;
    }

    async restoreCategory(id) {
        const category = await Category.findByIdAndUpdate(id, { del_flag: 0 }, { returnDocument: "after" });
        if (!category) {
            throw new NotFoundException("Category not found");
        }
        return category;
    }

    async getRandomTopics(limit = 10, page = 1) {
        const skip = (page - 1) * limit;
        const categories = await Category.find({ del_flag: 0 })
            .skip(skip)
            .limit(limit)
            .sort({ createdAt: -1 });

        return categories;
    }
}

module.exports = new CategoryService();
