const { default: mongoose } = require("mongoose");
const { Service } = require("../core");
const { Post, Like, Series, Category, Tag, Course, PostTranslation, PostDraft, PostReview, Comment, ArticleVersion, CollectionItem, Media } = require("../models");
const { NotFoundException, BadRequestException, ServerException, HttpException } = require("../exceptions");
const { default: slugify } = require("slugify");
const { ContentStructureService } = require("../ai/content/contentStructure.service");
const { memoryCache } = require("../utils/cache");
const {
    PUBLIC_AUTHOR_SELECT,
    isRichHtmlContent,
    stripHtmlToPlainText,
    calculateReadTime,
    validateSafeImageUrl,
    sanitizeRichContentIfHtml,
    sanitizeAiContext,
    normalizeSeoMetadata,
    normalizeHeroMetadata,
    pickCoverCredit,
    coverFromHero,
    serializePublicPost,
    serializePublicPostList,
} = require("../utils/articleContract");

const postDrafts = require("./postDraft.services");

/** Newest publication first. Posts published before `publishedAt` existed have none and follow, by creation date. */
const NEWEST_PUBLISHED_FIRST = { publishedAt: -1, createdAt: -1 };

/** Whether an article has something to read: text, media, or structured content. */
function hasReadableContent(source) {
    if (!source) return false;
    if (Array.isArray(source.blocks) && source.blocks.length > 0) return true;
    if (typeof source.markdown === "string" && source.markdown.trim()) return true;
    const content = typeof source.content === "string" ? source.content : "";
    return /<(img|video|audio|iframe)\b|data-type="product-card"/i.test(content) || Boolean(stripHtmlToPlainText(content));
}

/** The address of a published language version must not change, or shared links stop working. */
function wasEverPublished(translation) {
    return Boolean(translation && (translation.published || translation.publishedAt));
}

class PostService extends Service {
    async getAll(status, page = 1, limit = 20) {
        const query = status === 'trash' ? { del_flag: 1 } : { del_flag: 0 };
        const posts = await Post.find(query)
            .populate('category', "name")
            .populate('author', 'username email name')
            .populate('image', 'url description')
            .sort({ createdAt: -1 })
            .skip((page - 1) * limit)
            .limit(limit)
            .lean();
        return posts;
    }

    async getLastestPostByUser(userId) {
        if (!userId) return [];
        const posts = await Post.find({ author: userId, del_flag: 0 })
            .sort({ createdAt: -1 })
            .limit(5);
        return posts;
    }

    async getPostByUser(userId, locale = "en") {
        if (!userId) {
            throw new NotFoundException("User not found");
        }
        try {
            const validLocale = ["en", "vi"].includes(locale) ? locale : "en";
            const posts = await Post.find({ author: userId, del_flag: 0 })
                .sort({ createdAt: -1 })
                .populate('category', 'name slug')
                .populate('tags')
                .populate('author', 'username email avatar avatarUrl name')
                .populate('image', 'url description');

            const returnPosts = posts.map(post => {
                return {
                    _id: post._id,
                    title: post.title,
                    description: post.description,
                    image: post.image,
                    slug: post.slug,
                    content: post.content,
                    text: post.text,
                    author: post.author,
                    category: post.category ? post.category : { name: "Uncategorized", slug: "uncategorized" },
                    tags: Array.isArray(post.tags) ? post.tags.map(tag => tag?.name || tag).filter(Boolean) : [],
                    published: post.published,
                    views: post.views,
                    likes: post.likes,
                    marked: post.marked,
                    readtime: post.readtime,
                    createdAt: post.createdAt,
                    updatedAt: post.updatedAt,
                    contentVersion: post.contentVersion || "html-v1",
                    blocks: post.blocks || undefined,
                    hero: post.hero || undefined,
                    aiContext: post.aiContext || undefined,
                    seo: post.seo || undefined,
                }
            });

            const localizedPosts = await this.overlayTranslations(returnPosts, validLocale, false);
            const drafts = await PostDraft.find({
                _id: { $in: localizedPosts.map((post) => postDrafts.draftId(post._id, validLocale)) },
            }).select("_id").lean();
            const draftIds = new Set(drafts.map((draft) => draft._id));
            return localizedPosts.map((post) => ({
                ...post,
                hasUnpublishedChanges: Boolean(post.published) && draftIds.has(postDrafts.draftId(post._id, validLocale)),
            }));
        } catch (error) {
            console.log('error', error);
            throw new ServerException("error");
        }
    }

    /**
     * Public author profile post listing (`GET /post/getPostByAuthorId`).
     * Enforces `{ author: userId, published: true, del_flag: 0 }` at the database query level,
     * overlays strictly published translations, and strips `aiContext` and `author.email`.
     */
    async getPublicPostsByUser(userId, locale = "en") {
        if (!userId) {
            throw new NotFoundException("User not found");
        }
        try {
            const validLocale = ["en", "vi"].includes(locale) ? locale : "en";
            const posts = await Post.find({
                author: userId,
                published: true,
                del_flag: 0,
            })
                .sort(NEWEST_PUBLISHED_FIRST)
                .populate('category', 'name slug')
                .populate('tags')
                .populate('author', PUBLIC_AUTHOR_SELECT)
                .populate('image', 'url description');

            const postIds = posts.map((p) => p._id).filter(Boolean);
            const allTrans =
                postIds.length > 0 && PostTranslation && typeof PostTranslation.find === "function"
                    ? await PostTranslation.find({ postId: { $in: postIds } }).lean()
                    : [];
            const transByPostId = new Map();
            for (const t of allTrans) {
                const key = t.postId.toString();
                if (!transByPostId.has(key)) transByPostId.set(key, []);
                transByPostId.get(key).push(t);
            }

            const publicPosts = [];
            for (const post of posts) {
                const postTransList = transByPostId.get(post._id.toString()) || [];
                let chosenTrans = null;
                if (postTransList.length > 0) {
                    const publishedTransList = postTransList.filter((t) => t.published === true);
                    if (publishedTransList.length === 0) {
                        continue;
                    }
                    // If a translation exists for validLocale and it is unpublished, do NOT fall back to unpublished root Post!
                    const exactLocaleTrans = postTransList.find((t) => t.locale === validLocale);
                    if (exactLocaleTrans && !exactLocaleTrans.published) {
                        continue;
                    }
                    chosenTrans =
                        publishedTransList.find((t) => t.locale === validLocale) ||
                        publishedTransList.find((t) => t.locale === (post.defaultLocale || "en")) ||
                        publishedTransList[0];
                }

                const mapped = {
                    _id: post._id,
                    title: chosenTrans ? chosenTrans.title : post.title,
                    description: chosenTrans ? chosenTrans.description : post.description,
                    image: post.image,
                    slug: chosenTrans ? chosenTrans.slug : post.slug,
                    content: chosenTrans ? chosenTrans.content : post.content,
                    text: chosenTrans ? chosenTrans.text : post.text,
                    author: post.author,
                    category: post.category ? post.category : { name: "Uncategorized", slug: "uncategorized" },
                    tags: Array.isArray(post.tags) ? post.tags.map((tag) => tag?.name || tag).filter(Boolean) : [],
                    published: true,
                    views: post.views,
                    likes: post.likes,
                    marked: post.marked,
                    readtime: chosenTrans ? chosenTrans.readtime : post.readtime,
                    createdAt: post.createdAt,
                    updatedAt: post.updatedAt,
                    contentVersion: (chosenTrans ? chosenTrans.contentVersion : post.contentVersion) || "html-v1",
                    blocks: (chosenTrans ? chosenTrans.blocks : post.blocks) || undefined,
                    hero: (chosenTrans ? chosenTrans.hero : post.hero) || undefined,
                    seo: (chosenTrans ? chosenTrans.seo : post.seo) || undefined,
                    locale: chosenTrans ? chosenTrans.locale : validLocale,
                };

                const hasImageUrl = mapped.image && typeof mapped.image === "object" && mapped.image.url;
                if (!hasImageUrl) {
                    mapped.image = coverFromHero([mapped.hero], mapped.title) || mapped.image;
                }

                publicPosts.push(serializePublicPost(mapped));
            }

            return publicPosts;
        } catch (error) {
            console.log('error', error);
            throw new ServerException("error");
        }
    }

    async getSeriesByUser(id) {
        if (!id) {
            throw new NotFoundException("User not found");
        }
        try {
            const series = await Series.find({ user: id, del_flag: 0 })
                .sort({ createdAt: -1 })
                .populate('user', PUBLIC_AUTHOR_SELECT)
                .populate({ path: 'posts', match: { published: true, del_flag: 0 }, select: 'title slug' })
                .populate('image', 'url description');

            return series;
        } catch (error) {
            console.log('error', error);
            throw new ServerException("error");
        }

    }

    async generateUniqueSlug(title, excludePostId = null, locale = "en") {
        const validLocale = ["en", "vi"].includes(locale) ? locale : "en";
        const rawTitle = title && typeof title === "string" && title.trim() ? title.trim() : "untitled";
        const rawSlug = (slugify ? slugify(rawTitle, { lower: true, strict: true, locale: validLocale === "vi" ? "vi" : undefined }) : rawTitle.toLowerCase().replace(/[^a-z0-9]+/g, "-")) || "post";
        const baseSlug = rawSlug.replace(/^-+|-+$/g, "") || `post-${Date.now()}`;
        let uniqueSlug = baseSlug;

        const checkExists = async (candidate) => {
            if (mongoose.connection.readyState !== 1) {
                return false;
            }
            // Check translation collection for current locale
            const transQuery = { locale: validLocale, slug: candidate };
            if (excludePostId) {
                transQuery.postId = { $ne: excludePostId };
            }
            const transCount = await PostTranslation.countDocuments(transQuery);
            if (transCount > 0) return true;

            // Also check legacy Post collection to prevent collisions with unmigrated records
            const postQuery = { slug: candidate };
            if (excludePostId) {
                postQuery._id = { $ne: excludePostId };
            }
            const postCount = await Post.countDocuments(postQuery);
            return postCount > 0;
        };

        if (await checkExists(uniqueSlug)) {
            uniqueSlug = `${baseSlug}-${Date.now().toString(36)}`;
            if (await checkExists(uniqueSlug)) {
                uniqueSlug = `${baseSlug}-${Date.now().toString(36)}-${Math.random().toString(36).substring(2, 6)}`;
            }
        }

        return uniqueSlug;
    }

