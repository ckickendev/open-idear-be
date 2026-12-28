const mongoose = require("mongoose");
const { marked } = require("marked");
const { Service } = require("../core");
const { Category, Post, PostTranslation } = require("../models");
const {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} = require("../exceptions");
const { sanitizeArticleHtml, stripHtmlToPlainText } = require("../utils/articleContract");
const postService = require("./post.services");
const postReviewService = require("./postReview.services");

const frontendUrl = () =>
  String(process.env.ROOT_FRONTEND || "http://localhost:3000").trim().replace(/\/+$/, "");
const publicUrl = (slug, locale) => `${frontendUrl()}${locale === "vi" ? "/vi" : ""}/post/${slug}`;
const editUrl = (id, locale) => `${frontendUrl()}/create?id=${id}&locale=${locale}`;
const isStoredImage = (url) => {
  try {
    return new URL(url).origin === "https://res.cloudinary.com";
  } catch {
    return false;
  }
};
const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Article operations offered to Claude through the /mcp connector.
 * Claude can read published articles, and can read and write only the unpublished
 * drafts of the author who owns the key. Nothing here can publish or delete: a
 * finished draft can only be sent to an admin, who decides.
 */
class ConnectorArticleService extends Service {
  async searchArticles(userId, { query = "", scope = "published", locale = "en", limit = 10 }) {
    const cleanQuery = query.trim();
    if (scope === "published") {
      if (!cleanQuery) throw new BadRequestException("A query is required to search published articles.");
      const { posts } = await postService.searchPosts(cleanQuery, locale, limit, 1);
      return posts.map((post) => ({
        id: String(post._id),
        title: post.title,
        description: post.description || "",
        locale,
        status: "published",
        url: publicUrl(post.slug, locale),
      }));
    }

    const ownPosts = await Post.find({ author: userId, del_flag: 0 }).select("_id").lean();
    const filter = { postId: { $in: ownPosts.map((post) => post._id) }, locale, published: false };
    if (cleanQuery) {
      const regex = new RegExp(escapeRegex(cleanQuery), "i");
      filter.$or = [{ title: regex }, { description: regex }];
    }
    const drafts = await PostTranslation.find(filter)
      .select("postId title description updatedAt")
      .sort({ updatedAt: -1 })
      .limit(limit)
      .lean();
    return drafts.map((draft) => ({
      id: String(draft.postId),
      title: draft.title,
      description: draft.description || "",
      locale,
      status: "draft",
      last_updated: new Date(draft.updatedAt).toISOString(),
      url: editUrl(draft.postId, locale),
    }));
  }

  async getArticle(userId, { id, locale = "en" }) {
    const own = await this._findOwnPost(userId, id);
    if (own) {
      const translation = await PostTranslation.findOne({ postId: id, locale }).lean();
      if (translation) return this._describe(translation);
    }

    const post = await postService.getPublicPostById(id, locale);
    // getPublicPostById falls back to another language; never pass that off as the requested one
    if (!post || (post.activeLocale && post.activeLocale !== locale)) {
      throw new NotFoundException(`No article with this id is available to you in "${locale}".`);
    }
    return {
      id: String(post._id),
      title: post.title,
      description: post.description || "",
      locale,
      status: "published",
      url: publicUrl(post.slug, locale),
      content_html: post.content || "",
    };
  }

  async createDraft(userId, { title, content, format = "markdown", description = "", locale = "en" }) {
    const html = this._toHtml(content, format);
    const post = await postService.addPost(
      { author: userId, title, description, content: html },
      locale
    );
    const translation = await PostTranslation.findOne({ postId: post._id, locale }).lean();
    return this._summary(translation);
  }

  async updateDraft(userId, { id, locale = "en", last_updated, title, description, content, format = "markdown" }) {
    if (title === undefined && description === undefined && content === undefined) {
      throw new BadRequestException("Nothing to update: send a title, description or content.");
    }
    await this._assertEditable(userId, { id, locale, last_updated });

    const changes = {};
    if (title !== undefined) changes.title = title;
    if (description !== undefined) changes.description = description;
    if (content !== undefined) changes.content = this._toHtml(content, format);
    await postService.updatePost(id, changes, locale);
    const translation = await PostTranslation.findOne({ postId: id, locale }).lean();
    return this._summary(translation);
  }

  async listCategories() {
    const categories = await Category.find({ del_flag: { $ne: 1 } }).select("name slug").sort({ name: 1 }).lean();
    return categories.map(({ _id, name, slug }) => ({ id: String(_id), name, slug }));
  }

