const express = require("express");
const { Controller } = require("../core");
const { postService, postReviewService, seriesService, userService } = require("../services");
const { AuthMiddleware, LoginMiddleware, AdminMiddleware, isAdminUser } = require("../middlewares/auth.middleware");

function hasPostOwnershipOrAdmin(post, userInfo) {
    const userId = userInfo?._id ? userInfo._id.toString() : "";
    if (!userId) return { authenticated: false, authorized: false };
    const authorId = post?.author?._id
        ? post.author._id.toString()
        : post?.author
            ? post.author.toString()
            : "";
    const isOwner = Boolean(authorId && authorId === userId);
    const isAdmin = isAdminUser(userInfo);
    return { authenticated: true, authorized: isOwner || isAdmin };
}
const asyncHandler = require("../utils/asyncHandler");
const { revalidateOnSuccess } = require("../utils/revalidateFrontend");
const { serializePublicPost } = require("../utils/articleContract");

// The language named in the request itself wins. The header and cookie only hold the interface language,
// which can differ from the language of the article that is being saved.
const extractLocale = (req) => {
    const raw = req?.query?.locale || req?.body?.publicInfo?.locale || req?.body?.locale || req?.headers?.["x-locale"] || req?.cookies?.["NEXT_LOCALE"] || (req?.headers?.["accept-language"]?.toLowerCase().startsWith("vi") ? "vi" : null);
    return ["en", "vi"].includes(raw) ? raw : null;
};

class PostController extends Controller {
    _rootPath = "/post";
    _router = express.Router();

    constructor() {
        super();
        this.initController();
    }

    getAll = asyncHandler(async (req, res) => {
        if (!isAdminUser(req.userInfo)) {
            return res.status(403).json({
                success: false,
                message: "Forbidden: Admin access required",
            });
        }
        const { status, page = 1, limit = 20 } = req.query;
        const posts = await postService.getAll(status, parseInt(page), parseInt(limit));
        const reviews = await postReviewService.getStates(posts.map((post) => post._id));
        res.status(200).json({ posts: posts.map((post) => ({ ...post, reviews: reviews.get(String(post._id)) || [] })) });
    });

    getPostToEdit = asyncHandler(async (req, res) => {
        const { postId, locale: queryLocale } = req.query;
        if (!req.userInfo?._id) {
            return res.status(401).json({ message: "Unauthorized" });
        }
        const locale = ["en", "vi"].includes(queryLocale) ? queryLocale : null;

        const post = await postService.getPostToEdit(postId, locale);

        if (!post) return res.status(404).json({ message: "Post not found" });

        const access = hasPostOwnershipOrAdmin(post, req.userInfo);
        if (!access.authorized) {
            return res.status(403).json({ message: "You are not the author of this post" });
        }

        const review = post.isNewTranslation ? null : await postReviewService.getState(postId, post.activeLocale);
        res.status(200).json({ post: { ...post, review } });
    });

    getPostByID = asyncHandler(async (req, res) => {
        const { id } = req.params;
        const locale = extractLocale(req);

        const post = await postService.getPublicPostById(id, locale);

        if (!post) return res.status(404).json({ message: "Post not found" });
        res.status(200).json({ post: serializePublicPost(post) });
    });

    getPostBySlug = asyncHandler(async (req, res) => {
        const { slug } = req.params;
        const locale = extractLocale(req);

        const post = await postService.getPostBySlug(slug, locale);

        if (!post) return res.status(404).json({ message: "Post not found" });
        res.status(200).json({ post: serializePublicPost(post) });
    });

    getHotTopics = asyncHandler(async (req, res) => {
        const { limit = 10, page = 1 } = req.query;
        const locale = extractLocale(req) || "en";
        const result = await postService.getHotPostsToday(limit, page, locale);
        if (!result.posts || result.posts.length === 0) return res.status(404).json({ message: "No hot topics found" });

        res.json({
            success: true,
            data: result.posts,
            pagination: {
                currentPage: result.currentPage,
                totalPosts: result.totalPosts,
                totalPages: result.totalPages,
                hasPrev: result.hasPrev,
                hasNext: result.hasNext
            }
        });
    });

