const mongoose = require("mongoose");

const commentaryBackfillStateSchema = new mongoose.Schema(
  {
    matchId: {
      type: String,
      required: true,
      trim: true,
    },
    status: {
      type: String,
      required: true,
      enum: ["running", "paused", "completed", "failed"],
      default: "paused",
    },
    cursorSeq: {
      type: Number,
      default: 0,
      min: 0,
    },
    batchSize: {
      type: Number,
      default: 20,
      min: 1,
      max: 50,
    },
    targetBallCount: {
      type: Number,
      default: 0,
      min: 0,
    },
    scannedBalls: {
      type: Number,
      default: 0,
      min: 0,
    },
    jobsCreated: {
      type: Number,
      default: 0,
      min: 0,
    },
    leaseToken: {
      type: String,
      default: null,
      select: false,
    },
    leaseUntil: {
      type: Date,
      default: null,
    },
    lastError: {
      type: String,
      default: null,
      maxlength: 120,
    },
    startedAt: {
      type: Date,
      default: null,
    },
    completedAt: {
      type: Date,
      default: null,
    },
  },
  { timestamps: true, versionKey: false },
);

commentaryBackfillStateSchema.index({ matchId: 1 }, { unique: true });
commentaryBackfillStateSchema.index({ status: 1, leaseUntil: 1 });

module.exports =
  mongoose.models.CommentaryBackfillState ||
  mongoose.model("CommentaryBackfillState", commentaryBackfillStateSchema);