  /** Real stock pictures only: the author's library and the built-in fallback list are left out. */
  async searchImages({ query, limit }) {
    // Loaded here because it is TypeScript, and some scripts load the services without ts-node
    const { imageSearchService } = require("./imageSearch.service");
    const results = await imageSearchService.searchImages({ query, limit, orientation: "landscape" });
    return results
      .filter((image) => !["asset_library", "technical_stock"].includes(image.provider))
      .map((image) => ({
        title: image.title || image.alt || "",
        provider: image.provider,
        author: image.author || "",
        license: image.license || "",
        width: image.width || 0,
        height: image.height || 0,
        image_url: image.imageUrl || image.url,
        thumbnail_url: image.thumbnailUrl || image.url,
        attribution_url: image.attributionUrl || image.sourceUrl || "",
      }));
  }

  /** Copies a stock picture to our own storage. Never returns a link to someone else's server. */
  async importImage(userId, { url, title, alt, author, license, attribution_url, provider }) {
    const { imageImportService } = require("./imageImport.service");
    const check = imageImportService.validateUrl(url);
    if (!check.valid) throw new BadRequestException(check.reason);

    const asset = await imageImportService.importFromExternalUrl({
      url,
      title,
      alt,
      author,
      license,
      attributionUrl: attribution_url,
      sourceProvider: provider,
      userId: String(userId),
    });
    if (!isStoredImage(asset.url)) {
      throw new BadRequestException("The picture could not be copied to OpenIdear. Try again or choose another one.");
    }
    return { url: asset.url };
  }

  /** Sends a finished draft to the admins. It stays private until one of them approves it. */
  async submitForReview(userId, { id, locale = "en", last_updated, category_id, cover }) {
    await this._assertEditable(userId, { id, locale, last_updated });
    if (!(await Category.exists({ _id: category_id, del_flag: { $ne: 1 } }))) {
      throw new NotFoundException("There is no category with this id. Call list_categories.");
    }
    const publishInfo = { category: category_id };
    if (cover) {
      if (!isStoredImage(cover.url)) throw new BadRequestException("cover.url must come from import_image.");
      publishInfo.image = {
        url: cover.url,
        author: cover.author,
        license: cover.license,
        attributionUrl: cover.attribution_url,
      };
    }
    await postReviewService.submit(id, publishInfo, locale, userId);
    const translation = await PostTranslation.findOne({ postId: id, locale }).lean();
    return { ...this._summary(translation), status: "waiting_for_review" };
  }

  /** Throws unless this is the author's own draft, unpublished in every language and unchanged since it was read. */
  async _assertEditable(userId, { id, locale, last_updated }) {
    const post = await this._findOwnPost(userId, id);
    if (!post) throw new NotFoundException("You have no draft with this id.");

    const translations = await PostTranslation.find({ postId: id })
      .select("locale published updatedAt")
      .lean();
    if (post.published || translations.some((item) => item.published)) {
      throw new ForbiddenException(
        "This article is published in at least one language, so the connector cannot change it. The author must edit it in OpenIdear."
      );
    }
    const current = translations.find((item) => item.locale === locale);
    if (!current) throw new NotFoundException(`This draft has no "${locale}" version.`);
    if (new Date(current.updatedAt).getTime() !== new Date(last_updated).getTime()) {
      throw new ConflictException(
        "The draft changed after you read it. Call get_article again and apply your edit to the new version."
      );
    }
  }

  async _findOwnPost(userId, id) {
    if (!mongoose.isObjectIdOrHexString(id)) return null;
    return Post.findOne({ _id: id, author: userId, del_flag: 0 }).select("_id published").lean();
  }

  _toHtml(content, format) {
    const html = sanitizeArticleHtml(format === "html" ? content : marked.parse(content, { async: false }));
    if (!stripHtmlToPlainText(html).trim()) {
      throw new BadRequestException("The content has no readable text.");
    }
    return html;
  }

  _summary(translation) {
    const { postId, locale, published } = translation;
    return {
      id: String(postId),
      title: translation.title,
      description: translation.description || "",
      locale,
      status: published ? "published" : "draft",
      last_updated: new Date(translation.updatedAt).toISOString(),
      url: published ? publicUrl(translation.slug, locale) : editUrl(postId, locale),
    };
  }

  _describe(translation) {
    return { ...this._summary(translation), content_html: translation.content || "" };
  }
}

module.exports = new ConnectorArticleService();