    getTop10IdeasOfMonth = asyncHandler(async (req, res) => {
        const locale = extractLocale(req) || "en";
        const result = await postService.getTop10IdeasOfMonth(locale);
        res.json({
            success: true,
            posts: result.posts,
            period: result.period
        });
    });

    getHotPostsWeek = asyncHandler(async (req, res) => {
        const { limit = 10, page = 1 } = req.query;
        const locale = extractLocale(req) || "en";
        const result = await postService.getHotPostsThisWeek(limit, page, locale);

        res.json({
            success: true,
            posts: result.posts,
            pagination: {
                currentPage: result.currentPage,
                totalPosts: result.totalPosts,
                totalPages: result.totalPages,
                hasPrev: result.hasPrev,
                hasNext: result.hasNext
            }
        });
    });

    getPostByAuthor = asyncHandler(async (req, res) => {
        const authUserId = req.userInfo?._id ? req.userInfo._id.toString() : "";
        if (!authUserId) {
            return res.status(401).json({ message: "Unauthorized" });
        }
        const requestedProfileId = req.query?.profileId ? String(req.query.profileId).trim() : "";
        if (requestedProfileId && requestedProfileId !== authUserId && !isAdminUser(req.userInfo)) {
            return res.status(403).json({
                message: "Forbidden: You are not authorized to access another author's drafts",
            });
        }
        const targetUserId = requestedProfileId || authUserId;
        const locale = extractLocale(req) || "en";
        const posts = await postService.getPostByUser(targetUserId, locale);
        const reviews = await postReviewService.getStates(posts.map((post) => post._id));

        res.status(200).json({
            posts: posts.map((post) => {
                const states = reviews.get(String(post._id)) || [];
                // A post without this language shows the state of the one it has
                const state = states.find((item) => item.locale === locale) || (post.locale ? null : states[0]);
                return { ...post, reviewStatus: state?.status || null };
            }),
        });
    });

    getPostByAuthorId = asyncHandler(async (req, res) => {
        const profileId = req.query?.profileId ? String(req.query.profileId).trim() : "";
        if (!profileId) {
            return res.status(400).json({ message: "profileId is required" });
        }
        const locale = extractLocale(req) || "en";
        const posts = await postService.getPublicPostsByUser(profileId, locale);

        res.status(200).json({ posts });
    });

    getLastestPostByUser = asyncHandler(async (req, res) => {
        const authUserId = req.userInfo?._id ? req.userInfo._id.toString() : "";
        if (!authUserId) {
            return res.status(401).json({ message: "Unauthorized" });
        }
        const requestedUserId = req.body?.userId || req.query?.userId;
        const targetUserId =
            requestedUserId && isAdminUser(req.userInfo) ? requestedUserId : authUserId;
        const posts = await postService.getLastestPostByUser(targetUserId);
        res.status(200).json({ posts });
    });

    getSideInformation = asyncHandler(async (req, res) => {
        const { _id } = req.userInfo;
        const postId = req.query.postId;

        const post = await postService.getPostById(postId);
        if (
            !post ||
            (post.del_flag !== undefined && post.del_flag !== 0) ||
            (!post.published && !hasPostOwnershipOrAdmin(post, req.userInfo).authorized)
        ) {
            return res.status(404).json({ message: "Post not found" });
        }
        const isFollowed = await userService.isFollowed(_id, post.author._id);
        res.status(200).json({ isLiked: post.likes.includes(_id), isBookmarked: post.marked.includes(_id), isFollowed: isFollowed });
    });

    getDiscoverySidebar = asyncHandler(async (req, res) => {
        const locale = extractLocale(req) || "en";
        const data = await postService.getDiscoverySidebar(locale);
        res.status(200).json({ success: true, ...data });
    });

