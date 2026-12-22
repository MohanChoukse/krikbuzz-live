const mongoose = require("mongoose");

const sequenceCounterSchema = new mongoose.Schema(
  {
    _id: {
      type: String,
      required: true,
    },
    seq: {
      type: Number,
      required: true,
      default: 0,
      min: 0,
    },
  },
  {
    versionKey: false,
  },
);

const SequenceCounter =
  mongoose.models.SequenceCounter ||
  mongoose.model("SequenceCounter", sequenceCounterSchema);

function getCounterKey(matchId) {
  return `ball_seq:${matchId}`;
}

/**
 * Ensures the atomic counter is at least `minSeq` without ever lowering it.
 * Safe under concurrent restarts/initializations.
 */
async function syncSequenceFloor(matchId, minSeq) {
  const floor = Math.max(0, Math.floor(Number(minSeq) || 0));
  const key = getCounterKey(matchId);

  try {
    return await SequenceCounter.findOneAndUpdate(
      { _id: key },
      { $max: { seq: floor } },
      { upsert: true, returnDocument: "after" },
    );
  } catch (error) {
    // Handle concurrent first-time upsert race cleanly.
    if (error && error.code === 11000) {
      return SequenceCounter.findOneAndUpdate(
        { _id: key },
        { $max: { seq: floor } },
        { returnDocument: "after" },
      );
    }
    throw error;
  }
}

/**
 * Atomically increments and returns the next sequence number for a match.
 * MongoDB guarantees uniqueness even under concurrent callers or multiple instances.
 */
async function getNextSequence(matchId) {
  const key = getCounterKey(matchId);

  try {
    const doc = await SequenceCounter.findOneAndUpdate(
      { _id: key },
      { $inc: { seq: 1 } },
      { upsert: true, returnDocument: "after" },
    );
    return doc.seq;
  } catch (error) {
    // Rare race when two concurrent callers upsert a brand-new counter doc simultaneously.
    if (error && error.code === 11000) {
      const doc = await SequenceCounter.findOneAndUpdate(
        { _id: key },
        { $inc: { seq: 1 } },
        { returnDocument: "after" },
      );
      return doc.seq;
    }
    throw error;
  }
}

module.exports = SequenceCounter;
module.exports.getCounterKey = getCounterKey;
module.exports.getNextSequence = getNextSequence;
module.exports.syncSequenceFloor = syncSequenceFloor;
