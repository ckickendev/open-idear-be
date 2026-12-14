const mongoose = require("mongoose");
const { Post, PostTranslation, ArticleVersion, User } = require("../models");
const {
  NotFoundException,
  ForbiddenException,
  BadRequestException,
} = require("../exceptions");
const { isAdminUser } = require("../middlewares/auth.middleware");
const {
  PUBLIC_AUTHOR_SELECT,
  stripHtmlToPlainText,
  calculateReadTime,
  sanitizeRichContentIfHtml,
} = require("../utils/articleContract");

const VERSION_AUTHOR_SELECT = `${PUBLIC_AUTHOR_SELECT} role`;

// =============================================================================
//  ARTICLE VERSION SERVICE
//  services/articleVersion.services.js
//
//  Design Decisions:
//  - Implements immutable versioning for articles (posts).
//  - Every publish or rollback creates an append-only snapshot in `articleVersion`.
//  - The `post` document always points to `currentVersionId` and `latestVersion`.
//  - Automatically increments semantic version numbers (1.0 -> 1.1 -> 1.2; or 2.0 on major).
//  - Ensures rollback creates a NEW version with target version's content,
//    strictly preventing history mutation.
//  - Provides lazy initialization for existing posts that were created prior to Sprint 1.
// =============================================================================

class ArticleVersionService {
  /**
   * Calculates the next version string based on current latest version.
   * e.g. "1.0" -> "1.1", "1.9" -> "1.10", major "1.3" -> "2.0".
   *
   * @param {string} currentLatest - The current latest version string.
   * @param {boolean} isMajor - Whether to increment major version.
   * @returns {string} The next version string.
   */
  calculateNextVersion(currentLatest = "1.0", isMajor = false) {
    if (!currentLatest || typeof currentLatest !== "string") {
      return "1.0";
    }

    const parts = currentLatest.trim().split(".");
    let major = parseInt(parts[0], 10) || 1;
    let minor = parseInt(parts[1], 10) || 0;

    if (isMajor) {
      return `${major + 1}.0`;
    }

    return `${major}.${minor + 1}`;
  }

  /**
   * Finds post by slug or by ObjectId string.
   * When `publicOnly === true`, enforces `{ published: true, del_flag: 0 }` at the database query level
   * and verifies that any matched or active translation is published.
   *
   * @param {string} slugOrId
   * @param {{ publicOnly?: boolean }} [options]
   * @returns {Promise<any>}
   */
  async findPostBySlugOrId(slugOrId, options = {}) {
    if (!slugOrId) return null;
    const publicOnly = Boolean(options.publicOnly);
    const trimmed = String(slugOrId).trim();
    const normalizedSlug = trimmed.toLowerCase();
    const isHexObjectId =
      mongoose.Types.ObjectId.isValid(trimmed) && /^[0-9a-fA-F]{24}$/.test(trimmed);

    if (publicOnly) {
      let post = null;
      if (isHexObjectId) {
        post = await Post.findOne({
          _id: trimmed,
          published: true,
          del_flag: 0,
        }).populate("author", VERSION_AUTHOR_SELECT);
      }

      if (!post && PostTranslation && typeof PostTranslation.findOne === "function") {
        const publishedTrans = await PostTranslation.findOne({
          slug: normalizedSlug,
          published: true,
        }).lean();
        if (publishedTrans?.postId) {
          post = await Post.findOne({
            _id: publishedTrans.postId,
            published: true,
            del_flag: 0,
          }).populate("author", VERSION_AUTHOR_SELECT);
        }
      }

      if (!post) {
        const candidate = await Post.findOne({
          slug: normalizedSlug,
          published: true,
          del_flag: 0,
        }).populate("author", VERSION_AUTHOR_SELECT);
        if (candidate) {
          if (PostTranslation && typeof PostTranslation.countDocuments === "function") {
            const totalTrans = await PostTranslation.countDocuments({ postId: candidate._id });
            if (totalTrans > 0) {
              const matchingPublishedSlug = await PostTranslation.findOne({
                postId: candidate._id,
                slug: normalizedSlug,
                published: true,
              }).lean();
              if (matchingPublishedSlug) {
                post = candidate;
              }
            } else {
              post = candidate;
            }
          } else {
            post = candidate;
          }
        }
      }

      if (
        post &&
        isHexObjectId &&
        PostTranslation &&
        typeof PostTranslation.countDocuments === "function"
      ) {
        const totalTrans = await PostTranslation.countDocuments({ postId: post._id });
        if (totalTrans > 0) {
          const pubTrans = await PostTranslation.countDocuments({
            postId: post._id,
            published: true,
          });
          if (pubTrans === 0) {
            return null;
          }
        }
      }

      return post;
    }

    let post = null;
    if (isHexObjectId) {
      post = await Post.findById(trimmed).populate("author", VERSION_AUTHOR_SELECT);
    }

    if (!post) {
      post = await Post.findOne({ slug: normalizedSlug }).populate(
        "author",
        VERSION_AUTHOR_SELECT
      );
    }

    if (!post && PostTranslation && typeof PostTranslation.findOne === "function") {
      const anyTrans = await PostTranslation.findOne({ slug: normalizedSlug }).lean();
      if (anyTrans?.postId) {
        post = await Post.findById(anyTrans.postId).populate(
          "author",
          VERSION_AUTHOR_SELECT
        );
      }
    }

    return post;
  }