    getRecentlyData = asyncHandler(async (req, res) => {
        const locale = extractLocale(req) || "en";
        const recentlyData = await postService.getRecentlyData(locale);
        res.status(200).json({ recentlyData });
    });

    getRecentlyDataByFeatures = asyncHandler(async (req, res) => {
        const features = req.query.feature ? req.query.feature : null;
        const locale = extractLocale(req) || "en";
        const recentlyData = await postService.getRecentlyDataByFeatures(features, locale);
        res.status(200).json({ recentlyData });
    });

    getAllPosts = asyncHandler(async (req, res) => {
        const { limit, page } = req.query;
        const locale = extractLocale(req) || "en";
        const postData = await postService.getAllPosts(limit, page, locale);
        res.status(200).json({ posts: postData.posts, countData: postData.countData });
    });

    search = asyncHandler(async (req, res) => {
        const { q, limit = 10, page = 1 } = req.query;
        const locale = extractLocale(req) || "en";
        const result = await postService.searchPosts(q, locale, limit, page);
        res.status(200).json({ success: true, ...result });
    });

    getAllPostLikeByUser = asyncHandler(async (req, res) => {
        const { id } = req.params;
        const { page } = req.body;
        const postData = await postService.getAllPostLikeByUser(id, page);
        res.status(200).json({ posts: postData.posts });
    });

    create = asyncHandler(async (req, res) => {
        if (!req.userInfo?._id) {
            return res.status(401).json({ message: "Unauthorized" });
        }
        const { _id } = req.userInfo;
        const {
            title,
            content,
            text,
            markdown,
            contentVersion,
            blocks,
            hero,
            aiContext,
            seo,
            category,
            tags,
            description,
            image,
            background,
            isFreePreview,
            lessonType,
            mediaContent,
        } = req.body || {};
        const locale = extractLocale(req) || "en";

        const user = await userService.findUserById(_id);
        if (!user) return res.status(404).json({ message: "User not found" });

        // Author is always the authenticated user; draft always starts unpublished (published: false)
        const post = await postService.addPost({
            content,
            author: _id,
            title,
            text,
            markdown,
            contentVersion,
            blocks,
            hero,
            aiContext,
            seo,
            category,
            tags,
            description,
            image,
            background,
            isFreePreview,
            lessonType,
            mediaContent,
        }, locale);
        if (!post) return res.status(500).json({ message: "Error when creating post" });

        res.status(201).json({ message: "Post created successfully", post });
    });

    marked = asyncHandler(async (req, res) => {
        const { postId } = req.query;
        const { _id } = req.userInfo;
        const isMarked = await postService.markedPost(postId, _id);
        res.status(200).json({ message: "Post bookmark status updated successfully", isMarked });
    });

    deletePost = asyncHandler(async (req, res) => {
        const { postId } = req.body;
        const { _id, role } = req.userInfo;

        const post = await postService.getPostById(postId);
        if (!post) return res.status(404).json({ message: "Post not found" });

        const authorId = post.author?._id ? post.author._id.toString() : (post.author ? post.author.toString() : "");
        const userId = _id ? _id.toString() : "";

        if (authorId && userId && authorId !== userId && role !== 1)
            return res.status(403).json({ message: "You are not authorized to delete this post" });

        await postService.deletePost(postId);
        res.status(200).json({ message: "Post deleted successfully" });
    });

    restorePost = asyncHandler(async (req, res) => {
        const { postId } = req.body || {};
        if (!req.userInfo?._id) {
            return res.status(401).json({ message: "Unauthorized" });
        }
        if (!postId || !String(postId).trim()) {
            return res.status(400).json({ message: "postId is required" });
        }

        const post = await postService.getPostById(postId);
        if (!post) return res.status(404).json({ message: "Post not found" });

        const access = hasPostOwnershipOrAdmin(post, req.userInfo);
        if (!access.authorized) {
            return res.status(403).json({ message: "You are not authorized to restore this post" });
        }

        await postService.restorePost(postId);
        res.status(200).json({ message: "Post restored successfully" });
    });

