const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { NodeCacheStore } = require("@cacheable/node-cache");
const { Keyv } = require("keyv");

const LIDDB_DIR = "/app/libdb";
if (!fs.existsSync(LIDDB_DIR)) {
  fs.mkdirSync(LIDDB_DIR, { recursive: true });
}

class NativeSqliteStore {
  constructor(filename) {
    this.db = new DatabaseSync(filename);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT)",
    );
    this.stmtGet = this.db.prepare("SELECT value FROM kv WHERE key = ?");
    this.stmtSet = this.db.prepare(
      "INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)",
    );
    this.stmtDel = this.db.prepare("DELETE FROM kv WHERE key = ?");
    this.stmtClear = this.db.prepare("DELETE FROM kv");
  }
  get(key) {
    const row = this.stmtGet.get(key);
    return row ? row.value : undefined;
  }
  set(key, value) {
    this.stmtSet.run(key, value);
    return true;
  }
  delete(key) {
    return this.stmtDel.run(key).changes > 0;
  }
  clear() {
    this.stmtClear.run();
  }
}

// Wrap NativeSqliteStore in Keyv
const keyv = new Keyv({
  store: new NativeSqliteStore(path.join(LIDDB_DIR, "liddb.sqlite")),
});

// Pass Keyv into NodeCacheStore
const cache = new NodeCacheStore({
  store: keyv,
  ttl: 0, // 0 = no expiration (persists indefinitely)
});
// ---- End setting up LID database ----

module.exports = cache;