  /**
   * Returns true if viewer is the post owner or a verified admin.
   * @param {any} post
   * @param {{ _id?: any, role?: number | string } | null} viewer
   * @returns {boolean}
   */
  canViewerModifyArticle(post, viewer) {
    if (!viewer?._id) return false;
    const authorId = post?.author?._id
      ? post.author._id.toString()
      : post?.author
      ? post.author.toString()
      : "";
    const actingId = viewer._id.toString();
    const isOwner = Boolean(actingId && authorId && authorId === actingId);
    const isAdmin = isAdminUser(viewer);
    return isOwner || isAdmin;
  }

  /**
   * Resolves post for read endpoints (`getVersionHistory`, `getVersionContent`) enforcing:
   * - Unauthenticated viewers: `{ published: true, del_flag: 0 }` at DB query level (404 otherwise), no DB writes.
   * - Authenticated viewers: drafts/deleted posts require owner or admin authorization (403 otherwise).
   *
   * @param {string} slugOrId
   * @param {{ viewer?: any, enforceVisibility?: boolean }} [options]
   * @returns {Promise<{ post: any, isPublicViewer: boolean }>}
   */
  async resolveAuthorizedPostForRead(slugOrId, options = {}) {
    if (!options.enforceVisibility) {
      const post = await this.findPostBySlugOrId(slugOrId, { publicOnly: false });
      if (!post) {
        throw new NotFoundException(`Article "${slugOrId}" not found`);
      }
      return { post, isPublicViewer: false };
    }

    const viewer = options.viewer || null;
    if (!viewer?._id) {
      const post = await this.findPostBySlugOrId(slugOrId, { publicOnly: true });
      if (!post) {
        throw new NotFoundException(`Article "${slugOrId}" not found`);
      }
      return { post, isPublicViewer: true };
    }

    const post = await this.findPostBySlugOrId(slugOrId, { publicOnly: false });
    if (!post) {
      throw new NotFoundException(`Article "${slugOrId}" not found`);
    }

    const isOwnerOrAdmin = this.canViewerModifyArticle(post, viewer);
    const isPubliclyVisible =
      Boolean(post.published) && (post.del_flag === 0 || post.del_flag === undefined);

    if (!isPubliclyVisible && !isOwnerOrAdmin) {
      throw new ForbiddenException(
        "Access denied. Draft or deleted article versions are restricted to the author or an admin."
      );
    }

    // If a non-owner authenticated user requested an unpublished localized slug on a partially published post, deny access
    if (!isOwnerOrAdmin && PostTranslation && typeof PostTranslation.findOne === "function") {
      const trimmed = String(slugOrId || "").trim();
      const isHexObjectId =
        mongoose.Types.ObjectId.isValid(trimmed) && /^[0-9a-fA-F]{24}$/.test(trimmed);
      if (!isHexObjectId) {
        const slugTrans = await PostTranslation.findOne({
          postId: post._id,
          slug: trimmed.toLowerCase(),
        }).lean();
        if (slugTrans && !slugTrans.published) {
          throw new ForbiddenException(
            "Access denied. Draft translation versions are restricted to the author or an admin."
          );
        }
      }
    }

    return { post, isPublicViewer: !isOwnerOrAdmin };
  }