    cleanTrash = asyncHandler(async (req, res) => {
        const result = await postService.cleanTrash();
        res.status(200).json({ message: `Trash cleaned successfully. ${result.deleted} post(s) permanently deleted.`, deleted: result.deleted });
    });

    deletePostForever = asyncHandler(async (req, res) => {
        const { postId } = req.body;
        const { _id, role } = req.userInfo;

        if (!postId) {
            return res.status(400).json({ message: "postId is required" });
        }

        const post = await postService.getPostById(postId);
        if (!post) return res.status(404).json({ message: "Post not found" });

        const authorId = post.author?._id ? post.author._id.toString() : (post.author ? post.author.toString() : "");
        const userId = _id ? _id.toString() : "";

        if (authorId && userId && authorId !== userId && role !== 1) {
            return res.status(403).json({ message: "You are not authorized to permanently delete this post" });
        }

        await postService.deletePostForever(postId);
        res.status(200).json({ message: "Post permanently deleted successfully" });
    });

    /** The author has finished. The article waits for an admin: see `postReview.controller.js`. */
    public = asyncHandler(async (req, res) => {
        if (!req.userInfo?._id) {
            return res.status(401).json({ message: "Unauthorized" });
        }
        const publicInfo = req.body?.publicInfo;
        if (!publicInfo?.postId) {
            return res.status(400).json({ message: "publicInfo.postId is required" });
        }
        const locale = extractLocale(req) || "en";
        const post = await postService.getPostById(publicInfo.postId, locale);
        if (!post) return res.status(404).json({ message: "Post not found" });

        const access = hasPostOwnershipOrAdmin(post, req.userInfo);
        if (!access.authorized) {
            return res.status(403).json({ message: "You are not the author of this post" });
        }

        if (publicInfo.series) {
            await seriesService.assertCanAddPost(publicInfo.series, publicInfo.postId, req.userInfo);
        }

        const review = await postReviewService.submit(publicInfo.postId, publicInfo, locale, req.userInfo._id);
        res.status(200).json({
            message: review ? "Article sent for review" : "The live article has no changes to review",
            review,
        });
    });

    withdrawReview = asyncHandler(async (req, res) => {
        const { postId } = req.body || {};
        if (!postId) {
            return res.status(400).json({ message: "postId is required" });
        }
        const locale = extractLocale(req) || "en";
        const post = await postService.getPostById(postId, locale);
        if (!post) return res.status(404).json({ message: "Post not found" });

        const access = hasPostOwnershipOrAdmin(post, req.userInfo);
        if (!access.authorized) {
            return res.status(403).json({ message: "You are not the author of this post" });
        }
        await postReviewService.withdraw(post._id, locale);
        res.status(200).json({ message: "Article taken back from review" });
    });

    /** These routes can only hide an article. It becomes public when an admin approves it. */
    refuseDirectPublish = (res) =>
        res.status(409).json({
            code: "REVIEW_REQUIRED",
            message: "An article becomes public only after an admin approves it",
        });

    changePublicManager = asyncHandler(async (req, res) => {
        const { id, locale: queryLocale } = req.query;
        const targetLocale = ["en", "vi"].includes(queryLocale) ? queryLocale : (["en", "vi"].includes(req.body?.locale) ? req.body.locale : null);
        const { published } = req.body || {};

        if (!req.userInfo?._id) {
            return res.status(401).json({ message: "Unauthorized" });
        }
        if (!id || !String(id).trim()) {
            return res.status(400).json({ message: "Post id is required" });
        }

        const post = await postService.getPostById(id, targetLocale);
        if (!post) return res.status(404).json({ message: "Post not found" });

        const access = hasPostOwnershipOrAdmin(post, req.userInfo);
        if (!access.authorized) {
            return res.status(403).json({ message: "You are not authorized to change this post's publication status" });
        }

        if (post.published === published)
            return res.status(400).json({ message: "Post already has this status" });
        if (published) return this.refuseDirectPublish(res);
        const updatedPost = await postService.updateStatusPost(id, published, targetLocale);
        res.status(200).json({ message: "Post status updated successfully", post: updatedPost });
    });

