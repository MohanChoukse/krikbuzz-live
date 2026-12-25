const mongoose = require("mongoose");

const MILESTONE_TYPES = ["innings_1", "innings_2", "match"];
const SUMMARY_STATUSES = ["pending", "completed", "failed"];

const matchSummarySchema = new mongoose.Schema(
  {
    matchId: {
      type: String,
      required: true,
      trim: true,
      index: true,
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
    milestoneType: {
      type: String,
      required: true,
      enum: MILESTONE_TYPES,
    },
    innings: {
      type: Number,
      default: null,
      validate: {
        validator(value) {
          return value === null || (Number.isInteger(value) && value >= 1);
        },
        message: "innings must be null or a positive integer.",
      },
    },
    summary: {
      type: String,
      default: "",
      trim: true,
      maxlength: 1200,
    },
    highlights: {
      type: [String],
      default: [],
    },
    turningPoint: {
      type: String,
      default: "",
      trim: true,
      maxlength: 400,
    },
    topPerformances: {
      type: String,
      default: "",
      trim: true,
      maxlength: 400,
    },
    status: {
      type: String,
      required: true,
      enum: SUMMARY_STATUSES,
      default: "pending",
    },
    errorCode: {
      type: String,
      default: null,
      trim: true,
    },
    provider: {
      type: String,
      default: null,
      trim: true,
    },
    model: {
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

matchSummarySchema.index(
  { matchId: 1, cycleNumber: 1, milestoneType: 1 },
  { unique: true },
);

const MatchSummary =
  mongoose.models.MatchSummary ||
  mongoose.model("MatchSummary", matchSummarySchema);

module.exports = MatchSummary;
module.exports.MILESTONE_TYPES = MILESTONE_TYPES;
module.exports.SUMMARY_STATUSES = SUMMARY_STATUSES;