  /**
   * Verifies that the acting user is the article author or a verified admin.
   * @param {any} post
   * @param {string} userId
   * @param {{ userRole?: number | string }} [options]
   */
  assertCanModifyArticle(post, userId, options = {}) {
    const authorId = post?.author?._id
      ? post.author._id.toString()
      : post?.author
      ? post.author.toString()
      : "";
    const actingId = userId ? userId.toString() : "";
    const isOwner = Boolean(actingId && authorId && authorId === actingId);
    const isAdmin = isAdminUser({ role: options.userRole });
    if (!isOwner && !isAdmin) {
      throw new ForbiddenException(
        "Access denied. Only the article owner or an admin can manage versions."
      );
    }
  }

  /**
   * Computes highest semantic version currently recorded for an articleId.
   * @param {any} articleId
   * @param {string} [fallback]
   * @returns {Promise<string>}
   */
  async resolveLatestVersionString(articleId, fallback = "1.0") {
    const latest = await ArticleVersion.findOne({ articleId })
      .sort({ createdAt: -1 })
      .select("version")
      .lean();
    return latest?.version || fallback || "1.0";
  }

  /**
   * Resolves canonical locale and syncs an existing PostTranslation without auto-creating
   * unrequested locale records and without altering publication status.
   * @param {any} post
   * @param {string | null} requestedLocale
   * @param {Record<string, any>} translationSet
   */
  async syncExistingTranslation(post, requestedLocale, translationSet) {
    const targetLocale = ["en", "vi"].includes(requestedLocale)
      ? requestedLocale
      : post.defaultLocale || "en";

    if (!PostTranslation || typeof PostTranslation.findOneAndUpdate !== "function") {
      return null;
    }

    return await PostTranslation.findOneAndUpdate(
      { postId: post._id, locale: targetLocale },
      { $set: translationSet },
      { returnDocument: "after" }
    );
  }

  /**
   * Lazy initializes version 1.0 for a post if it doesn't have an active version.
   * Ensures seamless backward compatibility for existing posts.
   *
   * @param {any} post - The Mongoose post document.
   * @param {string | null} [locale] - Active locale hint.
   * @returns {Promise<any>} The initialized or existing version document.
   */
  async ensureInitialVersion(post, locale = null) {
    if (!post) return null;

    // If currentVersionId exists and points to a real document, return it
    if (post.currentVersionId) {
      const existingVersion = await ArticleVersion.findById(post.currentVersionId);
      if (existingVersion) {
        return existingVersion;
      }
    }

    // Check if any version already exists for this articleId
    const firstVersion = await ArticleVersion.findOne({
      articleId: post._id,
      version: "1.0",
    });

    if (firstVersion) {
      if (!post.currentVersionId || post.currentVersionId.toString() !== firstVersion._id.toString()) {
        post.currentVersionId = firstVersion._id;
        post.latestVersion = firstVersion.version || "1.0";
        await post.save();
      }
      return firstVersion;
    }

    // Prefer active translation baseline if populated (never use plain text as markdown!)
    const targetLocale = ["en", "vi"].includes(locale)
      ? locale
      : post.defaultLocale || "en";
    let baselineTrans = null;
    if (PostTranslation && typeof PostTranslation.findOne === "function") {
      baselineTrans = await PostTranslation.findOne({
        postId: post._id,
        locale: targetLocale,
      }).lean();
    }

    const authorId = post.author?._id || post.author;
    const initialHtml = sanitizeRichContentIfHtml(baselineTrans?.content ?? post.content ?? "");
    const initialMarkdown = baselineTrans?.markdown ?? post.markdown ?? "";
    const initialBlocks = baselineTrans?.blocks ?? post.blocks ?? undefined;

    let initialVersion;
    try {
      initialVersion = await ArticleVersion.create({
        articleId: post._id,
        version: "1.0",
        markdown: initialMarkdown,
        html: initialHtml,
        blocks: initialBlocks,
        changelog: "Initial version",
        createdBy: authorId,
        source: "manual",
        createdAt: post.createdAt || new Date(),
      });
    } catch (err) {
      if (err && err.code === 11000) {
        initialVersion = await ArticleVersion.findOne({
          articleId: post._id,
          version: "1.0",
        });
      }
      if (!initialVersion) throw err;
    }

    post.currentVersionId = initialVersion._id;
    post.latestVersion = initialVersion.version || "1.0";
    await post.save();

    await this.syncExistingTranslation(post, targetLocale, {
      currentVersionId: initialVersion._id,
    }).catch(() => {});

    return initialVersion;
  }

