const mongoose = require("mongoose");

const notificationDeliverySchema = new mongoose.Schema(
  {
    eventKey: {
      type: String,
      required: true,
      unique: true,
      trim: true,
    },
    matchId: {
      type: String,
      required: true,
      index: true,
    },
    eventType: {
      type: String,
      enum: ["wicket", "match_started", "innings_completed", "match_completed"],
      required: true,
    },
    status: {
      type: String,
      enum: ["pending", "sent", "failed"],
      default: "pending",
    },
    sentCount: {
      type: Number,
      default: 0,
    },
    failedCount: {
      type: Number,
      default: 0,
    },
  },
  {
    timestamps: true,
  },
);

module.exports = mongoose.model(
  "NotificationDelivery",
  notificationDeliverySchema,
);
