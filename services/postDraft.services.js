const { isDeepStrictEqual } = require("util");
const { PostDraft, Media, Category, Tag } = require("../models");
const { normalizeSeoMetadata, coverFromHero } = require("../utils/articleContract");

const LOCALES = ["en", "vi"];
/** Stored on the parent post, so a change is public as soon as any language version is. */
const SHARED_FIELDS = ["category", "tags", "hero", "image"];
/** Saved with the draft, but not a change to the article on their own. */
const SECONDARY_FIELDS = ["text", "aiContext", "contentVersion"];

const draftId = (postId, locale) => `${postId}:${locale}`;
const plain = (value) => (value === undefined || value === null ? null : JSON.parse(JSON.stringify(value)));
const same = (a, b) => isDeepStrictEqual(plain(a) ?? "", plain(b) ?? "");

async function coverUrl(post, translation) {
  if (post.image) {
    const media = await Media.findById(post.image).select("url").lean();
    if (media?.url) return media.url;
  }
  return post.hero?.image?.src || translation?.hero?.image?.src || "";
}

/** The fields that really differ from the published article. Empty when nothing does. */
async function keepRealChanges(changes, post, translation) {
  const live = translation || post;
  const kept = {};
  const isCoverChange = "hero" in changes || "image" in changes;
  const cover = isCoverChange ? await coverUrl(post, translation) : "";
  const nextCover = changes.hero?.image?.src;
  let hasChange = false;

  for (const [field, value] of Object.entries(changes)) {
    let unchanged;
    let counts = !SECONDARY_FIELDS.includes(field);
    if (field === "hero") {
      unchanged = same(value, live.hero);
      // The editor builds the hero from the title and description: only the picture is a change of its own
      counts = nextCover !== undefined && nextCover !== cover;
    } else if (field === "image") {
      unchanged = value === null ? !cover : same(value, post.image);
    } else if (field === "category") {
      unchanged = same(value, post.category);
    } else if (field === "tags") {
      unchanged = same(value, post.tags || []);
    } else if (field === "seo") {
      unchanged = same(value, normalizeSeoMetadata(plain(live.seo) || undefined));
    } else {
      unchanged = same(value, live[field]);
    }
    if (unchanged) continue;
    kept[field] = value;
    hasChange = hasChange || counts;
  }
  return hasChange ? kept : {};
}

async function getDraft(postId, locale) {
  return PostDraft.findById(draftId(postId, locale)).lean();
}

/**
 * Adds changes to the draft, or removes the draft when it no longer differs from the live article.
 * @param {{ post: any, translation: any, locale: string, changes: Record<string, any>, sharedOnly?: boolean, restoredFrom?: string }} params
 *   sharedOnly: this language version is not live yet, so only the fields it shares with a live one wait here
 * @returns {Promise<Record<string, any> | null>} what is waiting to be published
 */
async function saveDraft({ post, translation, locale, changes, sharedOnly = false, restoredFrom }) {
  const previous = (await getDraft(post._id, locale))?.changes || {};
  const merged = { ...previous };
  // The cover is stored in two fields that must describe the same picture
  if ("hero" in changes || "image" in changes) {
    delete merged.hero;
    delete merged.image;
  }
  Object.assign(merged, changes);
  const wanted = sharedOnly
    ? Object.fromEntries(Object.entries(merged).filter(([field]) => SHARED_FIELDS.includes(field)))
    : merged;
  const kept = await keepRealChanges(wanted, post, translation);

  const _id = draftId(post._id, locale);
  if (Object.keys(kept).length === 0) {
    await PostDraft.deleteOne({ _id });
    return null;
  }
  await PostDraft.updateOne(
    { _id },
    { $set: { postId: post._id, locale, changes: kept, ...(restoredFrom && { restoredFrom }) } },
    { upsert: true }
  );
  return kept;
}

/** Shows the draft instead of the live article. For the author's editor only. */
async function overlayDraft(post, draft) {
  const { category, tags, image, ...content } = draft.changes;
  const result = { ...post, ...content };
  if (post.translation) result.translation = { ...post.translation, ...content };
  if (category !== undefined) {
    result.category = category ? await Category.findById(category).select("name slug").lean() : null;
  }
  if (tags !== undefined) {
    result.tags = await Tag.find({ _id: { $in: tags } }).select("name").lean();
  }
  if (image) {
    result.image = await Media.findById(image).select("url description").lean();
  } else if (image === null || content.hero?.image?.src) {
    result.image = coverFromHero([content.hero], result.title);
  }
  return result;
}

async function deleteDrafts(postIds) {
  const ids = postIds.flatMap((postId) => LOCALES.map((locale) => draftId(postId, locale)));
  return PostDraft.deleteMany({ _id: { $in: ids } });
}

/** Removes a draft that has been published, unless it was saved again in the meantime. */
async function deletePublishedDraft(draft) {
  return PostDraft.deleteOne({ _id: draft._id, updatedAt: draft.updatedAt });
}

module.exports = { LOCALES, draftId, getDraft, saveDraft, overlayDraft, deleteDrafts, deletePublishedDraft };
