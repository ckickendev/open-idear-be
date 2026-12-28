const crypto = require("crypto");
const mongoose = require("mongoose");
const { Service } = require("../core");
const { Post, PostTranslation, PostDraft, PostReview, Series, User } = require("../models");
const { BadRequestException, ConflictException, NotFoundException } = require("../exceptions");
const { draftId: reviewId } = require("./postDraft.services");
const postService = require("./post.services");
const notificationService = require("./notification.services");

const MAX_NOTE_LENGTH = 1000;
const MAX_QUEUE = 200;
/** Publish details that wait in the draft with the text, so the admin sees them too. */
const PUBLISH_FIELDS = ["description", "category", "background", "tags", "seo"];

const idOf = (value) => String(value?._id || value || "");

/** Identifies exactly what the admin is reading. Any later edit gives another value. */
function revisionOf(article) {
  const parts = [
    article.title,
    article.description,
    article.content,
    article.markdown,
    article.blocks,
    article.background,
    article.image?.url,
    article.hero,
    article.seo,
    idOf(article.category),
    (article.tags || []).map(idOf),
  ];
  return crypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

/** A notification that cannot be saved must not undo a decision that was already made. */
async function notify(send) {
  try {
    await send();
  } catch (error) {
    console.error("Could not save a review notification:", error?.message);
  }
}

class PostReviewService extends Service {
  /** The article as it will be after approval, with the edits that still wait in its draft. */
  async _getArticle(postId, locale) {
    const article = mongoose.isValidObjectId(postId) ? await postService.getPostToEdit(postId, locale) : null;
    if (!article || article.del_flag === 1) throw new NotFoundException("Post not found");
    if (article.isNewTranslation) {
      throw new BadRequestException("Save this language version before finishing it");
    }
    return article;
  }

  /** What the author and the admin lists show. Approved articles need no extra state. */
  _toState(review) {
    if (!review || review.status === "approved") return null;
    return { status: review.status, locale: review.locale, note: review.note || "", submittedAt: review.submittedAt };
  }

  async getState(postId, locale) {
    return this._toState(await PostReview.findById(reviewId(postId, locale)).lean());
  }

  /** @returns {Promise<Map<string, object[]>>} open reviews by post id */
  async getStates(postIds) {
    const states = new Map();
    if (postIds.length === 0) return states;
    const ids = postIds.flatMap((id) => [reviewId(id, "en"), reviewId(id, "vi")]);
    const reviews = await PostReview.find({ _id: { $in: ids } }).lean();
    for (const review of reviews) {
      const state = this._toState(review);
      if (!state) continue;
      const key = String(review.postId);
      states.set(key, [...(states.get(key) || []), state]);
    }
    return states;
  }

  /**
   * The author has finished: nothing becomes public here.
   * @returns {Promise<object | null>} null when a live article has nothing new to review
   */
  async submit(postId, publishInfo, locale, userId) {
    const current = await this._getArticle(postId, locale);

    const changes = {};
    for (const field of PUBLISH_FIELDS) {
      if (publishInfo[field] !== undefined) changes[field] = publishInfo[field];
    }
    const { image } = publishInfo;
    const imageUrl = image && typeof image === "object" ? image.url : image;
    // The cover that is already saved keeps its credit
    if (image !== undefined && (imageUrl || "") !== (current.image?.url || "")) changes.image = image;
    if (Object.keys(changes).length > 0) await postService.updatePost(postId, changes, locale);

    const article = await this._getArticle(postId, locale);
    postService.assertPublishable(article, article.category);

    // Series list only their published articles, so this shows nothing early
    if (publishInfo.series) {
      const series = await Series.findByIdAndUpdate(publishInfo.series, { $addToSet: { posts: postId } });
      if (!series) throw new NotFoundException("Series not found");
    }

    const _id = reviewId(postId, locale);
    const previous = await PostReview.findById(_id).lean();
    if (article.published && !article.hasUnpublishedChanges) {
      await PostReview.deleteOne({ _id });
      return null;
    }
    if (previous?.status === "pending") return this._toState(previous);

    const review = {
      postId,
      locale,
      status: "pending",
      submittedBy: userId,
      submittedAt: new Date(),
      note: "",
    };
    await PostReview.updateOne({ _id }, { $set: review, $unset: { reviewedBy: 1, reviewedAt: 1 } }, { upsert: true });
    await notify(async () => {
      const admins = await User.find({ role: 1, activate: { $ne: false } }).select("_id").lean();
      await notificationService.notifySubmitted(admins.map((admin) => admin._id), {
        post: postId,
        locale,
        title: article.title,
        fromUser: userId,
      });
    });
    return this._toState(review);
  }

  /** The author takes the article back. It stays a draft. */
  async withdraw(postId, locale) {
    const result = await PostReview.deleteOne({ _id: reviewId(postId, locale), status: "pending" });
    if (!result.deletedCount) throw new ConflictException("This article is not waiting for review");
    await notify(() => notificationService.closeSubmitted(postId, locale));
  }

  /** Articles waiting for an admin, the oldest first. */
  async listPending() {
    const reviews = await PostReview.find({ status: "pending" }).sort({ submittedAt: 1 }).limit(MAX_QUEUE).lean();
    if (reviews.length === 0) return [];
    const postIds = reviews.map((review) => review.postId);
    const [posts, translations, drafts] = await Promise.all([
      Post.find({ _id: { $in: postIds }, del_flag: { $ne: 1 } })
        .select("title author category published defaultLocale")
        .populate("author", "username name avatar")
        .populate("category", "name")
        .lean(),
      PostTranslation.find({ postId: { $in: postIds } }).select("postId locale title published").lean(),
      PostDraft.find({ _id: { $in: reviews.map((review) => review._id) } }).select("changes.title").lean(),
    ]);
    const postById = new Map(posts.map((post) => [String(post._id), post]));
    const translationById = new Map(translations.map((item) => [reviewId(item.postId, item.locale), item]));
    const draftById = new Map(drafts.map((draft) => [draft._id, draft]));

    return reviews.flatMap((review) => {
      const post = postById.get(String(review.postId));
      if (!post) return []; // In the trash
      const translation = translationById.get(review._id);
      return [{
        postId: review.postId,
        locale: review.locale,
        title: draftById.get(review._id)?.changes?.title || translation?.title || post.title,
        author: post.author,
        category: post.category,
        submittedAt: review.submittedAt,
        isUpdate: postService.isLive(post, translation, review.locale),
      }];
    });
  }

  /** Everything the admin needs to decide. `revision` must come back with the approval. */
  async getForReview(postId, locale) {
    const article = await this._getArticle(postId, locale);
    const [state, draft] = await Promise.all([
      this.getState(postId, locale),
      PostDraft.findById(reviewId(postId, locale)).select("changes").lean(),
    ]);
    const { aiContext, translation, currentVersionId, ...visible } = article;
    return {
      article: visible,
      review: state,
      revision: revisionOf(article),
      isUpdate: Boolean(article.published),
      changedFields: article.published ? Object.keys(draft?.changes || {}) : [],
    };
  }

  /**
   * Makes the article public. Refused when it changed after the admin opened it.
   * An article that was public before and is hidden now may come back without a new request.
   */
  async approve(postId, locale, revision, adminId) {
    const article = await this._getArticle(postId, locale);
    const wasPending = (await this.getState(postId, locale))?.status === "pending";
    const isHidden = !article.published && Boolean(article.translation?.publishedAt);
    if (!wasPending && !isHidden) {
      throw new ConflictException("This article is not waiting for review");
    }
    if (revision !== revisionOf(article)) {
      throw new ConflictException("The article changed after you opened it. Read it again before approving.");
    }

    await postService.publicPost(postId, {}, locale);

    const previous = await PostReview.findOneAndUpdate(
      { _id: reviewId(postId, locale) },
      { $set: { postId, locale, status: "approved", note: "", reviewedBy: adminId, reviewedAt: new Date() } },
      { upsert: true, returnDocument: "before" }
    ).lean();
    const translation = await PostTranslation.findOne({ postId, locale }).select("slug").lean();
    const slug = translation?.slug || article.slug;
    const publicPath = locale === "vi" ? `/vi/post/${slug}` : `/post/${slug}`;
    // Two admins may approve at the same time: the author hears about it once
    if (!wasPending || previous?.status === "pending") {
      await notify(() => notificationService.notifyDecision("post_approved", idOf(article.author), {
        post: postId, locale, title: article.title, fromUser: adminId, path: publicPath,
      }));
    }
    return { publicPath };
  }

  /** Sends the article back. A live article keeps its public text. */
  async reject(postId, locale, note, adminId) {
    const reason = typeof note === "string" ? note.trim() : "";
    if (!reason) throw new BadRequestException("Tell the author what to change");
    if (reason.length > MAX_NOTE_LENGTH) {
      throw new BadRequestException(`The reason can have at most ${MAX_NOTE_LENGTH} characters`);
    }
    const article = await this._getArticle(postId, locale);
    const result = await PostReview.updateOne(
      { _id: reviewId(postId, locale), status: "pending" },
      { $set: { status: "rejected", note: reason, reviewedBy: adminId, reviewedAt: new Date() } }
    );
    if (!result.matchedCount) throw new ConflictException("This article is not waiting for review");
    await notify(() => notificationService.notifyDecision("post_rejected", idOf(article.author), {
      post: postId, locale, title: article.title, fromUser: adminId, note: reason,
    }));
  }
}

module.exports = new PostReviewService();
