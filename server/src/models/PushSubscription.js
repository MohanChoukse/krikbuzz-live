const mongoose = require("mongoose");

const pushSubscriptionSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    endpoint: {
      type: String,
      required: true,
      trim: true,
    },
    keys: {
      p256dh: {
        type: String,
        required: true,
        trim: true,
      },
      auth: {
        type: String,
        required: true,
        trim: true,
      },
    },
    matchIds: {
      type: [String],
      default: [],
    },
    allMatches: {
      type: Boolean,
      default: false,
    },
    userAgent: {
      type: String,
      default: "",
      maxlength: 200,
    },
  },
  {
    timestamps: true,
  },
);

pushSubscriptionSchema.index({ userId: 1, endpoint: 1 }, { unique: true });
pushSubscriptionSchema.index({ endpoint: 1 });
pushSubscriptionSchema.index({ matchIds: 1 });

module.exports = mongoose.model("PushSubscription", pushSubscriptionSchema);
