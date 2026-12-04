const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const DB_DIR = "/app/polldb";

const db = new DatabaseSync(path.join(DB_DIR, "polls.db"));
db.exec("PRAGMA journal_mode = WAL;");
db.exec("PRAGMA foreign_keys = ON;");

db.exec(`
  CREATE TABLE IF NOT EXISTS watched_polls (
    poll_id TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS poll_votes (
    poll_id TEXT NOT NULL,
    voter_id TEXT NOT NULL,
    selected_options TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    timestamp INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (poll_id, voter_id),
    FOREIGN KEY (poll_id) REFERENCES watched_polls(poll_id) ON DELETE CASCADE
  );
`);

const watchStmt = db.prepare(`
  INSERT INTO watched_polls (poll_id, expires_at, created_at)
  VALUES (?, ?, ?)
  ON CONFLICT(poll_id) DO UPDATE SET
    expires_at = excluded.expires_at
`);

const activeStmt = db.prepare(`
  SELECT 1 FROM watched_polls WHERE poll_id = ? AND expires_at > ?
`);

const listWatchedStmt = db.prepare(`
  SELECT
    w.poll_id,
    w.created_at,
    w.expires_at,
    COUNT(v.voter_id) AS vote_count
  FROM watched_polls w
  LEFT JOIN poll_votes v ON v.poll_id = w.poll_id
  WHERE w.expires_at > ?
  GROUP BY w.poll_id
  ORDER BY w.created_at DESC
`);

const upsertVoteStmt = db.prepare(`
  INSERT INTO poll_votes (poll_id, voter_id, selected_options, updated_at, timestamp)
  VALUES (?, ?, ?, ?, ?)
  ON CONFLICT(poll_id, voter_id) DO UPDATE SET
    selected_options = excluded.selected_options,
    updated_at = excluded.updated_at,
    timestamp = excluded.timestamp
  WHERE excluded.timestamp > poll_votes.timestamp
`);

const deleteVoteStmt = db.prepare(`
  DELETE FROM poll_votes WHERE poll_id = ? AND voter_id = ?
`);

const getVotesStmt = db.prepare(`
  SELECT voter_id, selected_options, updated_at, timestamp
  FROM poll_votes
  WHERE poll_id = ?
`);

const cleanupWatchedStmt = db.prepare(`
  DELETE FROM watched_polls WHERE expires_at <= ?
`);

const cleanupOrphanVotesStmt = db.prepare(`
  DELETE FROM poll_votes
  WHERE poll_id NOT IN (SELECT poll_id FROM watched_polls)
`);

const deletePollStmt = db.prepare(`
  DELETE FROM watched_polls WHERE poll_id = ?
`);

const deletePollVotesStmt = db.prepare(`
  DELETE FROM poll_votes WHERE poll_id = ?
`);

/**
 * Get the unique Chat Poll ID from the poll message ID
 */
function getChatPollId(msgId) {
  let parts = msgId.split("_");
  if (parts.length >= 3) {
    return `${parts[1]}_${parts[2]}`;
  }
  return id;
}

function watchPoll(pollMsgId, ttlHours = 72) {
  const pollId = getChatPollId(pollMsgId);
  const now = Date.now();
  const expiresAt = now + Number(ttlHours) * 60 * 60 * 1000;
  watchStmt.run(pollId, expiresAt, now);

  return {
    pollId: pollId,
    createdAt: now,
    expiresAt: expiresAt,
  };
}

function getWatchedPolls() {
  const now = Date.now();
  return listWatchedStmt.all(now).map((row) => ({
    pollId: row.poll_id,
    voteCount: row.vote_count,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  }));
}

function recordVoteEvent(wahaObj) {
  let result = {
    changes: 0,
    lastInsertRowid: 0,
  };
  let reason = "";
  if (!wahaObj.payload) {
    reason = `Vote record missing payload property: ${JSON.stringify(wahaObj)}`;
  } else if (!wahaObj.payload.poll) {
    reason = `Vote record missing payload.poll property: ${JSON.stringify(wahaObj)}`;
  } else if (!wahaObj.payload.vote) {
    reason = `Vote record missing payload.vote property: ${JSON.stringify(wahaObj)}`;
  }
  if (reason) {
    return {
      ...result,
      reason: reason,
    };
  }

  const pollId = getChatPollId(wahaObj.payload.poll.id);
  const voterId = wahaObj.payload.vote.fromMe
    ? wahaObj.me.id
    : pollId.includes("@g.us")
      ? wahaObj.payload.vote.participant
      : wahaObj.payload.vote.from;
  const options = wahaObj.payload.vote.selectedOptions || [];
  const timestamp = wahaObj.payload.vote.timestamp;
  const now = Date.now();

  if (!activeStmt.get(pollId, now)) {
    return {
      ...result,
      reason: `Poll ${pollId} is not being watched`,
    };
  }

  if (options.length === 0) {
    result = deleteVoteStmt.run(pollId, voterId);
    if (result.changes === 0) {
      reason = `Vote from voter ${voterId} for poll ${pollId} not deleted because no vote was recorded in database`;
    } else {
      reason = `Successfully deleted vote from voter ${voterId} for poll ${pollId}`;
    }
  } else {
    result = upsertVoteStmt.run(
      pollId,
      voterId,
      JSON.stringify(options),
      now,
      timestamp,
    );
    if (result.changes === 0) {
      reason = `Vote from voter ${voterId} for poll ${pollId} not recorded because vote was older than the one on record`;
    } else {
      reason = `Successfully recorded vote from voter ${voterId} for poll ${pollId}`;
    }
  }
  return {
    ...result,
    reason: reason,
  };
}

function getPollVotes(pollMsgId) {
  const pollId = getChatPollId(pollMsgId);
  return getVotesStmt.all(pollId).map((row) => ({
    voter: row.voter_id,
    selectedOptions: JSON.parse(row.selected_options),
    updatedAt: row.updated_at,
    timestamp: row.timestamp,
  }));
}

function cleanupExpiredPolls() {
  const watchedInfo = cleanupWatchedStmt.run(Date.now());
  const votesInfo = cleanupOrphanVotesStmt.run();

  if (watchedInfo.changes > 0 || votesInfo.changes > 0) {
    db.exec("PRAGMA optimize;");
  }
  return {
    pollsRemoved: watchedInfo.changes,
    orphanVotesRemoved: votesInfo.changes,
  };
}

/**
 * Immediately delete a specific poll and all of its stored votes.
 */
function deletePoll(pollMsgId) {
  const pollId = getChatPollId(pollMsgId);
  const votesInfo = deletePollVotesStmt.run(pollId);
  const pollInfo = deletePollStmt.run(pollId);

  return {
    pollId,
    deleted: pollInfo.changes > 0,
    votesRemoved: votesInfo.changes,
  };
}

setInterval(cleanupExpiredPolls, 60 * 60 * 1000).unref();
cleanupExpiredPolls();

module.exports = {
  watchPoll,
  getWatchedPolls,
  recordVoteEvent,
  getPollVotes,
  deletePoll,
  cleanupExpiredPolls,
};