    update = asyncHandler(async (req, res) => {
        if (!req.userInfo?._id) {
            return res.status(401).json({ message: "Unauthorized" });
        }
        const {
            postId,
            title,
            content,
            text,
            markdown,
            description,
            image,
            background,
            category,
            tags,
            contentVersion,
            blocks,
            hero,
            aiContext,
            seo,
        } = req.body || {};

        if (!postId) {
            return res.status(400).json({ message: "postId is required" });
        }

        const locale = extractLocale(req) || "en";

        const post = await postService.getPostById(postId, locale);
        if (!post) return res.status(404).json({ message: "Post not found" });

        const access = hasPostOwnershipOrAdmin(post, req.userInfo);
        if (!access.authorized) {
            return res.status(403).json({ message: "You are not the author of this post" });
        }

        // Strict field allowlist: generic update must never modify published, author, or del_flag
        const updatedPost = await postService.updatePost(postId, {
            title,
            content,
            text,
            markdown,
            description,
            image,
            background,
            category,
            tags,
            contentVersion,
            blocks,
            hero,
            aiContext,
            seo,
        }, locale);
        res.status(200).json({ message: "Post updated successfully", post: updatedPost });
    });

    discardDraft = asyncHandler(async (req, res) => {
        if (!req.userInfo?._id) {
            return res.status(401).json({ message: "Unauthorized" });
        }
        const { postId } = req.body || {};
        if (!postId) {
            return res.status(400).json({ message: "postId is required" });
        }
        const locale = extractLocale(req) || "en";
        const post = await postService.getPostById(postId, locale);
        if (!post) return res.status(404).json({ message: "Post not found" });

        const access = hasPostOwnershipOrAdmin(post, req.userInfo);
        if (!access.authorized) {
            return res.status(403).json({ message: "You are not the author of this post" });
        }
        await postService.discardDraft(post._id, locale);
        res.status(200).json({ message: "Unpublished changes discarded" });
    });

    updateStatus = asyncHandler(async (req, res) => {
        const id = req.params.id;
        const post = await postService.getPostById(id);
        if (!post) return res.status(404).json({ message: "Post not found" });

        const nextPublished =
            typeof req.body?.published === "boolean"
                ? req.body.published
                : !post.published;
        if (nextPublished) return this.refuseDirectPublish(res);
        const updatedPost = await postService.updateStatusPost(id, nextPublished);
        res.status(200).json({ message: "Post status updated successfully", post: updatedPost });
    });

    getLikeByUser = asyncHandler(async (req, res) => {
        const _id = req.query.profileId;
        const likePost = await postService.getPostLikeById(_id);

        res.status(200).json({ likePost, message: "Get like success" });
    });

    getMarkedByUser = asyncHandler(async (req, res) => {
        const _id = req.query.profileId;
        const markedPost = await postService.getPostMarkedById(_id);
        res.status(200).json({ markedPost, message: "Get marked success" });
    });

    followUser = asyncHandler(async (req, res) => {
        let isFollowed;
        const { postId } = req.query;
        if (postId) {
            const { _id } = req.userInfo;
            const post = await postService.getPostById(postId);
            if (
                !post ||
                (post.del_flag !== undefined && post.del_flag !== 0) ||
                (!post.published && !hasPostOwnershipOrAdmin(post, req.userInfo).authorized)
            ) {
                return res.status(404).json({ message: "Post not found" });
            }
            isFollowed = await userService.followUser(_id, post.author._id);
        } else {
            const userId = req.query.userId;
            isFollowed = await userService.followUser(req.userInfo._id, userId);
        }
        return res.status(200).json({ isFollowed });
    });

