const mongoose = require("mongoose");

const COMMENTARY_STATUSES = ["pending", "processing", "completed", "failed"];

const commentarySchema = new mongoose.Schema(
  {
    matchId: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },
    ballId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Ball",
      required: true,
    },
    seq: {
      type: Number,
      required: true,
      min: 1,
      validate: {
        validator: Number.isInteger,
        message: "seq must be a positive integer.",
      },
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
    over: {
      type: Number,
      required: true,
      min: 0,
      validate: {
        validator: Number.isInteger,
        message: "over must be a non-negative integer.",
      },
    },
    ball: {
      type: Number,
      required: true,
      min: 1,
      max: 6,
      validate: {
        validator: Number.isInteger,
        message: "ball must be an integer between 1 and 6.",
      },
    },
    text: {
      type: String,
      default: "",
      trim: true,
      maxlength: 600,
    },
    fallbackText: {
      type: String,
      default: "",
      trim: true,
      maxlength: 400,
    },
    isFallback: {
      type: Boolean,
      default: false,
    },
    credentialLabel: {
      type: String,
      enum: ["Commentary Primary", "Commentary Fallback", null],
      default: null,
    },
    priority: {
      type: Number,
      default: 10,
    },
    status: {
      type: String,
      required: true,
      enum: COMMENTARY_STATUSES,
      default: "pending",
    },
    attempts: {
      type: Number,
      required: true,
      default: 0,
      min: 0,
    },
    errorCode: {
      type: String,
      default: null,
      trim: true,
    },
    generatedAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
    versionKey: false,
  },
);

// Strictly one commentary record per ball/sequence per match.
commentarySchema.index({ matchId: 1, seq: 1 }, { unique: true });
commentarySchema.index({ matchId: 1, ballId: 1 }, { unique: true });
commentarySchema.index({ matchId: 1, seq: -1 });

const Commentary =
  mongoose.models.Commentary || mongoose.model("Commentary", commentarySchema);

module.exports = Commentary;
module.exports.COMMENTARY_STATUSES = COMMENTARY_STATUSES;
