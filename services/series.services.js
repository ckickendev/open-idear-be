const { default: mongoose } = require("mongoose");
const { Service } = require("../core");
const { ServerException, BadRequestException, ForbiddenException, NotFoundException } = require("../exceptions");
const { Series, Post } = require("../models");
const { default: slugify } = require("slugify");
const { PUBLIC_AUTHOR_SELECT } = require("../utils/articleContract");
const { isAdminUser } = require("../middlewares/auth.middleware");

class SeriesService extends Service {
    /** Loads a series for a change, allowing only its owner or an admin. */
    async _getEditableSeries(seriesId, user) {
        if (!mongoose.isValidObjectId(seriesId)) {
            throw new BadRequestException("A valid seriesId is required");
        }
        const series = await Series.findById(seriesId);
        if (!series) {
            throw new NotFoundException("Series not found");
        }
        const isOwner = Boolean(user?._id) && String(series.user) === String(user._id);
        if (!isOwner && !isAdminUser(user)) {
            throw new ForbiddenException("You are not the owner of this series");
        }
        return series;
    }

    /** Only the owner or an admin may add a post. Posts already in the series are left alone. */
    async assertCanAddPost(seriesId, postId, user) {
        const alreadyAdded =
            mongoose.isValidObjectId(seriesId) && (await Series.exists({ _id: seriesId, posts: postId }));
        if (!alreadyAdded) {
            await this._getEditableSeries(seriesId, user);
        }
    }

    async getAll() {
        const series = await Series.find({ del_flag: 0 }).populate('user', PUBLIC_AUTHOR_SELECT);
        return series;
    }

    async getSeriesByUser(id) {
        if (!id) {
            throw new NotFoundException("User not found");
        }
        try {
            const series = await Series.find({ user: id, del_flag: 0 })
                .populate('user', PUBLIC_AUTHOR_SELECT)
                .populate({ path: 'posts', match: { published: true, del_flag: 0 }, select: 'title slug' })
                .populate('image', 'url description');

            return series;
        } catch (error) {
            console.log('error', error);
            throw new ServerException("error");
        }

    }

    async getMarkedByUser(userId) {
        if (!userId) {
            throw new NotFoundException("User not found");
        }
        try {
            const series = await Series.find({ marked: userId, del_flag: 0 })
                .populate('user', PUBLIC_AUTHOR_SELECT)
                .populate({ path: 'posts', match: { published: true, del_flag: 0 }, select: 'title slug' })
                .populate('image', 'url description');
            return series;
        } catch (error) {
            console.log('error', error);
            throw new ServerException("error when get marked series");
        }
    }