    markedPost = asyncHandler(async (req, res) => {
        const { postId } = req.body;
        const { _id } = req.userInfo;
        const isMarked = await postService.markedPost(postId, _id);
        return res.status(200).json({ isMarked });
    });

    initController = () => {
        this._router.get(`${this._rootPath}`, AdminMiddleware, this.getAll);
        this._router.get(`${this._rootPath}/getPostToEdit`, AuthMiddleware, this.getPostToEdit);
        this._router.get(`${this._rootPath}/getPostByID/:id`, this.getPostByID);
        this._router.get(`${this._rootPath}/getPostBySlug/:slug`, this.getPostBySlug);
        this._router.get(`${this._rootPath}/getTop10IdeasMonth`, this.getTop10IdeasOfMonth);
        this._router.get(`${this._rootPath}/getHotTopics`, this.getHotTopics);
        this._router.get(`${this._rootPath}/getHotPostsWeek`, this.getHotPostsWeek);
        this._router.get(`${this._rootPath}/getLastestPostByUser`, AuthMiddleware, this.getLastestPostByUser);
        this._router.get(`${this._rootPath}/getPostByAuthor`, AuthMiddleware, this.getPostByAuthor);
        this._router.get(`${this._rootPath}/getPostByAuthorId`, this.getPostByAuthorId);
        this._router.get(`${this._rootPath}/getLikeByUser`, this.getLikeByUser);
        this._router.get(`${this._rootPath}/getMarkedByUser`, this.getMarkedByUser);
        this._router.get(`${this._rootPath}/getSideInformation`, AuthMiddleware, this.getSideInformation);
        this._router.get(`${this._rootPath}/getDiscoverySidebar`, this.getDiscoverySidebar);
        this._router.get(`${this._rootPath}/getRecentlyData`, this.getRecentlyData);
        this._router.get(`${this._rootPath}/getRecentlyDataByFeatures`, this.getRecentlyDataByFeatures);
        this._router.get(`${this._rootPath}/search`, this.search);
        this._router.get(`${this._rootPath}/getAllPosts`, this.getAllPosts);
        this._router.get(`${this._rootPath}/getAllPostLikeByUser/:id`, AuthMiddleware, this.getAllPostLikeByUser);
        this._router.post(`${this._rootPath}/create`, LoginMiddleware, AuthMiddleware, this.create);
        this._router.post(`${this._rootPath}/marked`, LoginMiddleware, AuthMiddleware, this.marked);
        this._router.post(`${this._rootPath}/deletePost`, AuthMiddleware, revalidateOnSuccess("post"), this.deletePost);
        this._router.post(`${this._rootPath}/restorePost`, AuthMiddleware, revalidateOnSuccess("post"), this.restorePost);
        this._router.post(`${this._rootPath}/deleteForever`, AuthMiddleware, revalidateOnSuccess("post"), this.deletePostForever);
        this._router.post(`${this._rootPath}/cleanTrash`, AdminMiddleware, this.cleanTrash);
        this._router.post(`${this._rootPath}/public`, AuthMiddleware, revalidateOnSuccess("post"), this.public);
        this._router.post(`${this._rootPath}/withdrawReview`, AuthMiddleware, this.withdrawReview);
        this._router.patch(`${this._rootPath}/changePublicManager`, AuthMiddleware, revalidateOnSuccess("post"), this.changePublicManager);
        this._router.patch(`${this._rootPath}/update`, AuthMiddleware, this.update); // Changes nothing public, so no page refresh
        this._router.post(`${this._rootPath}/discardDraft`, AuthMiddleware, this.discardDraft);
        this._router.patch(`${this._rootPath}/status/:id`, AdminMiddleware, revalidateOnSuccess("post"), this.updateStatus);
        this._router.patch(`${this._rootPath}/followUser`, AuthMiddleware, this.followUser);
        this._router.patch(`${this._rootPath}/markPost`, AuthMiddleware, this.markedPost);
    };
}

module.exports = PostController;