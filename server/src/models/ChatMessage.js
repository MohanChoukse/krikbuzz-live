const mongoose = require("mongoose");

const MAX_CHAT_MESSAGE_LENGTH = 500;

const chatMessageSchema = new mongoose.Schema(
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
    message: {
      type: String,
      required: true,
      trim: true,
      minlength: 1,
      maxlength: MAX_CHAT_MESSAGE_LENGTH,
    },
    messageType: {
      type: String,
      enum: ["user", "system"],
      default: "user",
    },
  },
  {
    timestamps: { createdAt: true, updatedAt: false },
    versionKey: false,
  },
);

chatMessageSchema.index({ matchId: 1, createdAt: -1 });

const ChatMessage =
  mongoose.models.ChatMessage ||
  mongoose.model("ChatMessage", chatMessageSchema);

module.exports = ChatMessage;
module.exports.MAX_CHAT_MESSAGE_LENGTH = MAX_CHAT_MESSAGE_LENGTH;