    /**
     * Resolves a category input (ObjectId, string name, slug, or object)
     * to a valid mongoose.Types.ObjectId or null.
     */
    async resolveCategoryId(categoryInput) {
        if (!categoryInput) return null;

        // If an object with _id was provided
        if (typeof categoryInput === "object" && categoryInput._id) {
            categoryInput = categoryInput._id;
        }

        const inputStr = String(categoryInput).trim().replace(/^['"]\s*|\s*['"]$/g, "");
        if (!inputStr) return null;

        // 1. If it's already a valid 24-character hexadecimal ObjectId
        if (mongoose.Types.ObjectId.isValid(inputStr) && /^[0-9a-fA-F]{24}$/.test(inputStr)) {
            const foundById = await Category.findOne({ _id: inputStr, del_flag: 0 }).select("_id").lean();
            if (foundById) {
                return foundById._id;
            }
            return new mongoose.Types.ObjectId(inputStr);
        }

        // 2. Lookup by case-insensitive name or slug
        const targetSlug = slugify(inputStr, { lower: true, remove: /[*+~.()'"!:@]/g }) || `cat-${Date.now().toString(36)}`;
        let found = await Category.findOne({
            $or: [
                { name: { $regex: new RegExp(`^${inputStr.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i") } },
                { slug: targetSlug },
            ],
            del_flag: 0,
        }).select("_id").lean();

        if (found) {
            return found._id;
        }

        // 3. Auto-create category if valid name provided, ensuring it never fails schema casting
        try {
            const newCat = await Category.create({
                _id: new mongoose.Types.ObjectId(),
                name: inputStr,
                slug: targetSlug,
                del_flag: 0,
            });
            return newCat._id;
        } catch (createErr) {
            // In case of duplicate key race, re-fetch
            const existingCat = await Category.findOne({
                $or: [{ name: inputStr }, { slug: targetSlug }],
            }).select("_id").lean();
            if (existingCat) return existingCat._id;
        }

        // 4. Fallback: check if any active category exists, or return null to remain schema-valid
        const anyCategory = await Category.findOne({ del_flag: 0 }).select("_id").lean();
        return anyCategory ? anyCategory._id : null;
    }

    /**
     * Resolves tags input (array of strings, stringified arrays, comma-separated string, or ObjectIds)
     * to an array of valid mongoose.Types.ObjectId, auto-upserting missing tags.
     */
    async resolveTagIds(tagsInput) {
        if (!tagsInput) return [];

        const extractTokens = (input) => {
            if (!input) return [];
            if (Array.isArray(input)) {
                return input.flatMap((item) => extractTokens(item));
            }
            if (typeof input === "object" && input._id) {
                return [input._id];
            }
            let str = String(input).trim();
            if (!str) return [];

            // If string is wrapped in array brackets [ ... ] (e.g. "[ 'Build PC', 'Comparison' ]")
            if (str.startsWith("[") && str.endsWith("]")) {
                const inner = str.slice(1, -1).trim();
                try {
                    const parsed = JSON.parse(str);
                    if (Array.isArray(parsed)) return extractTokens(parsed);
                } catch (e) {
                    try {
                        const parsed = JSON.parse(str.replace(/'/g, '"'));
                        if (Array.isArray(parsed)) return extractTokens(parsed);
                    } catch (e2) {
                        return inner
                            .split(",")
                            .map((s) => s.replace(/^['"]\s*|\s*['"]$/g, "").trim())
                            .filter(Boolean);
                    }
                }
            }

            // If comma-separated string (and not a pure ObjectId hex)
            if (str.includes(",") && !(/^[0-9a-fA-F]{24}$/.test(str))) {
                return str
                    .split(",")
                    .map((s) => s.replace(/^['"]\s*|\s*['"]$/g, "").trim())
                    .filter(Boolean);
            }

            str = str.replace(/^['"]\s*|\s*['"]$/g, "").trim();
            return str ? [str] : [];
        };

        const rawList = extractTokens(tagsInput);
        const resolvedIds = [];
        const seenStr = new Set();

        for (const item of rawList) {
            if (!item) continue;
            let val = typeof item === "object" && item._id ? item._id : item;
            const strVal = String(val).trim().replace(/^['"]\s*|\s*['"]$/g, "");
            if (!strVal) continue;

            // 1. If already a valid ObjectId and exists in Tag collection (or valid hex)
            if (mongoose.Types.ObjectId.isValid(strVal) && /^[0-9a-fA-F]{24}$/.test(strVal)) {
                const existingById = await Tag.findById(strVal).select("_id").lean();
                const targetId = existingById ? existingById._id : new mongoose.Types.ObjectId(strVal);
                const idStr = targetId.toString();
                if (!seenStr.has(idStr)) {
                    seenStr.add(idStr);
                    resolvedIds.push(targetId);
                }
                continue;
            }

            // 2. String keyword or tag name -> lookup or auto-create tag
            const tagSlug = slugify(strVal, { lower: true, remove: /[*+~.()'"!:@]/g }) || `tag-${Date.now().toString(36)}`;
            let tagDoc = await Tag.findOne({
                $or: [
                    { name: { $regex: new RegExp(`^${strVal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i") } },
                    { slug: tagSlug },
                ],
                del_flag: 0,
            }).select("_id").lean();

            if (!tagDoc) {
                try {
                    tagDoc = await Tag.create({
                        _id: new mongoose.Types.ObjectId(),
                        name: strVal,
                        slug: tagSlug,
                        del_flag: 0,
                    });
                } catch (createErr) {
                    // In case of race condition on unique index, re-fetch
                    tagDoc = await Tag.findOne({
                        $or: [{ name: strVal }, { slug: tagSlug }],
                    }).select("_id").lean();
                }
            }

            if (tagDoc && tagDoc._id) {
                const idStr = tagDoc._id.toString();
                if (!seenStr.has(idStr)) {
                    seenStr.add(idStr);
                    resolvedIds.push(tagDoc._id);
                }
            }
        }

        return resolvedIds;
    }

    async addPost(post, requestedLocale = "en") {
        const validLocale = ["en", "vi"].includes(requestedLocale) ? requestedLocale : "en";
        const title = post.title?.trim() || "Untitled";
        const slug = await this.generateUniqueSlug(title, null, validLocale);
        const sanitizedContent = sanitizeRichContentIfHtml(post.content || "");
        const plainText = (typeof post.text === "string" && post.text.trim())
            ? post.text.trim()
            : stripHtmlToPlainText(sanitizedContent || post.markdown || "");
        const readtime = calculateReadTime(plainText);

        let contentVersion = post.contentVersion || "html-v1";
        let blocks = post.blocks !== undefined ? post.blocks : undefined;

        // Auto build blocks from markdown only when blocks omitted and markdown is explicitly available
        // (never feed rich HTML with TipTap NodeViews into a markdown block parser)
        if (!blocks && typeof post.markdown === "string" && post.markdown.trim()) {
            const struct = ContentStructureService.buildArticleStructure({
                markdown: post.markdown,
                growthResults: post.aiContext?.growthResults || null,
            });
            blocks = struct.blocks;
            contentVersion = "blocks-v1";
        } else if (!blocks && post.contentVersion === "blocks-v1" && typeof post.content === "string" && post.content.trim() && !isRichHtmlContent(post.content)) {
            const struct = ContentStructureService.buildArticleStructure({
                markdown: post.content,
                growthResults: post.aiContext?.growthResults || null,
            });
            blocks = struct.blocks;
            contentVersion = "blocks-v1";
        } else if (Array.isArray(blocks) && blocks.length > 0) {
            contentVersion = "blocks-v1";
        }

        // Validate cover image & hero URLs safely without assigning URL strings to ObjectId Post.image
        const heroMeta = normalizeHeroMetadata(post.hero, post.image, title);
        let heroObj = heroMeta.heroObj;
        let mediaId = heroMeta.mediaObjectId || undefined;
        if (mediaId && (!heroObj?.image?.src)) {
            const mediaDoc = await Media.findById(mediaId).select("url").lean();
            if (mediaDoc?.url) {
                heroObj = {
                    ...(heroObj || { title }),
                    image: {
                        src: mediaDoc.url,
                        alt: heroObj?.image?.alt || title,
                    },
                };
            }
        }

        const sanitizedAiContext = sanitizeAiContext(post.aiContext);
        const normalizedSeo = normalizeSeoMetadata(post.seo, post.description);
        const cleanDescription = typeof post.description === "string" ? post.description.trim() : "";
        const cleanBackground = typeof post.background === "string"
            ? post.background
            : (heroMeta.background || "");
        const cleanMarkdown = typeof post.markdown === "string" ? post.markdown : undefined;

        // Defensively resolve category and tags to valid ObjectIds
        const resolvedCategory = await this.resolveCategoryId(post.category);
        const resolvedTags = await this.resolveTagIds(post.tags);

        const postId = new mongoose.Types.ObjectId();

        // 1. Create parent Post document (always starts as draft: published: false)
        const newPostDoc = {
            _id: postId,
            title,
            slug,
            description: cleanDescription,
            background: cleanBackground,
            content: sanitizedContent,
            ...(cleanMarkdown !== undefined ? { markdown: cleanMarkdown } : {}),
            text: plainText,
            author: post.author,
            category: resolvedCategory,
            tags: resolvedTags,
            ...(mediaId ? { image: mediaId } : {}),
            published: false,
            views: 0,
            likes: [],
            marked: [],
            comments: [],
            isFreePreview: Boolean(post.isFreePreview),
            lessonType: post.lessonType || "text",
            mediaContent: post.mediaContent || null,
            del_flag: 0,
            readtime,
            contentVersion,
            ...(blocks !== undefined ? { blocks } : {}),
            ...(heroObj !== undefined ? { hero: heroObj } : {}),
            ...(sanitizedAiContext !== undefined ? { aiContext: sanitizedAiContext } : {}),
            ...(normalizedSeo !== undefined ? { seo: normalizedSeo } : {}),
            defaultLocale: validLocale,
            availableLocales: [validLocale],
        };

        const returnPost = await Post.create(newPostDoc);

        // 2. Create authoritative initial PostTranslation record with rollback on partial failure
        try {
            await PostTranslation.create({
                _id: new mongoose.Types.ObjectId(),
                postId: returnPost._id,
                locale: validLocale,
                title,
                slug,
                description: cleanDescription,
                background: cleanBackground,
                content: sanitizedContent,
                ...(cleanMarkdown !== undefined ? { markdown: cleanMarkdown } : {}),
                text: plainText,
                contentVersion,
                ...(blocks !== undefined ? { blocks } : {}),
                ...(heroObj !== undefined ? { hero: heroObj } : {}),
                ...(sanitizedAiContext !== undefined ? { aiContext: sanitizedAiContext } : {}),
                ...(normalizedSeo !== undefined ? { seo: normalizedSeo } : {}),
                published: false,
                publishedAt: null,
                readtime,
            });
        } catch (transError) {
            await Post.findByIdAndDelete(returnPost._id).catch(() => {});
            throw transError;
        }

        // Invalidate partitioned caches
        memoryCache.invalidate('hot_posts_');
        memoryCache.invalidate(`hot_posts_${validLocale}`);

        return returnPost;
    }

    async getPostById(postId, requestedLocale = null) {
        const post = await Post.findById(postId)
            .populate('category', "name slug")
            .populate('author', 'username email avatar')
            .populate('tags', 'name')
            .populate('image', 'url description')
            .populate('mediaContent', 'url type description')
            .populate('currentVersionId', 'version changelog source createdAt markdown html blocks');
        if (!post) {
            return null;
        }

        const postObj = post.toObject ? post.toObject() : { ...post };

        if (postObj.currentVersionId && typeof postObj.currentVersionId === "object") {
            if (!postObj.markdown && postObj.currentVersionId.markdown) {
                postObj.markdown = postObj.currentVersionId.markdown;
            }
            if ((!postObj.blocks || postObj.blocks.length === 0) && postObj.currentVersionId.blocks?.length > 0) {
                postObj.blocks = postObj.currentVersionId.blocks;
            }
        }

        // Look for matching translation in PostTranslation
        let translation = null;
        if (requestedLocale && ["en", "vi"].includes(requestedLocale)) {
            translation = await PostTranslation.findOne({ postId: post._id, locale: requestedLocale }).lean();
        }
        if (!translation) {
            translation = await PostTranslation.findOne({ postId: post._id, locale: post.defaultLocale || "en" }).lean();
        }
        if (!translation) {
            translation = await PostTranslation.findOne({ postId: post._id }).lean();
        }

        if (translation) {
            postObj.title = translation.title;
            postObj.slug = translation.slug;
            postObj.description = translation.description;
            postObj.background = translation.background || postObj.background || (postObj.hero?.background || translation.hero?.background || "");
            postObj.content = translation.content;
            postObj.text = translation.text;
            postObj.markdown =
                translation.markdown ||
                (translation.content && !isRichHtmlContent(translation.content) && /^\s*#{1,6}\s+/m.test(translation.content)
                    ? translation.content
                    : postObj.markdown);
            postObj.contentVersion = translation.contentVersion;
            postObj.blocks = translation.blocks;
            postObj.hero = translation.hero || postObj.hero;
            if (translation.aiContext !== undefined) {
                postObj.aiContext = translation.aiContext;
            }
            postObj.seo = translation.seo || postObj.seo;
            postObj.published = translation.published;
            postObj.readtime = translation.readtime;
            postObj.currentVersionId = translation.currentVersionId || (translation.locale === (post.defaultLocale || "en") ? postObj.currentVersionId : null);
            postObj.activeLocale = translation.locale;
            postObj.translation = translation;
        } else {
            postObj.background = postObj.background || postObj.hero?.background || "";
            postObj.activeLocale = postObj.defaultLocale || "en";
        }

        if (!postObj.image) {
            postObj.image = coverFromHero([postObj.hero, translation?.hero], postObj.title) || postObj.image;
        }

        // Fetch available translations for alternate links
        const translations = await PostTranslation.find({ postId: post._id }, { locale: 1, slug: 1, published: 1 }).lean();
        postObj.translations = translations;
        if (translations.length > 0) {
            postObj.availableLocales = translations.map(t => t.locale);
            postObj.alternateUrls = {};
            for (const t of translations) {
                if (t.published) {
                    postObj.alternateUrls[t.locale] = t.locale === "vi" ? `/vi/post/${t.slug}` : `/post/${t.slug}`;
                }
            }
        } else {
            postObj.availableLocales = postObj.availableLocales || ["en"];
            postObj.alternateUrls = { en: `/post/${postObj.slug}` };
        }

        return postObj;
    }

    /**
     * Public post lookup by ID (`GET /post/getPostByID/:id`).
     * Enforces `{ _id: postId, published: true, del_flag: 0 }` at the database query level,
     * overlays strictly published translations, and strips all private fields.
     */
    async getPublicPostById(postId, requestedLocale = null) {
        const cleanId = typeof postId === "string" ? postId.trim() : String(postId || "").trim();
        if (!cleanId || !mongoose.Types.ObjectId.isValid(cleanId) || !/^[0-9a-fA-F]{24}$/.test(cleanId)) {
            return null;
        }

        const post = await Post.findOne({
            _id: cleanId,
            published: true,
            del_flag: 0,
        })
            .populate('category', "name slug")
            .populate('author', PUBLIC_AUTHOR_SELECT)
            .populate('tags', 'name')
            .populate('image', 'url description')
            .populate('mediaContent', 'url type description')
            .populate('currentVersionId', 'version changelog source createdAt');

        if (!post) {
            return null;
        }

        const postObj = post.toObject ? post.toObject() : { ...post };
        const allTranslations = await PostTranslation.find({ postId: post._id }).lean();

        let translation = null;
        if (allTranslations.length > 0) {
            const publishedTranslations = allTranslations.filter((t) => t.published === true);
            if (publishedTranslations.length === 0) {
                return null;
            }
            if (requestedLocale && ["en", "vi"].includes(requestedLocale)) {
                translation = publishedTranslations.find((t) => t.locale === requestedLocale) || null;
            }
            if (!translation) {
                translation =
                    publishedTranslations.find((t) => t.locale === (post.defaultLocale || "en")) ||
                    publishedTranslations[0];
            }

            postObj.title = translation.title;
            postObj.slug = translation.slug;
            postObj.description = translation.description;
            postObj.background =
                translation.background ||
                postObj.background ||
                postObj.hero?.background ||
                translation.hero?.background ||
                "";
            postObj.content = translation.content;
            postObj.text = translation.text;
            if (translation.markdown !== undefined) {
                postObj.markdown = translation.markdown;
            }
            postObj.contentVersion = translation.contentVersion;
            postObj.blocks = translation.blocks;
            postObj.hero = translation.hero;
            postObj.seo = translation.seo;
            postObj.published = true;
            postObj.readtime = translation.readtime;
            postObj.currentVersionId =
                translation.currentVersionId ||
                (translation.locale === (post.defaultLocale || "en") ? postObj.currentVersionId : null);
            postObj.activeLocale = translation.locale;
            postObj.translation = translation;
            postObj.translations = publishedTranslations.map((t) => ({
                locale: t.locale,
                slug: t.slug,
                published: true,
            }));
            postObj.availableLocales = publishedTranslations.map((t) => t.locale);
            postObj.alternateUrls = {};
            for (const t of publishedTranslations) {
                postObj.alternateUrls[t.locale] =
                    t.locale === "vi" ? `/vi/post/${t.slug}` : `/post/${t.slug}`;
            }
        } else {
            postObj.background = postObj.background || postObj.hero?.background || "";
            postObj.activeLocale = postObj.defaultLocale || "en";
            postObj.availableLocales = postObj.availableLocales || ["en"];
            postObj.alternateUrls = { en: `/post/${postObj.slug}` };
        }

        if (!postObj.image) {
            postObj.image = coverFromHero([postObj.hero, translation?.hero], postObj.title) || postObj.image;
        }

        return serializePublicPost(postObj);
    }

    async getPostBySlug(slug, requestedLocale = null) {
        let translation = null;
        const validLocale = requestedLocale && ["en", "vi"].includes(requestedLocale) ? requestedLocale : null;

        // 1. First, search in PostTranslation (strictly published: true)
        if (validLocale) {
            translation = await PostTranslation.findOne({ slug: slug, locale: validLocale, published: true }).lean();
        }
        if (!translation) {
            translation = await PostTranslation.findOne({ slug: slug, published: true }).lean();
        }

        let post = null;
        if (translation) {
            post = await Post.findOne({ _id: translation.postId, published: true, del_flag: 0 })
                .populate('category', "name slug")
                .populate('author', PUBLIC_AUTHOR_SELECT)
                .populate('tags', 'name')
                .populate('image', 'url description')
                .populate('mediaContent', 'url type description')
                .populate('currentVersionId', 'version changelog source createdAt');
        }

        // 2. Fallback to legacy Post document lookup ONLY for unmigrated records (0 PostTranslation docs)
        if (!post && !translation) {
            const candidate = await Post.findOne({ slug: slug, published: true, del_flag: 0 })
                .populate('category', "name slug")
                .populate('author', PUBLIC_AUTHOR_SELECT)
                .populate('tags', 'name')
                .populate('image', 'url description')
                .populate('mediaContent', 'url type description')
                .populate('currentVersionId', 'version changelog source createdAt');

            if (candidate) {
                const transCount = await PostTranslation.countDocuments({ postId: candidate._id });
                if (transCount === 0) {
                    post = candidate;
                }
            }
        }

        if (!post) {
            return null;
        }

        const postObj = post.toObject ? post.toObject() : { ...post };

        if (translation) {
            postObj.title = translation.title;
            postObj.slug = translation.slug;
            postObj.description = translation.description;
            postObj.background = translation.background || postObj.background || (postObj.hero?.background || translation.hero?.background || "");
            postObj.content = translation.content;
            postObj.text = translation.text;
            if (translation.markdown !== undefined) {
                postObj.markdown = translation.markdown;
            }
            postObj.contentVersion = translation.contentVersion;
            postObj.blocks = translation.blocks;
            postObj.hero = translation.hero;
            postObj.seo = translation.seo;
            postObj.published = translation.published;
            postObj.readtime = translation.readtime;
            postObj.currentVersionId = translation.currentVersionId || postObj.currentVersionId;
            postObj.activeLocale = translation.locale;
            postObj.translation = translation;

            // Compute alternate links
            const allTranslations = await PostTranslation.find({ postId: post._id, published: true }, { locale: 1, slug: 1 }).lean();
            postObj.alternateUrls = {};
            for (const t of allTranslations) {
                postObj.alternateUrls[t.locale] = t.locale === "vi" ? `/vi/post/${t.slug}` : `/post/${t.slug}`;
            }
            postObj.availableLocales = allTranslations.map(t => t.locale);
        } else {
            postObj.background = postObj.background || postObj.hero?.background || "";
            postObj.activeLocale = postObj.defaultLocale || "en";
            postObj.alternateUrls = { en: `/post/${postObj.slug}` };
            postObj.availableLocales = postObj.availableLocales || ["en"];
        }

        if (!postObj.image) {
            postObj.image = coverFromHero([postObj.hero, translation?.hero], postObj.title) || postObj.image;
        }

        return serializePublicPost(postObj);
    }

    async getPostToEdit(postId, requestedLocale = null) {
        const post = await this.getPostById(postId, requestedLocale);
        if (!post) return null;

        const targetLocale = requestedLocale && ["en", "vi"].includes(requestedLocale) ? requestedLocale : (post.defaultLocale || "en");
        let translation = await PostTranslation.findOne({ postId, locale: targetLocale }).lean();


        if (!translation && targetLocale !== (post.defaultLocale || "en")) {
            // New translation draft requested
            return {
                ...post,
                activeLocale: targetLocale,
                isNewTranslation: true,
                title: "",
                content: "",
                text: "",
                blocks: undefined,
                hero: undefined,
                seo: undefined,
                published: false,
            };
        }

        const draft = await postDrafts.getDraft(postId, post.activeLocale || targetLocale);
        if (!draft) return { ...post, hasUnpublishedChanges: false };
        return {
            ...(await postDrafts.overlayDraft(post, draft)),
            hasUnpublishedChanges: Boolean(post.published),
        };
    }

    /**
     * Returns an array of parent Post ObjectIds that have an authoritative published translation
     * for the requested locale.
     * @param {string} locale - "en" or "vi"
     * @returns {Promise<mongoose.Types.ObjectId[]>}
     */
    async getPublishedPostIdsForLocale(locale = "en") {
        const validLocale = ["en", "vi"].includes(locale) ? locale : "en";
        return await PostTranslation.find({
            locale: validLocale,
            published: true,
        }).distinct("postId");
    }

    /**
     * Batch-overlays published translations for the target locale onto a list of posts.
     * Prevents duplicate parent records and avoids N+1 queries.
     * Unpublished translation drafts are never leaked.
     */
    async overlayTranslations(posts, locale = "en", onlyPublished = true) {
        if (!posts || !posts.length) return posts;
        const validLocale = ["en", "vi"].includes(locale) ? locale : "en";

        const postIds = posts.map(p => p._id).filter(Boolean);
        if (!postIds.length) return posts;

        const query = {
            postId: { $in: postIds },
            locale: validLocale,
        };
        if (onlyPublished) {
            query.published = true;
        }

        const translations = await PostTranslation.find(query).lean();

        const translationMap = new Map(translations.map(t => [t.postId.toString(), t]));

        return posts.map(post => {
            const plain = typeof post.toObject === 'function' ? post.toObject() : { ...post };
            const trans = translationMap.get(plain._id?.toString());
            if (trans) {
                plain.title = trans.title || plain.title;
                plain.description = trans.description || plain.description;
                plain.text = trans.text || trans.description || plain.text;
                if (trans.content) plain.content = trans.content;
                if (trans.blocks) plain.blocks = trans.blocks;
                plain.background = trans.background || plain.background || trans.hero?.background || plain.hero?.background || "";
                plain.slug = trans.slug || plain.slug;
                plain.readtime = trans.readtime || plain.readtime;
                plain.locale = validLocale;
                if (typeof trans.published === "boolean") {
                    plain.published = trans.published;
                }
            }
            const hasImageUrl = plain.image && typeof plain.image === "object" && plain.image.url;
            if (!hasImageUrl) {
                const fallbackSrc =
                    plain.hero?.image?.src ||
                    trans?.hero?.image?.src ||
                    plain.background ||
                    trans?.background ||
                    (typeof plain.image === "string" ? plain.image : null);

                if (fallbackSrc) {
                    plain.image = {
                        url: fallbackSrc,
                        description: plain.hero?.image?.alt || trans?.hero?.image?.alt || plain.title || "",
                    };
                }
            }
            return plain;
        });
    }

    async getRecentlyData(locale = "en") {
        const validLocale = ["en", "vi"].includes(locale) ? locale : "en";
        const allowedPostIds = await this.getPublishedPostIdsForLocale(validLocale);
        const posts = await Post.find({
            _id: { $in: allowedPostIds },
            del_flag: 0,
            published: true
        })
            .sort(NEWEST_PUBLISHED_FIRST)
            .limit(8)
            .populate('category', "name slug")
            .populate('author', PUBLIC_AUTHOR_SELECT)
            .populate('tags', 'name')
            .populate('image', 'url description');

        const categories = posts.reduce((acc, post) => {
            const category = post.category;
            if (category && !acc.find(cat => cat._id.toString() === category._id.toString())) {
                acc.push(category);
            }
            return acc;
        }, []);

        const localizedPosts = await this.overlayTranslations(posts, validLocale);
        return { categories, posts: serializePublicPostList(localizedPosts) };
    }

    /** Whether readers can see this language version. Posts without translations use the parent's status. */
    isLive(post, translation, locale) {
        return translation
            ? Boolean(translation.published)
            : Boolean(post.published) && locale === (post.defaultLocale || "en");
    }

    /** Validated and cleaned article fields, as they are kept in a draft. */
    async normalizeDraftChanges(post, title) {
        const changes = {};
        for (const field of ["title", "text", "markdown", "contentVersion", "blocks"]) {
            if (post[field] !== undefined) changes[field] = post[field];
        }
        if (post.content !== undefined) {
            changes.content = sanitizeRichContentIfHtml(post.content);
            if (post.text === undefined) changes.text = stripHtmlToPlainText(changes.content);
        }
        if (post.description !== undefined) changes.description = (post.description || "").trim();
        if (post.background !== undefined) changes.background = post.background || "";
        if (post.category !== undefined) changes.category = await this.resolveCategoryId(post.category);
        if (post.tags !== undefined) changes.tags = await this.resolveTagIds(post.tags);

        const heroMeta = normalizeHeroMetadata(post.hero, post.image, title);
        if (heroMeta.heroObj !== undefined) changes.hero = heroMeta.heroObj;
        if (heroMeta.clearImage) changes.image = null;
        else if (heroMeta.mediaObjectId) changes.image = heroMeta.mediaObjectId;
        if (heroMeta.background !== undefined && post.background === undefined) {
            changes.background = heroMeta.background;
        }

        const aiContext = post.aiContext !== undefined ? sanitizeAiContext(post.aiContext) : undefined;
        if (aiContext !== undefined) changes.aiContext = aiContext;
        const seo = normalizeSeoMetadata(post.seo, post.description);
        if (seo !== undefined) changes.seo = seo;
        return changes;
    }

    /**
     * Saves an edit. Nothing readers can see changes here: edits to a live language version
     * wait in a draft until `publicPost`, and so do the fields a private version shares with a live one.
     */
    async updatePost(postId, post, locale = "en", { restoredFrom } = {}) {
        const validLocale = ["en", "vi"].includes(locale) ? locale : "en";
        const existingPost = await Post.findById(postId).lean();
        if (!existingPost) {
            throw new NotFoundException("Post not found");
        }
        const translation = await PostTranslation.findOne({ postId, locale: validLocale }).lean();
        const isLive = this.isLive(existingPost, translation, validLocale);
        if (!isLive && !existingPost.published) {
            return { ...(await this.applyPostUpdate(postId, post, validLocale)), hasUnpublishedChanges: false };
        }

        const changes = await this.normalizeDraftChanges(post, post.title || translation?.title || existingPost.title);
        const saved = isLive
            ? null
            : await this.applyPostUpdate(postId, post, validLocale, { keepShared: true });
        const pending = await postDrafts.saveDraft({
            post: existingPost,
            translation,
            locale: validLocale,
            changes,
            sharedOnly: !isLive,
            restoredFrom,
        });
        if (saved) return { ...saved, hasUnpublishedChanges: false };

        return {
            ...existingPost,
            ...(translation || {}),
            ...(pending || {}),
            _id: existingPost._id,
            activeLocale: validLocale,
            hasUnpublishedChanges: Boolean(pending),
        };
    }

    /** Throws unless the article has everything a public article needs. */
    assertPublishable(source, category) {
        if (!String(source.title || "").trim()) {
            throw new BadRequestException("A title is required to publish");
        }
        if (!hasReadableContent(source)) {
            throw new BadRequestException("An article without content cannot be published");
        }
        if (!category) {
            throw new BadRequestException("A category is required to publish");
        }
    }

    /** Drops the unpublished edits of a language version. The live article does not change. */
    async discardDraft(postId, locale = "en") {
        // There is nothing left to review
        await PostReview.deleteOne({ _id: postDrafts.draftId(postId, locale) });
        await PostDraft.deleteOne({ _id: postDrafts.draftId(postId, locale) });
    }

    /**
     * Writes to the article itself, which readers see at once when it is live. Use `updatePost` for edits.
     * @param {{ keepShared?: boolean }} [options] keepShared: leave the category, tags and cover shared with other languages
     */
    async applyPostUpdate(postId, post, locale = "en", { keepShared = false } = {}) {
        const validLocale = ["en", "vi"].includes(locale) ? locale : "en";

        const existingPost = await Post.findById(postId);
        if (!existingPost) {
            throw new NotFoundException("Post not found");
        }

        // Look for existing translation or preserve slug when title is omitted/unchanged
        const existingTranslation = await PostTranslation.findOne({ postId, locale: validLocale });
        const fallbackTitle =
            post.title !== undefined
                ? (post.title || "").trim()
                : (existingTranslation?.title || existingPost.title || "");

        let slug = existingTranslation?.slug || (validLocale === (existingPost.defaultLocale || "en") ? existingPost.slug : null);
        const isSlugFrozen = Boolean(slug) && (existingTranslation ? wasEverPublished(existingTranslation) : Boolean(existingPost.published));
        if (isSlugFrozen) {
            // Keep the published address when the title changes
        } else if (post.title !== undefined && ((post.title || "").trim() !== (existingTranslation?.title || existingPost.title || "") || !slug)) {
            slug = await this.generateUniqueSlug(fallbackTitle || "Untitled", postId, validLocale);
        } else if (!slug) {
            slug = await this.generateUniqueSlug(fallbackTitle || "Untitled", postId, validLocale);
        }

        const updateObj = { slug };

        if (post.title !== undefined) {
            updateObj.title = post.title;
        } else if (!existingTranslation) {
            updateObj.title = existingPost.title;
        }

        if (post.content !== undefined) {
            updateObj.content = sanitizeRichContentIfHtml(post.content);
        } else if (!existingTranslation && existingPost.content !== undefined) {
            updateObj.content = sanitizeRichContentIfHtml(existingPost.content);
        }

        if (post.text !== undefined) {
            updateObj.text = post.text;
            updateObj.readtime = calculateReadTime(post.text);
        } else if (post.content !== undefined) {
            const derivedText = stripHtmlToPlainText(updateObj.content);
            updateObj.text = derivedText;
            updateObj.readtime = calculateReadTime(derivedText);
        } else if (!existingTranslation) {
            updateObj.text = existingPost.text || "";
            updateObj.readtime = existingPost.readtime || 0;
        }

        if (post.description !== undefined) updateObj.description = (post.description || "").trim();
        if (post.background !== undefined) updateObj.background = post.background || "";
        if (post.markdown !== undefined) updateObj.markdown = post.markdown;
        if (post.contentVersion !== undefined) updateObj.contentVersion = post.contentVersion;
        if (post.blocks !== undefined) updateObj.blocks = post.blocks;

        // Validate & normalize cover image / hero metadata safely
        const heroMeta = normalizeHeroMetadata(post.hero, post.image, fallbackTitle);
        if (heroMeta.hasUpdates) {
            if (heroMeta.mediaObjectId && (!heroMeta.heroObj?.image?.src)) {
                const mediaDoc = await Media.findById(heroMeta.mediaObjectId).select("url").lean();
                if (mediaDoc?.url) {
                    heroMeta.heroObj = {
                        ...(heroMeta.heroObj || { title: fallbackTitle }),
                        image: {
                            src: mediaDoc.url,
                            alt: heroMeta.heroObj?.image?.alt || fallbackTitle,
                        },
                    };
                }
            }
            if (heroMeta.heroObj !== undefined) {
                updateObj.hero = heroMeta.heroObj;
            }
            if (heroMeta.background !== undefined && post.background === undefined) {
                updateObj.background = heroMeta.background;
            }
        }

        if (post.aiContext !== undefined) {
            const sanitized = sanitizeAiContext(post.aiContext);
            if (sanitized !== undefined) updateObj.aiContext = sanitized;
        }

        if (post.seo !== undefined) {
            const normalizedSeo = normalizeSeoMetadata(post.seo, post.description);
            if (normalizedSeo !== undefined) updateObj.seo = normalizedSeo;
        } else if (updateObj.description !== undefined && updateObj.description !== (existingTranslation?.description || "")) {
            // Search engines read seo.metaDescription first, so it must follow the description
            const currentSeo = existingTranslation?.seo?.toObject ? existingTranslation.seo.toObject() : existingTranslation?.seo;
            if (currentSeo?.metaDescription) {
                updateObj.seo = { ...currentSeo, metaDescription: updateObj.description.slice(0, 320) };
            }
        }

        // Preserve authoritative rich HTML: never rebuild blocks from lossy regex markdown over edited HTML.
        // Only build blocks from explicit markdown when caller did not supply blocks and content is not rich HTML.
        if (
            updateObj.blocks === undefined &&
            typeof post.markdown === "string" &&
            post.markdown.trim() &&
            !isRichHtmlContent(post.content)
        ) {
            const struct = ContentStructureService.buildArticleStructure({
                markdown: post.markdown,
                growthResults: updateObj.aiContext?.growthResults || existingTranslation?.aiContext?.growthResults || null,
            });
            updateObj.blocks = struct.blocks;
            updateObj.contentVersion = "blocks-v1";
        }

        // 1. Authoritative upsert to PostTranslation (never mutates published on generic update)
        const updatedTranslation = await PostTranslation.findOneAndUpdate(
            { postId, locale: validLocale },
            {
                $set: {
                    ...updateObj,
                    postId,
                    locale: validLocale,
                },
                $setOnInsert: {
                    published: false,
                    publishedAt: null,
                },
            },
            { upsert: true, returnDocument: "after" }
        );

        // 2. Ensure availableLocales contains validLocale on Post (never mutate published/author/del_flag)
        const postUpdate = {
            $addToSet: { availableLocales: validLocale },
        };
        const parentSet = {};

        // Shared taxonomy & cover fields
        if (post.category !== undefined && !keepShared) {
            parentSet.category = await this.resolveCategoryId(post.category);
        }
        if (post.tags !== undefined && !keepShared) {
            parentSet.tags = await this.resolveTagIds(post.tags);
        }
        if (keepShared) {
            // They wait in the draft until this language version is published
        } else if (heroMeta.clearImage) {
            parentSet.image = null;
            if (heroMeta.heroObj !== undefined) {
                parentSet.hero = heroMeta.heroObj;
            }
        } else if (heroMeta.mediaObjectId) {
            parentSet.image = heroMeta.mediaObjectId;
            if (heroMeta.heroObj !== undefined) {
                parentSet.hero = heroMeta.heroObj;
            }
        } else if (heroMeta.heroObj !== undefined) {
            parentSet.hero = heroMeta.heroObj;
            if (await this.isOtherCover(existingPost, heroMeta.heroObj.image?.src)) {
                parentSet.image = null;
            }
        }

        // If updating the default locale, mirror localized fields to root Post for legacy callers
        if (validLocale === (existingPost.defaultLocale || "en") || !existingPost.slug) {
            if (updateObj.title !== undefined) parentSet.title = updateObj.title;
            if (updateObj.content !== undefined) parentSet.content = updateObj.content;
            if (updateObj.text !== undefined) parentSet.text = updateObj.text;
            if (updateObj.readtime !== undefined) parentSet.readtime = updateObj.readtime;
            if (slug) parentSet.slug = slug;
            if (updateObj.description !== undefined) parentSet.description = updateObj.description;
            if (updateObj.background !== undefined && !keepShared) parentSet.background = updateObj.background;
            if (updateObj.markdown !== undefined) parentSet.markdown = updateObj.markdown;
            if (updateObj.contentVersion !== undefined) parentSet.contentVersion = updateObj.contentVersion;
            if (updateObj.blocks !== undefined) parentSet.blocks = updateObj.blocks;
            if (updateObj.hero !== undefined && !keepShared) parentSet.hero = updateObj.hero;
            if (updateObj.aiContext !== undefined) parentSet.aiContext = updateObj.aiContext;
            if (updateObj.seo !== undefined) parentSet.seo = updateObj.seo;
        }

        if (Object.keys(parentSet).length > 0) {
            postUpdate.$set = parentSet;
        }

        const updatedPost = await Post.findByIdAndUpdate(postId, postUpdate, { returnDocument: "after" });
        if (!updatedPost) {
            throw new NotFoundException("Post not found");
        }

        // Invalidate partitioned caches
        memoryCache.invalidate('hot_posts_');
        memoryCache.invalidate(`hot_posts_${validLocale}`);

        const resultObj = updatedPost.toObject ? updatedPost.toObject() : { ...updatedPost };
        resultObj.title = updatedTranslation.title;
        resultObj.slug = updatedTranslation.slug;
        resultObj.description = updatedTranslation.description;
        resultObj.content = updatedTranslation.content;
        resultObj.markdown = updatedTranslation.markdown;
        resultObj.text = updatedTranslation.text;
        resultObj.blocks = updatedTranslation.blocks;
        resultObj.hero = updatedTranslation.hero;
        resultObj.seo = updatedTranslation.seo;
        resultObj.aiContext = updatedTranslation.aiContext;
        resultObj.activeLocale = validLocale;
        resultObj.translation = updatedTranslation;

        return resultObj;
    }

    /** True when no language version was ever published. Older published posts keep using createdAt. */
    async isFirstPublication(post) {
        if (!post || post.publishedAt || post.published) return false;
        return (await PostTranslation.countDocuments({
            postId: post._id,
            $or: [{ published: true }, { publishedAt: { $ne: null } }],
        })) === 0;
    }

    /** A version that is private again needs no separate draft: its waiting edits become the article. */
    async mergeDraftsOfPrivateVersions(postId) {
        for (const locale of postDrafts.LOCALES) {
            const draft = await postDrafts.getDraft(postId, locale);
            if (!draft) continue;
            const post = await Post.findById(postId).lean();
            const translation = await PostTranslation.findOne({ postId, locale }).lean();
            if (this.isLive(post, translation, locale)) continue;
            await this.updatePost(postId, draft.changes, locale);
            if (!post.published) await postDrafts.deletePublishedDraft(draft);
        }
    }

    async updateStatusPost(postId, published, locale = null) {
        const isPub = Boolean(published);
        const transSet = { published: isPub };
        let updatedPost;
        const scope = locale && ["en", "vi"].includes(locale) ? { postId, locale } : { postId };
        if (isPub) {
            if (await this.isFirstPublication(await Post.findById(postId).lean())) {
                await Post.findByIdAndUpdate(postId, { publishedAt: new Date() });
            }
            // Publishing again keeps the first date
            await PostTranslation.updateMany(
                { ...scope, publishedAt: null },
                { $set: { publishedAt: new Date() } }
            );
        }

        if (locale && ["en", "vi"].includes(locale)) {
            // Update specific translation status
            await PostTranslation.findOneAndUpdate(
                { postId, locale },
                { $set: transSet }
            );
            // Recompute aggregate Post.published
            const hasPublishedTranslation = await PostTranslation.countDocuments({
                postId,
                published: true,
            });
            updatedPost = await Post.findByIdAndUpdate(postId, {
                published: hasPublishedTranslation > 0,
            }, { returnDocument: "after" });
        } else {
            // Update all translations and parent Post
            await PostTranslation.updateMany(
                { postId },
                { $set: transSet }
            );
            updatedPost = await Post.findByIdAndUpdate(postId, {
                published: isPub,
            }, { returnDocument: "after" });
        }
        if (!isPub) {
            await this.mergeDraftsOfPrivateVersions(postId);
            // Someone wants it private, so a waiting request must not make it public again
            const locales = scope.locale ? [scope.locale] : postDrafts.LOCALES;
            await PostReview.deleteMany({
                _id: { $in: locales.map((item) => postDrafts.draftId(postId, item)) },
                status: "pending",
            });
        }
        memoryCache.invalidate('hot_posts_');
        memoryCache.invalidate('hot_posts_en');
        memoryCache.invalidate('hot_posts_vi');
        return updatedPost;
    }

    async getPostLikeById(userId) {
        if (!userId) return [];
        const likeRecords = await Like.find({ user: userId })
            .populate({
                path: "post",
                match: { published: true, del_flag: 0 },
                populate: [
                    { path: "author", select: PUBLIC_AUTHOR_SELECT },
                    { path: "category", select: "name slug" },
                    { path: "image", select: "url description" },
                ],
            })
            .lean();

        return (likeRecords || [])
            .filter(
                (entry) =>
                    entry &&
                    entry.post &&
                    entry.post.published === true &&
                    (entry.post.del_flag === 0 || entry.post.del_flag === undefined)
            )
            .map((entry) => ({
                ...entry,
                post: serializePublicPost(entry.post),
            }));
    }

    async getPostMarkedById(userId) {
        if (!userId) return [];
        const markedPost = await Post.find({
            marked: { $in: [userId] },
            published: true,
            del_flag: 0,
        })
            .sort({ createdAt: -1 })
            .populate('category', "name slug")
            .populate('author', PUBLIC_AUTHOR_SELECT)
            .populate('tags', 'name')
            .populate('image', 'url description');
        return serializePublicPostList(markedPost);
    }

    /** A Media document in `post.image` is shown before the hero, so it must go when the cover becomes another picture. */
    async isOtherCover(post, url) {
        if (!url || !post?.image) return false;
        const media = await Media.findById(post.image).select("url").lean();
        return media?.url !== url;
    }

    /** Makes an article public at once. Only an admin's approval may call this (`postReview.services.js`). */
    async publicPost(postId, publicInfo, locale = "en") {
        const validLocale = ["en", "vi"].includes(locale) ? locale : "en";
        try {
            const storedPost = await Post.findById(postId).lean();
            if (!storedPost) {
                throw new NotFoundException("Post not found");
            }
            // Check and compare against the article as it will be with its unpublished edits
            const draft = await postDrafts.getDraft(postId, validLocale);
            const changes = draft?.changes || {};
            const existingPost = changes.hero ? { ...storedPost, hero: changes.hero } : storedPost;

            const isDefaultLocale = validLocale === (existingPost.defaultLocale || "en");
            const storedTranslation = await PostTranslation.findOne({ postId, locale: validLocale }).lean();
            const existingTranslation = storedTranslation && { ...storedTranslation, ...changes };
            const source = existingTranslation || (isDefaultLocale ? { ...existingPost, ...changes } : null);
            if (!source) {
                throw new BadRequestException("Save this language version before publishing it");
            }
            const category = publicInfo.category !== undefined
                ? await this.resolveCategoryId(publicInfo.category)
                : changes.category !== undefined ? changes.category : existingPost.category;
            this.assertPublishable(source, category);

            if (publicInfo.series) {
                const series = await Series.findById(publicInfo.series);
                if (series) {
                    await Series.findByIdAndUpdate(series._id, {
                        $addToSet: { posts: postId }
                    });
                } else {
                    throw new NotFoundException("Series not found");
                }
            }

            // 1. Prepare translation updates
            const transUpdate = {
                published: true,
                // Updating a published article keeps its first date
                publishedAt: existingTranslation?.publishedAt || new Date(),
            };
            if (publicInfo.description !== undefined) {
                transUpdate.description = (publicInfo.description || "").trim();
            }
            if (publicInfo.background !== undefined) {
                transUpdate.background = publicInfo.background;
                transUpdate["hero.background"] = publicInfo.background;
            }
            if (publicInfo.seo !== undefined) {
                const normalizedSeo = normalizeSeoMetadata(publicInfo.seo, publicInfo.description);
                if (normalizedSeo !== undefined) transUpdate.seo = normalizedSeo;
            } else if (
                transUpdate.description !== undefined &&
                existingTranslation?.seo?.metaDescription &&
                transUpdate.description !== (existingTranslation.description || "")
            ) {
                // Search engines read seo.metaDescription first, so it must follow the description
                transUpdate.seo = {
                    ...existingTranslation.seo,
                    metaDescription: transUpdate.description.slice(0, 320),
                };
            }

            // 2. Prepare parent Post updates
            const postUpdateFields = {
                published: true,
                $addToSet: { availableLocales: validLocale },
            };
            // The parent holds the default language; other languages keep theirs in the translation
            if (publicInfo.description !== undefined && isDefaultLocale) {
                postUpdateFields.description = (publicInfo.description || "").trim();
            }
            if (publicInfo.category !== undefined) {
                postUpdateFields.category = category;
            }
            if (publicInfo.tags !== undefined) {
                postUpdateFields.tags = await this.resolveTagIds(publicInfo.tags);
            }
            if (publicInfo.background !== undefined) {
                postUpdateFields.background = publicInfo.background;
                postUpdateFields["hero.background"] = publicInfo.background;
            }
            if (transUpdate.seo !== undefined && isDefaultLocale) {
                postUpdateFields.seo = transUpdate.seo;
            }

            // Handle image updates across Media ObjectId, Media object, and validated URL string
            let coverUrl;
            if (publicInfo.image !== undefined) {
                if (!publicInfo.image) {
                    postUpdateFields.image = null;
                    coverUrl = "";
                } else if (typeof publicInfo.image === "object") {
                    if (publicInfo.image._id && mongoose.Types.ObjectId.isValid(publicInfo.image._id)) {
                        postUpdateFields.image = publicInfo.image._id;
                    }
                    if (publicInfo.image.url !== undefined) {
                        const urlCheck = validateSafeImageUrl(publicInfo.image.url);
                        if (!urlCheck.valid) {
                            throw new BadRequestException(`Invalid cover image URL: ${urlCheck.error}`);
                        }
                        coverUrl = urlCheck.value;
                    }
                } else if (mongoose.Types.ObjectId.isValid(publicInfo.image)) {
                    postUpdateFields.image = publicInfo.image;
                    const mediaDoc = await Media.findById(publicInfo.image);
                    if (mediaDoc && mediaDoc.url) {
                        coverUrl = mediaDoc.url;
                    }
                } else if (typeof publicInfo.image === "string") {
                    const urlCheck = validateSafeImageUrl(publicInfo.image);
                    if (!urlCheck.valid) {
                        throw new BadRequestException(`Invalid cover image URL: ${urlCheck.error}`);
                    }
                    coverUrl = urlCheck.value;
                }
            }
            if (coverUrl !== undefined) {
                const credit = pickCoverCredit(publicInfo.image);
                // A plain URL that is already the cover keeps its credit. A new cover never inherits the old one.
                const keepCredit = typeof publicInfo.image === "string" && existingPost.hero?.image?.src === coverUrl;
                for (const target of [postUpdateFields, transUpdate]) {
                    target["hero.image.src"] = coverUrl;
                    if (keepCredit) continue;
                    for (const field of ["author", "license", "attributionUrl"]) {
                        target[`hero.image.${field}`] = credit[field] || "";
                    }
                }
                if (postUpdateFields.image === undefined && await this.isOtherCover(existingPost, coverUrl)) {
                    postUpdateFields.image = null;
                }
            }

            if (await this.isFirstPublication(existingPost)) {
                postUpdateFields.publishedAt = new Date();
            }

            const { articleVersionService } = require("./articleVersion.services");
            if (draft && this.isLive(storedPost, storedTranslation, validLocale)) {
                // Articles published before updates were recorded may have live text that no version holds
                await articleVersionService.recordLiveText(postId, validLocale, "Text before an update");
            }

            // Everything is valid: the waiting edits become the article
            if (draft) await this.applyPostUpdate(postId, changes, validLocale);

            // Upsert PostTranslation (seed baseline fields only if translation didn't exist yet)
            await PostTranslation.findOneAndUpdate(
                { postId, locale: validLocale },
                {
                    $set: transUpdate,
                    $setOnInsert: {
                        postId,
                        locale: validLocale,
                        title: existingPost.title || "Untitled",
                        slug: existingPost.slug,
                        content: existingPost.content || "",
                        markdown: existingPost.markdown,
                        text: existingPost.text || "",
                        readtime: existingPost.readtime || 0,
                    },
                },
                { upsert: true, returnDocument: "after" }
            );

            // Update parent Post
            const updatedPost = await Post.findByIdAndUpdate(postId, postUpdateFields, { returnDocument: "after" });
            if (draft) await postDrafts.deletePublishedDraft(draft);

            // Ensure ArticleVersion 1.0 snapshot exists for newly published post
            await articleVersionService.ensureInitialVersion(updatedPost, validLocale);
            const changelog = draft?.restoredFrom ? `Rollback to version ${draft.restoredFrom}` : "Published update";
            await articleVersionService.recordLiveText(postId, validLocale, changelog).catch((error) => {
                // The article is already public: a missing history entry must not be reported as a failed publish
                console.error("Could not add the published text to the version history:", error);
            });

            memoryCache.invalidate('hot_posts_');
            memoryCache.invalidate(`hot_posts_${validLocale}`);
            return updatedPost;
        } catch (error) {
            if (error instanceof HttpException || (error && typeof error.status === "number" && error.status < 500)) {
                throw error;
            }
            console.error('Error publishing post:', error);
            throw new ServerException("Error publishing post");
        }
    }

    async markedPost(postId, userId) {

        const post = await Post.findById(postId);
        if (!post) {
            throw new NotFoundException("Post not found");
        }
        if (post.published === false) {
            throw new NotFoundException("Post not published");
        }
        if (post.marked.includes(userId)) {
            post.marked.pull(userId);
        } else {
            post.marked.push(userId);
        }
        await post.save();
        return post.marked.includes(userId);

    }

    calculateHotScore(post) {
        if (!post) return 0;
        const now = new Date();
        const createdAt = post.createdAt ? new Date(post.createdAt) : now;
        const postAge = Math.max(0, (now - createdAt) / (1000 * 60 * 60)); // age in hours

        const likesCount = Array.isArray(post.likes) ? post.likes.length : (typeof post.likes === 'number' ? post.likes : 0);
        const commentsCount = Array.isArray(post.comments) ? post.comments.length : (typeof post.comments === 'number' ? post.comments : 0);
        const views = typeof post.views === 'number' ? post.views : 0;

        // Hot score formula with gravity decay
        const score = (likesCount * 3 + commentsCount * 2.5 + views * 0.1) / Math.pow(postAge + 2, 0.8);
        return Math.round(score * 10000) / 10000;
    };

    /**
     * Optimized Hot Posts query using MongoDB Aggregation Pipeline, Late Lookup,
     * Field Projection, Smart Fallback window, and In-Memory TTL Caching.
     */
    async fetchHotPosts({ period = 'week', limit = 10, page = 1, fallbackIfFew = true, locale = 'en' } = {}) {
        try {
            const validLocale = ["en", "vi"].includes(locale) ? locale : "en";
            const allowedPostIds = await this.getPublishedPostIdsForLocale(validLocale);
            const limitNum = Math.max(1, parseInt(limit) || 10);
            const pageNum = Math.max(1, parseInt(page) || 1);
            const cacheKey = `hot_posts_${period}_${limitNum}_${pageNum}_${validLocale}`;

            const cached = memoryCache.get(cacheKey);
            if (cached) {
                return cached;
            }

            const now = new Date();
            let startDate;
            if (period === 'today' || period === 'day') {
                startDate = new Date(now.getFullYear(), now.getMonth(), now.getDate());
            } else if (period === 'month') {
                startDate = new Date();
                startDate.setDate(startDate.getDate() - 30);
            } else { // default: 'week'
                startDate = new Date();
                startDate.setDate(startDate.getDate() - 7);
            }

            const buildPipeline = (fromStartDate) => {
                const skip = (pageNum - 1) * limitNum;
                return [
                    {
                        $match: {
                            _id: { $in: allowedPostIds },
                            published: true,
                            del_flag: 0,
                            createdAt: { $gte: fromStartDate, $lte: now }
                        }
                    },
                    {
                        $addFields: {
                            likesCount: { $size: { $ifNull: ['$likes', []] } },
                            commentsCount: { $size: { $ifNull: ['$comments', []] } },
                            viewsCount: { $ifNull: ['$views', 0] },
                            ageInHours: {
                                $max: [
                                    0,
                                    {
                                        $divide: [
                                            { $subtract: [now, '$createdAt'] },
                                            3600000 // 1000 * 60 * 60
                                        ]
                                    }
                                ]
                            },
                            calculatedReadtime: {
                                $cond: [
                                    { $gt: [{ $ifNull: ['$readtime', 0] }, 0] },
                                    '$readtime',
                                    {
                                        $max: [
                                            1,
                                            {
                                                $ceil: {
                                                    $divide: [
                                                        { $strLenCP: { $ifNull: ['$text', ''] } },
                                                        1000
                                                    ]
                                                }
                                            }
                                        ]
                                    }
                                ]
                            }
                        }
                    },
                    {
                        $addFields: {
                            hotScore: {
                                $round: [
                                    {
                                        $divide: [
                                            {
                                                $add: [
                                                    { $multiply: ['$likesCount', 3] },
                                                    { $multiply: ['$commentsCount', 2.5] },
                                                    { $multiply: ['$viewsCount', 0.1] }
                                                ]
                                            },
                                            { $pow: [{ $add: ['$ageInHours', 2] }, 0.8] }
                                        ]
                                    },
                                    4
                                ]
                            }
                        }
                    },
                    {
                        $sort: {
                            hotScore: -1,
                            createdAt: -1
                        }
                    },
                    {
                        $facet: {
                            metadata: [{ $count: 'total' }],
                            items: [
                                { $skip: skip },
                                { $limit: limitNum },
                                {
                                    $lookup: {
                                        from: 'users',
                                        localField: 'author',
                                        foreignField: '_id',
                                        as: 'author',
                                        pipeline: [{ $project: { name: 1, username: 1, avatar: 1 } }]
                                    }
                                },
                                {
                                    $lookup: {
                                        from: 'categories',
                                        localField: 'category',
                                        foreignField: '_id',
                                        as: 'category',
                                        pipeline: [{ $project: { name: 1, slug: 1 } }]
                                    }
                                },
                                {
                                    $lookup: {
                                        from: 'tags',
                                        localField: 'tags',
                                        foreignField: '_id',
                                        as: 'tags',
                                        pipeline: [{ $project: { name: 1, slug: 1 } }]
                                    }
                                },
                                {
                                    $lookup: {
                                        from: 'media',
                                        localField: 'image',
                                        foreignField: '_id',
                                        as: 'image',
                                        pipeline: [{ $project: { url: 1, description: 1 } }]
                                    }
                                },
                                {
                                    $unwind: { path: '$author', preserveNullAndEmptyArrays: true }
                                },
                                {
                                    $unwind: { path: '$category', preserveNullAndEmptyArrays: true }
                                },
                                {
                                    $unwind: { path: '$image', preserveNullAndEmptyArrays: true }
                                },
                                {
                                    $project: {
                                        _id: 1,
                                        title: 1,
                                        slug: 1,
                                        description: 1,
                                        readtime: '$calculatedReadtime',
                                        text: {
                                            $ifNull: [
                                                '$description',
                                                { $substrCP: [{ $ifNull: ['$text', ''] }, 0, 250] }
                                            ]
                                        },
                                        published: 1,
                                        views: 1,
                                        likes: 1,
                                        comments: 1,
                                        author: 1,
                                        category: 1,
                                        tags: 1,
                                        image: 1,
                                        hotScore: 1,
                                        createdAt: 1,
                                        updatedAt: 1
                                    }
                                }
                            ]
                        }
                    }
                ];
            };

            let [aggregateResult] = await Post.aggregate(buildPipeline(startDate));
            let total = aggregateResult?.metadata[0]?.total || 0;
            let posts = aggregateResult?.items || [];

            // Fallback: If 'week' window has fewer than limitNum posts, expand to 30 days
            if (fallbackIfFew && period === 'week' && posts.length < limitNum) {
                const thirtyDaysAgo = new Date();
                thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
                const [fallbackResult] = await Post.aggregate(buildPipeline(thirtyDaysAgo));
                const fallbackTotal = fallbackResult?.metadata[0]?.total || 0;
                const fallbackPosts = fallbackResult?.items || [];
                if (fallbackPosts.length > posts.length) {
                    posts = fallbackPosts;
                    total = fallbackTotal;
                }
            }

            const localizedPosts = serializePublicPostList(
                await this.overlayTranslations(posts, validLocale)
            );
            const totalPages = Math.ceil(total / limitNum) || 1;
            const result = {
                posts: localizedPosts,
                totalPosts: total,
                totalPages,
                currentPage: pageNum,
                hasNext: pageNum < totalPages,
                hasPrev: pageNum > 1,
            };

            // Cache for 3 minutes
            memoryCache.set(cacheKey, result, 180000);
            return result;
        } catch (error) {
            console.error(`Error fetching hot posts (${period}):`, error);
            throw new ServerException(error.message || 'Error fetching hot posts');
        }
    }

    async getHotPostsToday(limit, page, locale = 'en') {
        return this.fetchHotPosts({ period: 'today', limit, page, fallbackIfFew: false, locale });
    }

    async getHotPostsThisWeek(limit, page, locale = 'en') {
        return this.fetchHotPosts({ period: 'week', limit, page, fallbackIfFew: true, locale });
    }

    async getHotPostsAggregation(req, res) {
        try {
            const { period = 'week', limit = 10, page = 1 } = req.query;
            const result = await this.fetchHotPosts({ period, limit, page });
            return res.json({
                success: true,
                data: result.posts,
                pagination: {
                    currentPage: result.currentPage,
                    totalPosts: result.totalPosts,
                    totalPages: result.totalPages,
                    hasNext: result.hasNext,
                    hasPrev: result.hasPrev
                }
            });
        } catch (error) {
            console.error('Error in getHotPostsAggregation:', error);
            return res.status(500).json({
                success: false,
                message: 'Error fetching hot posts',
                error: error.message
            });
        }
    };

    getRecentlyDataByFeatures = async (features, locale = "en") => {
        try {
            const validLocale = ["en", "vi"].includes(locale) ? locale : "en";
            const allowedPostIds = await this.getPublishedPostIdsForLocale(validLocale);

            if (features === 'all' || !features) {
                const posts = await Post.find({ _id: { $in: allowedPostIds }, del_flag: 0, published: true })
                    .sort(NEWEST_PUBLISHED_FIRST)
                    .limit(8)
                    .populate('category', "name slug")
                    .populate('author', PUBLIC_AUTHOR_SELECT)
                    .populate('tags', 'name')
                    .populate('image', 'url description');
                const localizedPosts = await this.overlayTranslations(posts, validLocale);
                return { posts: serializePublicPostList(localizedPosts) };
            }
            const category = await Category.findOne({ slug: features });
            const posts = await Post.find({
                _id: { $in: allowedPostIds },
                del_flag: 0,
                published: true,
                category: category ? category._id : null
            })
                .sort(NEWEST_PUBLISHED_FIRST)
                .limit(8)
                .populate('category', "name slug")
                .populate('author', PUBLIC_AUTHOR_SELECT)
                .populate('tags', 'name')
                .populate('image', 'url description');

            const localizedPosts = await this.overlayTranslations(posts, validLocale);
            return { posts: serializePublicPostList(localizedPosts) };
        } catch (error) {
            console.log('error', error);
            throw new ServerException("error");
        }
    }

    getAllPosts = async (limit, page, locale = "en") => {
        try {
            const validLocale = ["en", "vi"].includes(locale) ? locale : "en";
            const allowedPostIds = await this.getPublishedPostIdsForLocale(validLocale);

            const query = {
                _id: { $in: allowedPostIds },
                del_flag: 0,
                published: true
            };

            const posts = await Post.find(query)
                .sort(NEWEST_PUBLISHED_FIRST)
                .skip((page - 1) * limit)
                .limit(parseInt(limit))
                .populate('category', "name slug")
                .populate('author', PUBLIC_AUTHOR_SELECT)
                .populate('tags', 'name')
                .populate('image', 'url description');

            const totalPosts = await Post.countDocuments(query);
            const localizedPosts = await this.overlayTranslations(posts, validLocale);

            return {
                posts: serializePublicPostList(localizedPosts),
                countData: totalPosts
            };
        } catch (error) {
            console.log('error', error);
            throw new ServerException("error");
        }
    };

    getAllPostLikeByUser = async (userId, page) => {
        try {

            const likePosts = await Post.find({ likes: { $in: [userId] }, del_flag: 0, published: true })
                .sort({ createdAt: -1 })
                .skip((page - 1) * 10)
                .limit(10)
                .populate('category', "name slug")
                .populate('author', PUBLIC_AUTHOR_SELECT)
                .populate('tags', 'name')
                .populate('image', 'url description');

            const serialized = serializePublicPostList(likePosts);
            return {
                posts: serialized,
                likePosts: serialized,
            };
        } catch (error) {
            console.log('error', error);
            throw new ServerException("error");
        }
    };

    getTop10IdeasOfMonth = async (locale = "en") => {
        try {
            const validLocale = ["en", "vi"].includes(locale) ? locale : "en";
            const allowedPostIds = await this.getPublishedPostIdsForLocale(validLocale);
            const now = new Date();

            // Start of current calendar month
            const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);

            const buildPipeline = (startDate) => [
                {
                    $match: {
                        _id: { $in: allowedPostIds },
                        published: true,
                        del_flag: 0,
                        createdAt: { $gte: startDate, $lte: now }
                    }
                },
                {
                    $addFields: {
                        likesCount: { $size: '$likes' },
                        commentsCount: { $size: '$comments' },
                        engagementScore: {
                            $add: [
                                { $multiply: [{ $size: '$likes' }, 3] },
                                { $multiply: [{ $size: '$comments' }, 2] },
                                { $multiply: ['$views', 0.1] }
                            ]
                        }
                    }
                },
                { $sort: { engagementScore: -1 } },
                { $limit: 10 },
                {
                    $lookup: {
                        from: 'users',
                        localField: 'author',
                        foreignField: '_id',
                        as: 'author',
                        pipeline: [{ $project: { name: 1, username: 1, avatar: 1 } }]
                    }
                },
                {
                    $lookup: {
                        from: 'categories',
                        localField: 'category',
                        foreignField: '_id',
                        as: 'category',
                        pipeline: [{ $project: { name: 1, slug: 1 } }]
                    }
                },
                {
                    $lookup: {
                        from: 'tags',
                        localField: 'tags',
                        foreignField: '_id',
                        as: 'tags',
                        pipeline: [{ $project: { name: 1, slug: 1 } }]
                    }
                },
                {
                    $lookup: {
                        from: 'media',
                        localField: 'image',
                        foreignField: '_id',
                        as: 'image',
                        pipeline: [{ $project: { url: 1, description: 1 } }]
                    }
                },
                {
                    $unwind: { path: '$author', preserveNullAndEmptyArrays: true }
                },
                {
                    $unwind: { path: '$category', preserveNullAndEmptyArrays: true }
                },
                {
                    $unwind: { path: '$image', preserveNullAndEmptyArrays: true }
                }
            ];

            // Try current month first
            let posts = await Post.aggregate(buildPipeline(startOfMonth));

            // Fallback: rolling 30-day window if current month has < 10 results
            if (posts.length < 10) {
                const thirtyDaysAgo = new Date();
                thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
                posts = await Post.aggregate(buildPipeline(thirtyDaysAgo));
            }

            // Calculate max score for relative progress bars
            const maxScore = posts.length > 0 ? posts[0].engagementScore : 1;
            const localizedPosts = serializePublicPostList(
                await this.overlayTranslations(posts, validLocale)
            );

            return {
                posts: localizedPosts.map((p, idx) => ({
                    ...p,
                    rank: idx + 1,
                    relativeScore: maxScore > 0 ? Math.round((p.engagementScore / maxScore) * 100) : 0,
                })),
                period: {
                    month: now.getMonth() + 1,
                    year: now.getFullYear(),
                    label: now.toLocaleString('en-US', { month: 'long', year: 'numeric' })
                }
            };
        } catch (error) {
            console.error('Error fetching top10 ideas:', error);
            throw new ServerException('Error fetching top 10 ideas of the month');
        }
    };

    // Aggregate all discovery sidebar data in one call
    getDiscoverySidebar = async (locale = "en") => {
        try {
            const validLocale = ["en", "vi"].includes(locale) ? locale : "en";
            const allowedPostIds = await this.getPublishedPostIdsForLocale(validLocale);
            const sevenDaysAgo = new Date();
            sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);

            const [trendingRaw, latestPostsRaw, popularSeries, featuredCourses] = await Promise.all([
                // 🔥 Trending: hottest posts from last 7 days, sorted by likes+comments
                Post.find({
                    _id: { $in: allowedPostIds },
                    published: true,
                    del_flag: 0,
                    createdAt: { $gte: sevenDaysAgo }
                })
                    .sort({ likes: -1, createdAt: -1 })
                    .limit(5)
                    .populate('author', 'name username avatar')
                    .populate('image', 'url')
                    .select('title slug author image hero background readtime createdAt publishedAt')
                    .lean(),

                // 📚 Latest Posts: most recently published
                Post.find({
                    _id: { $in: allowedPostIds },
                    published: true,
                    del_flag: 0
                })
                    .sort(NEWEST_PUBLISHED_FIRST)
                    .limit(5)
                    .populate('author', 'name username avatar')
                    .populate('image', 'url')
                    .select('title slug author image hero background readtime createdAt publishedAt')
                    .lean(),

                // 🏆 Popular Series: hot series
                Series.find({ del_flag: 0 })
                    .sort({ updatedAt: -1 })
                    .limit(4)
                    .populate('user', 'name username avatar')
                    .populate('image', 'url')
                    .select('title slug user image description')
                    .lean(),

                // 🎓 Courses: most recent published courses
                Course.find({ del_flag: 0 })
                    .sort({ createdAt: -1 })
                    .limit(4)
                    .populate('instructor', 'name username avatar')
                    .populate('thumbnail', 'url')
                    .select('title slug instructor thumbnail price averageRating ratingCount description')
                    .lean(),
            ]);

            const [trending, latestPosts] = await Promise.all([
                this.overlayTranslations(trendingRaw, validLocale),
                this.overlayTranslations(latestPostsRaw, validLocale),
            ]);

            return {
                trending: serializePublicPostList(trending),
                latestPosts: serializePublicPostList(latestPosts),
                popularSeries,
                featuredCourses,
            };
        } catch (error) {
            console.error('Error fetching discovery sidebar:', error);
            throw new ServerException('Error fetching discovery sidebar data');
        }
    };

    /**
     * Locale-aware search for posts.
     * Searches PostTranslation strictly for the target locale with regex on title/description,
     * then links back to parent post.
     * Prevents cross-language leakage and draft leakage (published: true enforced).
     */
    async searchPosts(query, locale = "en", limit = 10, page = 1) {
        try {
            const validLocale = ["en", "vi"].includes(locale) ? locale : "en";
            const limitNum = Math.max(1, parseInt(limit) || 10);
            const pageNum = Math.max(1, parseInt(page) || 1);
            if (!query || !query.trim()) {
                return { posts: [], totalPosts: 0, currentPage: pageNum, totalPages: 0 };
            }

            const cleanQuery = query.trim();
            const escapeRegex = (s) => s.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&');
            const regex = new RegExp(escapeRegex(cleanQuery), "i");

            // Search published translations strictly for the target locale
            const matchingTranslations = await PostTranslation.find({
                locale: validLocale,
                published: true,
                $or: [{ title: regex }, { description: regex }]
            })
                .sort({ createdAt: -1 })
                .skip((pageNum - 1) * limitNum)
                .limit(limitNum)
                .lean();

            const totalTrans = await PostTranslation.countDocuments({
                locale: validLocale,
                published: true,
                $or: [{ title: regex }, { description: regex }]
            });

            const postIds = matchingTranslations.map(t => t.postId);
            const parentPosts = await Post.find({
                _id: { $in: postIds },
                del_flag: 0,
                published: true
            })
                .populate('category', 'name slug')
                .populate('author', PUBLIC_AUTHOR_SELECT)
                .populate('tags', 'name')
                .populate('image', 'url description')
                .lean();

            const parentMap = new Map(parentPosts.map(p => [p._id.toString(), p]));
            const posts = serializePublicPostList(
                matchingTranslations
                    .map(trans => {
                        const parent = parentMap.get(trans.postId.toString());
                        if (!parent) return null;
                        return {
                            ...parent,
                            title: trans.title || parent.title,
                            description: trans.description || parent.description,
                            slug: trans.slug || parent.slug,
                            readtime: trans.readtime || parent.readtime,
                            locale: validLocale
                        };
                    })
                    .filter(Boolean)
            );

            const totalPages = Math.ceil(totalTrans / limitNum) || 1;
            return {
                posts,
                totalPosts: totalTrans,
                currentPage: pageNum,
                totalPages
            };
        } catch (error) {
            console.error('Error in searchPosts:', error);
            throw new ServerException("Error searching posts");
        }
    }

    deletePost = async (postId) => {
        const post = await Post.findByIdAndUpdate(postId, { del_flag: 1 }, { returnDocument: "after" });
        if (!post) throw new NotFoundException("Post not found");
        memoryCache.invalidate('hot_posts_');
        return { success: true };
    };

    restorePost = async (postId) => {
        const post = await Post.findByIdAndUpdate(postId, { del_flag: 0 }, { returnDocument: "after" });
        if (!post) throw new NotFoundException("Post not found");
        memoryCache.invalidate('hot_posts_');
        return { success: true };
    };

    deletePostForever = async (postId) => {
        const post = await Post.findById(postId);
        if (!post) throw new NotFoundException("Post not found");

        const deletePromises = [
            Post.findByIdAndDelete(postId),
            Like.deleteMany({ post: postId }),
            PostTranslation.deleteMany({ postId: postId }),
            postDrafts.deleteDrafts([postId]),
            PostReview.deleteMany({ postId }),
        ];

        if (Comment) deletePromises.push(Comment.deleteMany({ post: postId }));
        if (ArticleVersion) deletePromises.push(ArticleVersion.deleteMany({ articleId: postId }));
        if (CollectionItem) deletePromises.push(CollectionItem.deleteMany({ itemType: "post", itemId: postId }));

        await Promise.all(deletePromises);
        memoryCache.invalidate('hot_posts_');
        return { success: true };
    };

    cleanTrash = async () => {
        const trashedPosts = await Post.find({ del_flag: 1 }).select('_id').lean();
        if (!trashedPosts.length) return { success: true, deleted: 0 };

        const postIds = trashedPosts.map(p => p._id);

        const deletePromises = [
            Post.deleteMany({ _id: { $in: postIds } }),
            Like.deleteMany({ post: { $in: postIds } }),
            PostTranslation.deleteMany({ postId: { $in: postIds } }),
            postDrafts.deleteDrafts(postIds),
            PostReview.deleteMany({ postId: { $in: postIds } }),
        ];

        if (Comment) deletePromises.push(Comment.deleteMany({ post: { $in: postIds } }));
        if (ArticleVersion) deletePromises.push(ArticleVersion.deleteMany({ articleId: { $in: postIds } }));
        if (CollectionItem) deletePromises.push(CollectionItem.deleteMany({ itemType: "post", itemId: { $in: postIds } }));

        await Promise.all(deletePromises);
        memoryCache.invalidate('hot_posts_');
        return { success: true, deleted: postIds.length };
    };
};

module.exports = new PostService();