  /**
   * GET /articles/:slug/history
   * Retrieves full version timeline for an article.
   *
   * @param {string} slugOrId
   * @param {{ viewer?: any, enforceVisibility?: boolean }} [options]
   * @returns {Promise<object>}
   */
  async getVersionHistory(slugOrId, options = {}) {
    const { post, isPublicViewer } = await this.resolveAuthorizedPostForRead(slugOrId, options);

    // Only write lazy initial version for authorized owner/admin or internal calls; never mutate DB on public GET
    if (!isPublicViewer) {
      await this.ensureInitialVersion(post);
    }

    const versions = await ArticleVersion.find({ articleId: post._id })
      .sort({ createdAt: -1 })
      .populate("createdBy", PUBLIC_AUTHOR_SELECT);

    const currentVersionNumber = post.latestVersion || "1.0";

    const history =
      versions.length > 0
        ? versions.map((v) => ({
            id: v._id.toString(),
            version: v.version,
            changelog: v.changelog || "",
            source: v.source,
            createdAt: v.createdAt,
            author: {
              id: v.createdBy?._id?.toString() || "",
              username: v.createdBy?.username || "Anonymous",
              name: v.createdBy?.name || "",
              avatar: v.createdBy?.avatar || v.createdBy?.avatarUrl || "",
            },
            isCurrent: v.version === currentVersionNumber,
          }))
        : [
            {
              id: post._id.toString(),
              version: "1.0",
              changelog: "Initial version",
              source: "manual",
              createdAt: post.createdAt || new Date(),
              author: {
                id: post.author?._id?.toString() || post.author?.toString() || "",
                username: post.author?.username || "Anonymous",
                name: post.author?.name || "",
                avatar: post.author?.avatar || post.author?.avatarUrl || "",
              },
              isCurrent: true,
            },
          ];

    return {
      article: {
        id: post._id.toString(),
        title: post.title,
        slug: post.slug,
        latestVersion: currentVersionNumber,
        published: post.published,
      },
      history,
    };
  }

  /**
   * GET /articles/:slug/version/:version
   * Retrieves full content of a specific historical version.
   *
   * @param {string} slugOrId
   * @param {string} versionNumber
   * @param {{ viewer?: any, enforceVisibility?: boolean }} [options]
   * @returns {Promise<object>}
   */
  async getVersionContent(slugOrId, versionNumber, options = {}) {
    const { post, isPublicViewer } = await this.resolveAuthorizedPostForRead(slugOrId, options);

    if (!isPublicViewer) {
      await this.ensureInitialVersion(post);
    }

    const cleanVersion = String(versionNumber || "").trim();
    let versionDoc = await ArticleVersion.findOne({
      articleId: post._id,
      version: cleanVersion,
    }).populate("createdBy", PUBLIC_AUTHOR_SELECT);

    if (!versionDoc && isPublicViewer && cleanVersion === "1.0") {
      const existingCount = await ArticleVersion.countDocuments({ articleId: post._id });
      if (existingCount === 0) {
        versionDoc = {
          _id: post._id,
          version: "1.0",
          markdown: post.markdown || "",
          html: sanitizeRichContentIfHtml(post.content || ""),
          blocks: post.blocks || [],
          changelog: "Initial version",
          source: "manual",
          createdAt: post.createdAt || new Date(),
          createdBy: post.author,
        };
      }
    }

    if (!versionDoc) {
      throw new NotFoundException(
        `Version "${versionNumber}" not found for article "${post.title}"`
      );
    }

    return {
      article: {
        id: post._id.toString(),
        title: post.title,
        slug: post.slug,
        latestVersion: post.latestVersion || "1.0",
        authorId: post.author?._id ? post.author._id.toString() : post.author?.toString(),
      },
      version: {
        id: versionDoc._id.toString(),
        version: versionDoc.version,
        markdown: versionDoc.markdown || "",
        html: sanitizeRichContentIfHtml(versionDoc.html || ""),
        blocks: versionDoc.blocks || [],
        changelog: versionDoc.changelog || "",
        source: versionDoc.source,
        createdAt: versionDoc.createdAt,
        author: {
          id: versionDoc.createdBy?._id?.toString() || "",
          username: versionDoc.createdBy?.username || "Anonymous",
          name: versionDoc.createdBy?.name || "",
          avatar: versionDoc.createdBy?.avatar || versionDoc.createdBy?.avatarUrl || "",
        },
        isCurrent: versionDoc.version === (post.latestVersion || "1.0"),
      },
    };
  }