    async getHotSeries() {
        try {
            let MAX_HOT_SERIES = 4;
            const hotSeries = [];
            // Get posts from this week
            const now = new Date();
            const sevenDaysAgo = new Date();
            sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7); // 7 days ago

            const series = await Series.find({
                del_flag: 0,
                updatedAt: {
                    $gte: sevenDaysAgo,
                    $lte: now
                }
            })
                .populate('user', PUBLIC_AUTHOR_SELECT)
                .populate({
                    path: 'posts',
                    match: {
                        published: true,
                        del_flag: 0,
                        updatedAt: {
                            $gte: sevenDaysAgo,
                            $lte: now
                        }
                    },
                    select: 'views likes comments'
                })
                .populate('image', 'url description')
                .lean();

            for (const serie of series) {
                let hotScore = 0;
                if (serie.posts) {
                    serie.posts.forEach(post => {
                        hotScore += (post.views || 0) + (post.likes ? post.likes.length * 2 : 0) + (post.comments ? post.comments.length * 3 : 0);
                    });
                }
                hotSeries.push({ series: serie, hotScore });
            }

            let result = hotSeries
                .sort((a, b) => b.hotScore - a.hotScore)
                .slice(0, MAX_HOT_SERIES)
                .map(item => item.series);

            if (result.length === 0) {
                result = await Series.find({ del_flag: 0 })
                    .sort({ updatedAt: -1 })
                    .limit(5)
                    .populate('user', PUBLIC_AUTHOR_SELECT)
                    .populate('image', 'url description')
                    .lean();
            }

            return result;

        } catch (error) {
            console.log('error', error);
            throw new ServerException("error when get hot series");
        }
    };

    async getSeriesBySlug(slug) {
        if (!slug) {
            throw new BadRequestException("Slug is required");
        }
        try {
            const series = await Series.findOne({ slug: slug, del_flag: 0 })
                .populate('user', PUBLIC_AUTHOR_SELECT)
                .populate({
                    path: 'posts',
                    match: { published: true, del_flag: 0 },
                    select: 'title slug image category',
                    populate: [
                        {
                            path: 'category',
                            select: 'name slug' // fields from category
                        },
                        {
                            path: 'image',
                            select: 'url description' // fields from image
                        }
                    ]
                })
                .populate('image', 'url description');
            if (!series) {
                throw new NotFoundException("Series not found");
            }
            return series;
        } catch (error) {
            console.log('error', error);
            throw new ServerException("error");
        }
    }

    async enroll(seriesId, userId) {
        if (!seriesId || !userId) {
            throw new BadRequestException("seriesId and userId are required");
        }
        try {
            const series = await Series.findById(seriesId);
            if (!series) {
                throw new NotFoundException("Series not found");
            }
            if (!series.enrolledUsers.includes(userId)) {
                series.enrolledUsers.push(userId);
                await series.save();
            }
            return series;
        } catch (error) {
            console.log('error', error);
            throw new ServerException("error enrolling user");
        }
    }

    async updatePrice(seriesId, price, user) {
        if (!seriesId || price === undefined) {
            throw new BadRequestException("seriesId and price are required");
        }
        const series = await this._getEditableSeries(seriesId, user);
        try {
            series.price = price;
            await series.save();
            return series;
        } catch (error) {
            console.log('error', error);
            throw new ServerException("error updating price");
        }
    }

    async getAnotherSeriesBySlug(slug) {
        if (!slug) {
            throw new BadRequestException("Slug is required");
        }
        try {
            const currentSeries = await Series.findOne({ slug: slug, del_flag: 0 });
            if (!currentSeries) {
                throw new NotFoundException("Series not found");
            }
            const userId = currentSeries.user;
            const anotherSeries = await Series.find({
                user: userId,
                del_flag: 0,
                _id: { $ne: currentSeries._id } // Exclude the current series
            })
                .limit(10)
                .populate('user', PUBLIC_AUTHOR_SELECT)
                .populate({ path: 'posts', match: { published: true, del_flag: 0 }, select: 'title slug' })
                .populate('image', 'url description');
            return anotherSeries;
        } catch (error) {
            console.log('error', error);
            throw new ServerException("error");
        }
    }

    async createSeries({ title, slug, userId }) {
        if (!title || !slug || !userId) {
            throw new BadRequestException("Title, slug and userId are required");
        }
        try {
            const series = await Series.create({
                _id: new mongoose.Types.ObjectId(),
                title,
                slug,
                description: "",
                user: userId,
                posts: [],
                marked: [],
                del_flag: 0,
            });
            return series;
        } catch (error) {
            console.log('error', error);
            throw new ServerException("error");
        }
    }

    async editSeries(seriesId, { title, description, image }, user) {
        if (!seriesId) {
            throw new BadRequestException("seriesId is required");
        }
        const series = await this._getEditableSeries(seriesId, user);
        try {
            if (title) series.title = title;
            if (description) series.description = description;
            if (image) {
                series.image = image._id;
            }

            await series.save();
            return series;
        } catch (error) {
            console.log('error when update series', error);
            throw new ServerException("Error when update series");
        }
    }

    updateSeries = async (_id, title, description, user) => {
        if (!_id) {
            throw new BadRequestException("seriesId is required");
        }
        const series = await this._getEditableSeries(_id, user);
        try {
            if (title) {
                series.title = title;
                series.slug = slugify(title, {
                    lower: true,
                    strict: true,
                });
            }
            if (description) series.description = description;

            await series.save();
            return series.populate('user', 'username name avatar');
        } catch (error) {
            console.log('error when update series', error);
            throw new ServerException("Error when update series");
        }
    };

    async markedSeries(seriesId, userId) {
        if (!seriesId || !userId) {
            throw new BadRequestException("seriesId and userId are required");
        }
        try {
            const series = await Series.findById(seriesId);
            if (!series) {
                throw new NotFoundException("Series not found");
            }
            const isMarked = series.marked.includes(userId);
            if (isMarked) {
                // Unmark the series
                series.marked.pull(userId);
            } else {
                // Mark the series
                series.marked.push(userId);
            }
            await series.save();
            return !isMarked;
        } catch (error) {
            console.log('error', error);
            throw new ServerException("error");
        }
    }

    async deleteSeries(seriesId, user) {
        if (!seriesId) {
            throw new BadRequestException("seriesId is required");
        }
        const series = await this._getEditableSeries(seriesId, user);
        try {
            // Soft delete: set del_flag to 1

            series.del_flag = 1;
            await series.save();
        } catch (error) {
            console.log('error when delete series', error);
            throw new ServerException("Error when delete series");
        }
    }
}

module.exports = new SeriesService();
