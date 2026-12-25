const mongoose = require("mongoose");

const EXTRA_TYPES = ["none", "wide", "no-ball", "bye", "leg-bye"];
const WICKET_TYPES = [
  "bowled",
  "caught",
  "lbw",
  "run-out",
  "stumped",
  "hit-wicket",
];

const ballSchema = new mongoose.Schema(
  {
    matchId: {
      type: String,
      required: true,
      trim: true,
      index: true,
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
    batter: {
      type: String,
      required: true,
      trim: true,
      minlength: 1,
      maxlength: 100,
    },
    bowler: {
      type: String,
      required: true,
      trim: true,
      minlength: 1,
      maxlength: 100,
    },
    runs: {
      type: Number,
      required: true,
      min: 0,
      default: 0,
      validate: {
        validator: Number.isInteger,
        message: "runs must be a non-negative integer.",
      },
    },
    extras: {
      type: Number,
      required: true,
      min: 0,
      default: 0,
      validate: {
        validator: Number.isInteger,
        message: "extras must be a non-negative integer.",
      },
    },
    extraType: {
      type: String,
      required: true,
      enum: EXTRA_TYPES,
      default: "none",
    },
    wicket: {
      type: Boolean,
      required: true,
      default: false,
    },
    wicketType: {
      type: String,
      default: null,
      validate: {
        validator(value) {
          if (this.wicket) {
            return WICKET_TYPES.includes(value);
          }
          return value === null || value === undefined;
        },
        message:
          "wicketType must be a valid dismissal type when wicket is true, and null otherwise.",
      },
    },
    legalDelivery: {
      type: Boolean,
      required: true,
    },
    totalRuns: {
      type: Number,
      required: true,
      min: 0,
      validate: {
        validator: Number.isInteger,
        message: "totalRuns must be a non-negative integer.",
      },
    },
    timestamp: {
      type: Date,
      required: true,
      default: Date.now,
    },
  },
  {
    versionKey: false,
  },
);

ballSchema.pre("validate", function validateBallConsistency() {
  if (typeof this.runs === "number" && typeof this.extras === "number") {
    if (this.totalRuns === undefined || this.totalRuns === null) {
      this.totalRuns = this.runs + this.extras;
    } else if (this.totalRuns !== this.runs + this.extras) {
      this.invalidate("totalRuns", "totalRuns must equal runs + extras.");
    }
  }

  const expectedLegal =
    this.extraType !== "wide" && this.extraType !== "no-ball";
  if (this.legalDelivery === undefined || this.legalDelivery === null) {
    this.legalDelivery = expectedLegal;
  } else if (this.legalDelivery !== expectedLegal) {
    this.invalidate(
      "legalDelivery",
      "legalDelivery must be false for wides and no-balls, and true otherwise.",
    );
  }

  if (!this.wicket) {
    this.wicketType = null;
  }
});

// Prevent duplicate (matchId, seq) records at the database level.
ballSchema.index({ matchId: 1, seq: 1 }, { unique: true });
ballSchema.index({ matchId: 1, innings: 1, seq: 1 });
ballSchema.index({ matchId: 1, cycleNumber: 1, innings: 1, seq: 1 });

const Ball = mongoose.models.Ball || mongoose.model("Ball", ballSchema);

module.exports = Ball;
module.exports.EXTRA_TYPES = EXTRA_TYPES;
module.exports.WICKET_TYPES = WICKET_TYPES;
