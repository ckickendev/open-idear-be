const mongoose = require("mongoose");
const { Post, PostTranslation, PostDraft, ArticleVersion } = require("../models");
const {
  NotFoundException,
  ForbiddenException,
  ConflictException,
} = require("../exceptions");
const { isAdminUser } = require("../middlewares/auth.middleware");
const {
  PUBLIC_AUTHOR_SELECT,
  stripHtmlToPlainText,
  calculateReadTime,
  sanitizeRichContentIfHtml,
} = require("../utils/articleContract");

const postService = require("./post.services");
const { draftId } = require("./postDraft.services");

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
   *
   * @param {string} slugOrId
   * @returns {Promise<any>}
   */
  async findPostBySlugOrId(slugOrId) {
    if (!slugOrId) return null;
    const trimmed = String(slugOrId).trim();
    const normalizedSlug = trimmed.toLowerCase();
    const isHexObjectId =
      mongoose.Types.ObjectId.isValid(trimmed) && /^[0-9a-fA-F]{24}$/.test(trimmed);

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
   * Finds the article for the read endpoints. The history holds text that the author has since
   * changed or removed, so only the author and admins may read it.
   *
   * @param {string} slugOrId
   * @param {{ viewer?: any, enforceVisibility?: boolean }} [options]
   * @returns {Promise<any>}
   */
  async findPostForHistory(slugOrId, options = {}) {
    const post = await this.findPostBySlugOrId(slugOrId);
    if (!post) {
      throw new NotFoundException(`Article "${slugOrId}" not found`);
    }
    if (options.enforceVisibility && !this.canViewerModifyArticle(post, options.viewer)) {
      throw new ForbiddenException(
        "Access denied. Only the article owner or an admin can see its version history."
      );
    }
    return post;
  }

  /** Versions of one language, newest first. Versions without a language are in the default one. */
  _versionsOf(post, locale) {
    const isDefault = locale === (post.defaultLocale || "en");
    return ArticleVersion.find({
      articleId: post._id,
      locale: isDefault ? { $in: [locale, null] } : locale,
    }).sort({ createdAt: -1 });
  }

  /** Whether a version holds the same text as the saved article. */
  _isSameText(version, article) {
    return (
      (version.html || "") === (article.content || "") &&
      (version.markdown || "") === (article.markdown || "") &&
      JSON.stringify(version.blocks || []) === JSON.stringify(article.blocks || [])
    );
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
        locale: targetLocale,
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
   * Versions of one language of an article, newest first.
   *
   * @param {string} slugOrId
   * @param {{ viewer?: any, enforceVisibility?: boolean, locale?: string }} [options]
   * @returns {Promise<object>}
   */
  async getVersionHistory(slugOrId, options = {}) {
    const post = await this.findPostForHistory(slugOrId, options);
    await this.ensureInitialVersion(post);

    const locale = ["en", "vi"].includes(options.locale) ? options.locale : post.defaultLocale || "en";
    const translation = await PostTranslation.findOne({ postId: post._id, locale }).lean();
    const versions = await this._versionsOf(post, locale).populate("createdBy", PUBLIC_AUTHOR_SELECT);

    return {
      article: {
        id: post._id.toString(),
        title: translation?.title || post.title,
        slug: translation?.slug || post.slug,
        locale,
        latestVersion: versions[0]?.version || "1.0",
        published: postService.isLive(post, translation, locale),
      },
      history: versions.map((version, index) => ({
        id: version._id.toString(),
        version: version.version,
        changelog: version.changelog || "",
        source: version.source,
        createdAt: version.createdAt,
        author: this._describeAuthor(version.createdBy),
        // The article may have been edited since its newest version was saved
        isCurrent: index === 0 && this._isSameText(version, translation || post),
      })),
    };
  }

  /**
   * GET /articles/:slug/version/:version
   * Full content of one version, with the article in the language of that version.
   *
   * @param {string} slugOrId
   * @param {string} versionNumber
   * @param {{ viewer?: any, enforceVisibility?: boolean }} [options]
   * @returns {Promise<object>}
   */
  async getVersionContent(slugOrId, versionNumber, options = {}) {
    const post = await this.findPostForHistory(slugOrId, options);
    await this.ensureInitialVersion(post);

    const versionDoc = await ArticleVersion.findOne({
      articleId: post._id,
      version: String(versionNumber || "").trim(),
    }).populate("createdBy", PUBLIC_AUTHOR_SELECT);
    if (!versionDoc) {
      throw new NotFoundException(
        `Version "${versionNumber}" not found for article "${post.title}"`
      );
    }

    const locale = versionDoc.locale || post.defaultLocale || "en";
    const translation = await PostTranslation.findOne({ postId: post._id, locale }).lean();
    const [newest] = await this._versionsOf(post, locale).limit(1);
    const isNewest = !newest || newest._id.toString() === versionDoc._id.toString();

    return {
      article: {
        id: post._id.toString(),
        title: translation?.title || post.title,
        slug: translation?.slug || post.slug,
        locale,
        latestVersion: newest?.version || versionDoc.version,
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
        author: this._describeAuthor(versionDoc.createdBy),
        isCurrent: isNewest && this._isSameText(versionDoc, translation || post),
      },
    };
  }

  _describeAuthor(user) {
    return {
      id: user?._id?.toString() || "",
      username: user?.username || "Anonymous",
      name: user?.name || "",
      avatar: user?.avatar || user?.avatarUrl || "",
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

    // This writes to the article itself, and readers may only see what an admin approved
    if (post.published) {
      throw new ConflictException("Edit a published article in the editor, so that the change can be reviewed");
    }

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
          locale: targetLocale,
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
   * Brings back an old version without changing what readers see. A live article gets it as
   * unpublished edits; a private one gets it at once, as a NEW version. Never mutates history.
   *
   * @param {string} postId
   * @param {string} userId
   * @param {string} targetVersionNumber
   * @param {string} [customChangelog]
   * @param {{ userRole?: number | string, locale?: string, overwriteDraft?: boolean }} [options]
   * @returns {Promise<object>}
   */
  async rollbackVersion(postId, userId, targetVersionNumber, customChangelog, options = {}) {
    const post = await Post.findById(postId);
    if (!post) {
      throw new NotFoundException(`Article with ID "${postId}" not found`);
    }

    // Ownership or admin check
    this.assertCanModifyArticle(post, userId, options);

    const defaultLocale = post.defaultLocale || "en";
    const requestedLocale = ["en", "vi"].includes(options.locale) ? options.locale : null;

    // Ensure baseline version exists
    await this.ensureInitialVersion(post, requestedLocale || defaultLocale);

    const targetVersion = await ArticleVersion.findOne({
      articleId: post._id,
      version: targetVersionNumber.trim(),
    });

    if (!targetVersion) {
      throw new NotFoundException(
        `Target version "${targetVersionNumber}" not found for article "${post.title}"`
      );
    }

    // The text goes back to the language it was written in
    const targetLocale = targetVersion.locale || requestedLocale || defaultLocale;
    const translation = await PostTranslation.findOne({ postId: post._id, locale: targetLocale }).lean();
    if (postService.isLive(post, translation, targetLocale)) {
      return this._restoreIntoDraft(post, targetVersion, targetLocale, options);
    }

    const changelog =
      customChangelog?.trim() || `Rollback to version ${targetVersionNumber}`;

    const rollbackVersionDoc = await this._appendVersion(post, {
      locale: targetLocale,
      markdown: targetVersion.markdown || "",
      html: targetVersion.html || "",
      blocks: targetVersion.blocks,
      changelog,
      createdBy: userId,
    });

    const restoredHtml = targetVersion.html || "";
    const restoredMarkdown = targetVersion.markdown || "";
    const restoredText = stripHtmlToPlainText(restoredHtml || restoredMarkdown);
    const restoredReadtime = calculateReadTime(restoredText);

    // Update Post head with rolled back content (NEVER mutate published!)
    post.currentVersionId = rollbackVersionDoc._id;
    post.latestVersion = rollbackVersionDoc.version;
    if (targetLocale === defaultLocale) {
      // The parent holds a copy of the default language only
      post.content = restoredHtml;
      post.markdown = restoredMarkdown;
      post.text = restoredText;
      post.readtime = restoredReadtime;
      post.blocks = targetVersion.blocks;
    }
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
      locale: targetLocale,
      pendingPublish: false,
    };
  }

  /** Saves a new version, and tries the next number when another request took this one. */
  async _appendVersion(post, fields) {
    let version = this.calculateNextVersion(post.latestVersion || "1.0", false);
    for (let attempt = 0; ; attempt++) {
      try {
        return await ArticleVersion.create({
          ...fields,
          articleId: post._id,
          version,
          source: "manual",
          createdAt: new Date(),
        });
      } catch (err) {
        if (err?.code !== 11000 || attempt >= 2) throw err;
        version = this.calculateNextVersion(await this.resolveLatestVersionString(post._id, version), false);
      }
    }
  }

  /** Readers must not see a restored text before the author publishes it, so it waits as unpublished edits. */
  async _restoreIntoDraft(post, version, locale, { overwriteDraft = false } = {}) {
    if (!overwriteDraft && (await PostDraft.exists({ _id: draftId(post._id, locale) }))) {
      throw new ConflictException(
        "This article has unpublished changes. Restoring an old version replaces their text."
      );
    }
    const html = version.html || "";
    const markdown = version.markdown || "";
    const result = await postService.updatePost(
      post._id,
      {
        content: html,
        markdown,
        text: stripHtmlToPlainText(html || markdown),
        ...(version.blocks?.length ? { blocks: version.blocks } : {}),
      },
      locale,
      { restoredFrom: version.version }
    );
    return {
      message: result.hasUnpublishedChanges
        ? `Version ${version.version} is ready in the editor. Readers see it after you publish the update.`
        : `Version ${version.version} is already the live text.`,
      version: {
        id: version._id.toString(),
        version: version.version,
        changelog: version.changelog,
        source: version.source,
        createdAt: version.createdAt,
      },
      post: {
        id: post._id.toString(),
        title: post.title,
        slug: post.slug,
        latestVersion: post.latestVersion,
        published: true,
      },
      locale,
      pendingPublish: Boolean(result.hasUnpublishedChanges),
    };
  }

  /** Adds the live text to the history, unless the newest version of this language already holds it. */
  async recordLiveText(postId, locale, changelog) {
    const post = await Post.findById(postId).lean();
    const translation = await PostTranslation.findOne({ postId, locale }).lean();
    const source = translation || post;
    const [newest] = await this._versionsOf(post, locale).limit(1);
    if (newest && this._isSameText(newest, source)) return null;
    const saved = await this._appendVersion(post, {
      locale,
      markdown: source.markdown || "",
      html: source.content || "",
      blocks: source.blocks,
      changelog,
      createdBy: post.author,
    });
    await Post.updateOne({ _id: postId }, { $set: { currentVersionId: saved._id, latestVersion: saved.version } });
    await PostTranslation.updateOne({ postId, locale }, { $set: { currentVersionId: saved._id } });
    return saved;
  }
}

const articleVersionService = new ArticleVersionService();

module.exports = {
  articleVersionService,
  ArticleVersionService,
};
