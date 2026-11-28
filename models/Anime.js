import mongoose from 'mongoose';

// Video metadata schema (for videos: trailers, banner videos, episode sources)
const videoMetadataSchema = new mongoose.Schema({
  storageProvider: { type: String, enum: ['r2', 'cloudinary'], default: 'r2' },
  storageKey: String,
  publicId: String,
  fileSize: Number,
  duration: Number,
  resolution: String,
  mimeType: String,
  uploadedAt: { type: Date, default: Date.now },
}, { _id: false });

// Image metadata schema (for images: thumbnails, banners, posters)
const imageMetadataSchema = new mongoose.Schema({
  storageProvider: { type: String, enum: ['cloudinary'], default: 'cloudinary' },
  publicId: String,
  width: Number,
  height: Number,
  format: String,
  bytes: Number,
  uploadedAt: { type: Date, default: Date.now },
}, { _id: false });

// Episode source schema (sub/dub qualities)
const episodeSourceSchema = new mongoose.Schema({
  qualities: { type: Map, of: String, default: {} },
  keys: { type: Map, of: String, default: {} },
  storageProvider: { type: String, default: 'r2' },
  sizes: { type: Map, of: Number, default: {} },
  mimeTypes: { type: Map, of: String, default: {} },
}, { _id: false });

const episodeVideoMetadataSchema = new mongoose.Schema({
  url: String,
  key: String,
  storageProvider: String,
  size: Number,
  mimeType: String,
  processingStatus: { type: String, enum: ['pending', 'processing', 'completed', 'failed'], default: 'completed' },
  transcoded: { type: Boolean, default: false },
  codecInfo: {
    videoCodec: String,
    audioCodec: String,
    pixelFormat: String,
    profile: String,
    mobileCompatible: { type: Boolean, default: true }
  },
  processingError: String,
}, { _id: false });

const tmdbEpisodeMetadataSchema = new mongoose.Schema({
  seasonNumber: Number,
  episodeNumber: Number,
  title: String,
  overview: String,
  stillPath: String,
  stillUrl: String,
  runtime: Number,
  airDate: String,
  syncedAt: Date,
}, { _id: false });

const tmdbMetadataSchema = new mongoose.Schema({
  id: Number,
  mediaType: { type: String, enum: ['tv', 'movie'] },
  verified: { type: Boolean, default: false },
  matchScore: Number,
  title: String,
  originalTitle: String,
  posterPath: String,
  posterUrl: String,
  backdropPath: String,
  backdropUrl: String,
  overview: String,
  genres: [String],
  rating: Number,
  releaseDate: String,
  runtime: Number,
  numberOfSeasons: Number,
  numberOfEpisodes: Number,
  seasonNumber: Number,
  episodeOffset: { type: Number, default: 0 },
  matchedAt: Date,
  lastSyncedAt: Date,
}, { _id: false });

// Episode schema (per-episode data)
const episodeSchema = new mongoose.Schema({
  episodeNumber: { type: Number, required: true, index: true },
  language: { type: String, enum: ['sub', 'dub'], default: undefined },
  episodeTitle: { type: String, default: '' },
  thumbnail: { type: String, default: '' },
  thumbnailMetadata: { type: imageMetadataSchema, default: null },
  tmdb: { type: tmdbEpisodeMetadataSchema, default: null },
  views: { type: Number, default: 0 },
  introStart: { type: Number, default: 0 },
  introEnd: { type: Number, default: 90 },
  outroStart: { type: Number, default: 0 },
  outroEnd: { type: Number, default: 0 },
  sub: { type: episodeSourceSchema, default: () => ({ qualities: {} }) },
  dub: { type: episodeSourceSchema, default: () => ({ qualities: {} }) },
  videoMetadata: { type: Map, of: episodeVideoMetadataSchema, default: {} },
}, { timestamps: true, _id: false });

// Main Anime schema
const animeSchema = new mongoose.Schema({
  clientId: { type: Number, index: true },
  aniListId: { type: Number, index: true, sparse: true },
  tmdb: { type: tmdbMetadataSchema, default: null },

  // Content type: keeps existing anime behavior but enables Movies.
  //  - 'anime' (default): current show/series model
  //  - 'animated-movie': animated movies
  //  - 'live-movie': real-life/live-action movies
  type: { type: String, enum: ['anime', 'animated-movie', 'live-movie'], default: 'anime', index: true },

  title: { type: String, required: true },
  titleJp: String,
  rating: { type: Number, default: 0 },
  averageRating: { type: Number, default: 0 },
  ratingCount: { type: Number, default: 0 },
  views: { type: Number, default: 0 },
  year: Number,

  // kept as a numeric hint/display value
  episodes: { type: Number, default: 1 },

  genres: [String],
  status: { type: String, default: 'Airing' },
  releaseDate: { type: Date },
  releaseTime: { type: String },
  studio: String,
  image: String,
  imageMetadata: { type: imageMetadataSchema, default: null },
  banner: String,
  bannerMetadata: { type: imageMetadataSchema, default: null },
  bannerVideo: String,
  bannerVideoMetadata: { type: videoMetadataSchema, default: null },
  bannerDisplay: { type: String, default: 'image' },
  desc: String,
  featured: Boolean,
  trending: Boolean,
  premium: Boolean,
  newEpisode: Boolean,
  trailer: String,
  trailerMetadata: { type: videoMetadataSchema, default: null },

  introStart: { type: Number, default: 0 },
  introEnd: { type: Number, default: 90 },
  outroStart: { type: Number, default: 0 },
  outroEnd: { type: Number, default: 0 },

  // Per-episode sources (fixes ep2 overwriting ep1) - used for anime only
  episodesMedia: { type: [episodeSchema], default: [] },

  // Movie sources (single player). For movies we use these fields.
  movieMedia: {
    // qualities: { '1080p': url, '720p': url }
    qualities: { type: Map, of: String, default: {} },
    metadata: { type: videoMetadataSchema, default: null },
  },

  // Backwards compatible fields (existing data may use them)
  videoUrl: String,
  videoSources: {
    sub: { type: Map, of: String, default: {} },
    dub: { type: Map, of: String, default: {} },
  },
}, { timestamps: true });

// Performance indexes for instant querying and sorting
animeSchema.index({ createdAt: -1 });
animeSchema.index({ 'tmdb.id': 1 }, { sparse: true });
animeSchema.index({ featured: 1, createdAt: -1 });
animeSchema.index({ trending: 1, createdAt: -1 });
animeSchema.index({ status: 1 });
animeSchema.index({ type: 1, createdAt: -1 });
animeSchema.index({ premium: 1, createdAt: -1 });
animeSchema.index({ newEpisode: 1, createdAt: -1 });

// Method to recalculate average rating and count from individual user ratings
animeSchema.methods.recalculateRatings = async function() {
  const Rating = mongoose.model('Rating');
  const ratings = await Rating.find({ animeId: this._id.toString() });
  
  this.ratingCount = ratings.length;
  
  if (ratings.length === 0) {
    this.averageRating = 0;
  } else {
    const sum = ratings.reduce((acc, r) => acc + r.rating, 0);
    this.averageRating = Math.round((sum / ratings.length) * 10) / 10; // Round to 1 decimal place
  }
  
  await this.save();
  return { averageRating: this.averageRating, ratingCount: this.ratingCount };
};

// Create and export the model
const Anime = mongoose.models.Anime || mongoose.model('Anime', animeSchema);

export default Anime;
