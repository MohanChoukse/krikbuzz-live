const mongoose = require("mongoose");

const PREDICTION_BUCKETS = ["0-5", "6-10", "11+"];

const predictionSchema = new mongoose.Schema(
  {
    matchId: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    username: {
      type: String,
      required: true,
      trim: true,
      minlength: 1,
      maxlength: 100,
    },
    cycleNumber: {
      type: Number,
      default: 1,
      min: 1,
      validate: {
        validator: Number.isInteger,
        message: "cycleNumber must be a positive integer.",
      },
    },
    innings: {
      type: Number,
      required: true,
      min: 1,
      validate: {
        validator: Number.isInteger,
        message: "innings must be a positive integer.",
      },
    },
    // 0-based over index matching Ball.over (e.g., over 0 = first over 0.1..0.6).
    over: {
      type: Number,
      required: true,
      min: 0,
      validate: {
        validator: Number.isInteger,
        message: "over must be a non-negative integer.",
      },
    },
    bucket: {
      type: String,
      required: true,
      enum: PREDICTION_BUCKETS,
    },
    scored: {
      type: Boolean,
      required: true,
      default: false,
    },
    actualRuns: {
      type: Number,
      default: null,
      min: 0,
    },
    actualBucket: {
      type: String,
      enum: [null, ...PREDICTION_BUCKETS],
      default: null,
    },
    pointsAwarded: {
      type: Number,
      required: true,
      default: 0,
      enum: [0, 3, 10],
    },
    isExact: {
      type: Boolean,
      required: true,
      default: false,
    },
    scoredAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
    versionKey: false,
  },
);

// Prevent duplicate predictions for the same user, match, cycle, innings, and over even under concurrency.
predictionSchema.index(
  { matchId: 1, cycleNumber: 1, userId: 1, innings: 1, over: 1 },
  { unique: true },
);
predictionSchema.index({ matchId: 1, cycleNumber: 1, innings: 1, over: 1, scored: 1 });
predictionSchema.index({ matchId: 1, userId: 1 });

const Prediction =
  mongoose.models.Prediction || mongoose.model("Prediction", predictionSchema);

const LEGACY_UNIQUE_INDEX_NAME = "matchId_1_userId_1_innings_1_over_1";

/**
 * Safely drops the pre-cycle unique index (if present) and creates the
 * cycle-aware unique index without deleting or modifying any Prediction documents.
 */
async function ensurePredictionCycleIndex() {
  const indexes = await Prediction.collection.indexes().catch(() => []);
  const hasLegacy = indexes.some((idx) => idx.name === LEGACY_UNIQUE_INDEX_NAME);
  if (hasLegacy) {
    await Prediction.collection.dropIndex(LEGACY_UNIQUE_INDEX_NAME).catch(() => {});
  }
  await Prediction.init();
}

module.exports = Prediction;
module.exports.PREDICTION_BUCKETS = PREDICTION_BUCKETS;
module.exports.ensurePredictionCycleIndex = ensurePredictionCycleIndex;
