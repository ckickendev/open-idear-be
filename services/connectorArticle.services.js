const mongoose = require("mongoose");
const { marked } = require("marked");
const { Service } = require("../core");
const { Post, PostTranslation } = require("../models");
const {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} = require("../exceptions");
const { sanitizeArticleHtml, stripHtmlToPlainText } = require("../utils/articleContract");
const postService = require("./post.services");

const frontendUrl = () =>
  String(process.env.ROOT_FRONTEND || "http://localhost:3000").trim().replace(/\/+$/, "");
const publicUrl = (slug, locale) => `${frontendUrl()}${locale === "vi" ? "/vi" : ""}/post/${slug}`;
const editUrl = (id, locale) => `${frontendUrl()}/create?id=${id}&locale=${locale}`;
const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Article operations offered to Claude through the /mcp connector.
 * Claude can read published articles, and can read and write only the unpublished
 * drafts of the author who owns the key. Nothing here can publish or delete.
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

    const changes = {};
    if (title !== undefined) changes.title = title;
    if (description !== undefined) changes.description = description;
    if (content !== undefined) changes.content = this._toHtml(content, format);
    await postService.updatePost(id, changes, locale);
    const translation = await PostTranslation.findOne({ postId: id, locale }).lean();
    return this._summary(translation);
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