  /**
   * POST /articles/:id/version
   * Creates an immutable new version for an article. Owner only.
   *
   * @param {string} postId
   * @param {string} userId
   * @param {object} payload
   * @returns {Promise<object>}
   */
  async createNewVersion(postId, userId, payload, options = {}) {
    const {
      markdown,
      html,
      blocks,
      changelog = "",
      source = "manual",
      isMajor = false,
      force = false,
    } = payload || {};

    const post = await Post.findById(postId);
    if (!post) {
      throw new NotFoundException(`Article with ID "${postId}" not found`);
    }

    // Ownership or admin check
    this.assertCanModifyArticle(post, userId, options);

    const targetLocale = ["en", "vi"].includes(options.locale)
      ? options.locale
      : post.defaultLocale || "en";

    // Ensure baseline version exists
    const baseline = await this.ensureInitialVersion(post, targetLocale);

    // Resolve content with authoritative HTML precedence (never mix plain text into markdown)
    const sanitizedIncomingHtml = html !== undefined ? sanitizeRichContentIfHtml(html) : undefined;
    const finalHtml =
      sanitizedIncomingHtml !== undefined
        ? sanitizedIncomingHtml
        : sanitizeRichContentIfHtml(post.content || "");
    const finalMarkdown = markdown !== undefined ? markdown : (post.markdown || "");
    const finalBlocks = blocks !== undefined ? blocks : (post.blocks || undefined);

    // Deduplicate consecutive identical snapshots unless force or major release bump is requested
    const latestDoc = await ArticleVersion.findById(post.currentVersionId).lean().catch(() => null) || baseline;
    if (!force && !isMajor && latestDoc) {
      const sameHtml = (latestDoc.html || "") === (finalHtml || "");
      const sameMd = (latestDoc.markdown || "") === (finalMarkdown || "");
      const sameBlocks = JSON.stringify(latestDoc.blocks || []) === JSON.stringify(finalBlocks || []);
      if (sameHtml && sameMd && sameBlocks) {
        return {
          deduplicated: true,
          version: {
            id: latestDoc._id.toString(),
            version: latestDoc.version,
            changelog: latestDoc.changelog || "",
            source: latestDoc.source || "manual",
            createdAt: latestDoc.createdAt,
          },
          post: {
            id: post._id.toString(),
            title: post.title,
            slug: post.slug,
            latestVersion: post.latestVersion || latestDoc.version,
          },
        };
      }
    }

    // Create immutable version snapshot with retry on concurrent version increment collision (11000)
    let currentLatest = post.latestVersion || "1.0";
    let newVersion = null;
    let nextVersion = this.calculateNextVersion(currentLatest, isMajor);

    for (let attempt = 0; attempt < 3; attempt++) {
      const defaultChangelog =
        source === "ai"
          ? "AI generated revision"
          : `Updated to version ${nextVersion}`;

      try {
        newVersion = await ArticleVersion.create({
          articleId: post._id,
          version: nextVersion,
          markdown: finalMarkdown,
          html: finalHtml,
          blocks: finalBlocks,
          changelog: changelog?.trim() || defaultChangelog,
          createdBy: userId,
          source: source === "ai" ? "ai" : "manual",
          createdAt: new Date(),
        });
        break;
      } catch (err) {
        if (err && err.code === 11000 && attempt < 2) {
          currentLatest = await this.resolveLatestVersionString(post._id, nextVersion);
          nextVersion = this.calculateNextVersion(currentLatest, isMajor);
          continue;
        }
        throw err;
      }
    }

    const derivedText = stripHtmlToPlainText(finalHtml || finalMarkdown);
    const derivedReadtime = calculateReadTime(derivedText);

    // Update Post head (never touch published)
    post.currentVersionId = newVersion._id;
    post.latestVersion = newVersion.version;
    if (sanitizedIncomingHtml !== undefined) post.content = sanitizedIncomingHtml;
    if (markdown !== undefined) post.markdown = markdown;
    if (blocks !== undefined) post.blocks = blocks;
    if (sanitizedIncomingHtml !== undefined || markdown !== undefined) {
      post.text = derivedText;
      post.readtime = derivedReadtime;
    }
    post.updatedAt = new Date();
    await post.save();

    // Sync matching PostTranslation (never touch published, never create unrequested locales)
    const transUpdate = {
      currentVersionId: newVersion._id,
    };
    if (sanitizedIncomingHtml !== undefined) transUpdate.content = sanitizedIncomingHtml;
    if (markdown !== undefined) transUpdate.markdown = markdown;
    if (blocks !== undefined) transUpdate.blocks = blocks;
    if (sanitizedIncomingHtml !== undefined || markdown !== undefined) {
      transUpdate.text = derivedText;
      transUpdate.readtime = derivedReadtime;
    }
    await this.syncExistingTranslation(post, targetLocale, transUpdate);

    return {
      deduplicated: false,
      version: {
        id: newVersion._id.toString(),
        version: newVersion.version,
        changelog: newVersion.changelog,
        source: newVersion.source,
        createdAt: newVersion.createdAt,
      },
      post: {
        id: post._id.toString(),
        title: post.title,
        slug: post.slug,
        latestVersion: post.latestVersion,
      },
    };
  }

