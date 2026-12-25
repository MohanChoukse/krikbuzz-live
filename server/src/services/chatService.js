const ChatMessage = require("../models/ChatMessage");
const { MAX_CHAT_MESSAGE_LENGTH } = require("../models/ChatMessage");

function validateChatMessage(rawMessage) {
  if (typeof rawMessage !== "string") {
    return {
      valid: false,
      value: null,
      message: "Message must be a text string.",
    };
  }

  const trimmed = rawMessage.trim();
  if (trimmed.length === 0) {
    return {
      valid: false,
      value: null,
      message: "Message cannot be empty.",
    };
  }

  if (trimmed.length > MAX_CHAT_MESSAGE_LENGTH) {
    return {
      valid: false,
      value: null,
      message: `Message cannot exceed ${MAX_CHAT_MESSAGE_LENGTH} characters.`,
    };
  }

  return {
    valid: true,
    value: trimmed,
    message: null,
  };
}

function formatChatMessageDTO(doc) {
  return {
    id: doc._id ? doc._id.toString() : undefined,
    matchId: doc.matchId,
    userId: doc.userId ? doc.userId.toString() : undefined,
    username: doc.username,
    message: doc.message,
    messageType: doc.messageType || "user",
    createdAt: doc.createdAt,
  };
}

async function createChatMessage({ matchId, user, message }) {
  const created = await ChatMessage.create({
    matchId,
    userId: user.id,
    username: user.name,
    message,
    messageType: "user",
  });

  return formatChatMessageDTO(created);
}

async function getRecentChatMessages(matchId, { limit = 50, before } = {}) {
  const filter = { matchId };
  if (before) {
    const parsedBefore = new Date(before);
    if (!Number.isNaN(parsedBefore.getTime())) {
      filter.createdAt = { $lt: parsedBefore };
    }
  }

  const rows = await ChatMessage.find(filter)
    .sort({ createdAt: -1 })
    .limit(limit)
    .lean();

  // Return chronologically ascending so chat displays oldest -> newest.
  rows.reverse();
  return rows.map(formatChatMessageDTO);
}

module.exports = {
  MAX_CHAT_MESSAGE_LENGTH,
  createChatMessage,
  formatChatMessageDTO,
  getRecentChatMessages,
  validateChatMessage,
};
