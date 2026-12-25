const mongoose = require("mongoose");

const teamSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
    },
    shortName: {
      type: String,
      required: true,
      trim: true,
      uppercase: true,
      maxlength: 5,
    },
    players: {
      type: [String],
      default: [],
    },
  },
  { _id: false },
);

const extrasSchema = new mongoose.Schema(
  {
    total: { type: Number, default: 0, min: 0 },
    wides: { type: Number, default: 0, min: 0 },
    noBalls: { type: Number, default: 0, min: 0 },
    byes: { type: Number, default: 0, min: 0 },
    legByes: { type: Number, default: 0, min: 0 },
  },
  { _id: false },
);

const matchSchema = new mongoose.Schema(
  {
    matchId: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      immutable: true,
    },
    title: {
      type: String,
      required: true,
      trim: true,
    },
    format: {
      type: String,
      default: "T20",
      trim: true,
    },
    venue: {
      type: String,
      default: "Melbourne Cricket Ground",
      trim: true,
    },
    teams: {
      home: { type: teamSchema, required: true },
      away: { type: teamSchema, required: true },
    },
    status: {
      type: String,
      enum: ["upcoming", "live", "completed"],
      default: "live",
    },
    continuousCycles: {
      type: Boolean,
      default: false,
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
    lastCompletedCycleResult: {
      type: String,
      default: null,
      trim: true,
    },
    maxInnings: {
      type: Number,
      default: 2,
      min: 1,
    },
    maxOvers: {
      type: Number,
      default: 20,
      min: 1,
    },
    currentInnings: {
      type: Number,
      default: 1,
      min: 1,
    },
    firstInningsScore: {
      type: Number,
      default: null,
      min: 0,
    },
    target: {
      type: Number,
      default: null,
      min: 1,
    },
    result: {
      type: String,
      default: null,
      trim: true,
    },
    score: {
      type: Number,
      default: 0,
      min: 0,
    },
    wickets: {
      type: Number,
      default: 0,
      min: 0,
    },
    legalBalls: {
      type: Number,
      default: 0,
      min: 0,
    },
    currentOver: {
      type: String,
      default: "0.0",
    },
    currentRunRate: {
      type: Number,
      default: 0,
      min: 0,
    },
    extras: {
      type: extrasSchema,
      default: () => ({}),
    },
    battingTeam: {
      type: String,
      required: true,
      trim: true,
    },
    bowlingTeam: {
      type: String,
      required: true,
      trim: true,
    },
    currentBatsman: {
      type: String,
      required: true,
      trim: true,
    },
    nonStriker: {
      type: String,
      default: "",
      trim: true,
    },
    currentBowler: {
      type: String,
      required: true,
      trim: true,
    },
    lastSeq: {
      type: Number,
      default: 0,
      min: 0,
    },
  },
  {
    timestamps: true,
  },
);

const Match = mongoose.models.Match || mongoose.model("Match", matchSchema);

module.exports = Match;