  /**
   * PATCH /articles/:id/rollback/:version
   * Creates a NEW version from an old version. Never mutates history and never auto-publishes.
   *
   * @param {string} postId
   * @param {string} userId
   * @param {string} targetVersionNumber
   * @param {string} [customChangelog]
   * @param {{ userRole?: number | string, locale?: string }} [options]
   * @returns {Promise<object>}
   */
  async rollbackVersion(postId, userId, targetVersionNumber, customChangelog, options = {}) {
    const post = await Post.findById(postId);
    if (!post) {
      throw new NotFoundException(`Article with ID "${postId}" not found`);
    }

    // Ownership or admin check
    this.assertCanModifyArticle(post, userId, options);

    const targetLocale = ["en", "vi"].includes(options.locale)
      ? options.locale
      : post.defaultLocale || "en";

    // Ensure baseline version exists
    await this.ensureInitialVersion(post, targetLocale);

    const targetVersion = await ArticleVersion.findOne({
      articleId: post._id,
      version: targetVersionNumber.trim(),
    });

    if (!targetVersion) {
      throw new NotFoundException(
        `Target version "${targetVersionNumber}" not found for article "${post.title}"`
      );
    }

    const changelog =
      customChangelog?.trim() || `Rollback to version ${targetVersionNumber}`;

    let currentLatest = post.latestVersion || "1.0";
    let nextVersion = this.calculateNextVersion(currentLatest, false);
    let rollbackVersionDoc = null;

    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        rollbackVersionDoc = await ArticleVersion.create({
          articleId: post._id,
          version: nextVersion,
          markdown: targetVersion.markdown || "",
          html: targetVersion.html || "",
          blocks: targetVersion.blocks,
          changelog,
          createdBy: userId,
          source: "manual",
          createdAt: new Date(),
        });
        break;
      } catch (err) {
        if (err && err.code === 11000 && attempt < 2) {
          currentLatest = await this.resolveLatestVersionString(post._id, nextVersion);
          nextVersion = this.calculateNextVersion(currentLatest, false);
          continue;
        }
        throw err;
      }
    }

    const restoredHtml = targetVersion.html || "";
    const restoredMarkdown = targetVersion.markdown || "";
    const restoredText = stripHtmlToPlainText(restoredHtml || restoredMarkdown);
    const restoredReadtime = calculateReadTime(restoredText);

    // Update Post head with rolled back content (NEVER mutate published!)
    post.currentVersionId = rollbackVersionDoc._id;
    post.latestVersion = rollbackVersionDoc.version;
    post.content = restoredHtml;
    post.markdown = restoredMarkdown;
    post.text = restoredText;
    post.readtime = restoredReadtime;
    post.blocks = targetVersion.blocks;
    post.updatedAt = new Date();
    await post.save();

    // Sync active PostTranslation with restored content (NEVER mutate published!)
    await this.syncExistingTranslation(post, targetLocale, {
      content: restoredHtml,
      markdown: restoredMarkdown,
      text: restoredText,
      readtime: restoredReadtime,
      blocks: targetVersion.blocks,
      currentVersionId: rollbackVersionDoc._id,
    });

    return {
      message: `Successfully rolled back to version ${targetVersionNumber}. Created new version ${rollbackVersionDoc.version}.`,
      version: {
        id: rollbackVersionDoc._id.toString(),
        version: rollbackVersionDoc.version,
        changelog: rollbackVersionDoc.changelog,
        source: rollbackVersionDoc.source,
        createdAt: rollbackVersionDoc.createdAt,
      },
      post: {
        id: post._id.toString(),
        title: post.title,
        slug: post.slug,
        latestVersion: post.latestVersion,
        published: Boolean(post.published),
      },
    };
  }
}

const articleVersionService = new ArticleVersionService();

module.exports = {
  articleVersionService,
  ArticleVersionService,
};
