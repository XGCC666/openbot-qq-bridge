import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { bridgeError } from './local-scripts.mjs';

const PENDING_TTL = 24 * 60 * 60 * 1000;
const PENDING_LIMIT = 40;
const SEEN_TTL = 24 * 60 * 60 * 1000;

export class BridgeState {
  #db;

  constructor(dataDir) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(join(dataDir, 'bridge.sqlite'), { timeout: 1_000 });
    try {
      db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = FULL;
        CREATE TABLE IF NOT EXISTS bots (
          appId TEXT PRIMARY KEY NOT NULL,
          agentId TEXT NOT NULL UNIQUE,
          enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1))
        ) STRICT;
        CREATE TABLE IF NOT EXISTS allowed (
          appId TEXT NOT NULL REFERENCES bots(appId) ON DELETE CASCADE,
          kind TEXT NOT NULL CHECK (kind IN ('c2c', 'group')),
          targetId TEXT NOT NULL,
          senderId TEXT NOT NULL,
          grantId TEXT NOT NULL,
          CHECK (kind <> 'c2c' OR senderId = targetId),
          PRIMARY KEY (appId, kind, targetId, senderId)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS pending (
          appId TEXT NOT NULL REFERENCES bots(appId) ON DELETE CASCADE,
          kind TEXT NOT NULL,
          targetId TEXT NOT NULL,
          senderId TEXT NOT NULL,
          seenAt INTEGER NOT NULL,
          PRIMARY KEY (appId, kind, targetId, senderId)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS pending_age ON pending(appId, seenAt DESC);
        CREATE TABLE IF NOT EXISTS seen (
          appId TEXT NOT NULL,
          fingerprint TEXT NOT NULL,
          seenAt INTEGER NOT NULL,
          PRIMARY KEY (appId, fingerprint)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS seen_age ON seen(seenAt);
      `);
      this.#db = db;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  close() {
    this.#db.close();
  }

  #atomic(write) {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const result = write();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  bots() {
    return this.#db.prepare('SELECT * FROM bots ORDER BY appId').all();
  }

  bot(appId) {
    return this.#db.prepare('SELECT * FROM bots WHERE appId = ?').get(appId);
  }

  requireBot(appId) {
    const bot = this.bot(appId);
    if (!bot) throw bridgeError('bot_not_found');
    return bot;
  }

  bind(appId, agentId) {
    this.#atomic(() => {
      const existing = this.bot(appId);
      if (existing?.agentId === agentId) return;
      if (existing || this.#db.prepare('SELECT 1 FROM bots WHERE agentId = ?').get(agentId)) {
        throw bridgeError('binding_conflict');
      }
      this.#db.prepare('INSERT INTO bots (appId, agentId) VALUES (?, ?)').run(appId, agentId);
    });
  }

  setEnabled(appId, enabled) {
    const result = this.#db.prepare('UPDATE bots SET enabled = ? WHERE appId = ?').run(Number(enabled), appId);
    if (!result.changes) throw bridgeError('bot_not_found');
  }

  rebindPaused(appId, previousAgentId, agentId) {
    this.#atomic(() => {
      const bot = this.requireBot(appId);
      if (bot.enabled || bot.agentId !== previousAgentId) throw bridgeError('binding_changed_or_enabled');
      if (previousAgentId === agentId) return;
      if (this.#db.prepare('SELECT 1 FROM bots WHERE agentId = ?').get(agentId)) throw bridgeError('binding_conflict');
      this.#db.prepare('UPDATE bots SET agentId = ? WHERE appId = ?').run(agentId, appId);
    });
  }

  remove(appId) {
    this.#db.prepare('DELETE FROM bots WHERE appId = ?').run(appId);
  }

  allowed(appId) {
    return this.#db.prepare(`
      SELECT kind, targetId, senderId FROM allowed WHERE appId = ? ORDER BY senderId
    `).all(appId).map((row) => ({ ...row }));
  }

  pending(appId, now) {
    return this.#db.prepare(`
      SELECT kind, targetId, senderId FROM pending WHERE appId = ? AND seenAt > ?
      ORDER BY seenAt DESC, kind, targetId, senderId
    `).all(appId, now - PENDING_TTL).map((row) => ({ ...row }));
  }

  grant(route) {
    const { appId, kind, targetId, senderId } = route;
    return this.#db.prepare(`
      SELECT grantId FROM allowed WHERE appId = ? AND kind = ? AND targetId = ? AND senderId = ?
    `).get(appId, kind, targetId, senderId)?.grantId;
  }

  allow(route, now) {
    const { appId, kind, targetId, senderId } = route;
    this.#atomic(() => {
      this.requireBot(appId);
      if (this.grant(route)) return;
      const other = this.#db.prepare('SELECT kind, targetId FROM allowed WHERE appId = ? LIMIT 1').get(appId);
      if (other && (other.kind !== kind || other.targetId !== targetId)) throw bridgeError('conversation_conflict');
      if (!this.#db.prepare(`
        SELECT 1 FROM pending WHERE appId = ? AND kind = ? AND targetId = ? AND senderId = ? AND seenAt > ?
      `).get(appId, kind, targetId, senderId, now - PENDING_TTL)) throw bridgeError('sender_not_pending');
      this.#db.prepare(`
        INSERT INTO allowed (appId, kind, targetId, senderId, grantId) VALUES (?, ?, ?, ?, ?)
      `).run(appId, kind, targetId, senderId, randomUUID());
      this.#db.prepare(`
        DELETE FROM pending WHERE appId = ? AND kind = ? AND targetId = ? AND senderId = ?
      `).run(appId, kind, targetId, senderId);
    });
  }

  revoke(route) {
    const { appId, kind, targetId, senderId } = route;
    this.requireBot(appId);
    this.#db.prepare(`
      DELETE FROM allowed WHERE appId = ? AND kind = ? AND targetId = ? AND senderId = ?
    `).run(appId, kind, targetId, senderId);
  }

  admit(route, agentId, fingerprint, now) {
    const { appId, kind, targetId, senderId } = route;
    return this.#atomic(() => {
      const bot = this.bot(appId);
      if (!bot?.enabled || bot.agentId !== agentId) return null;
      this.#db.prepare('DELETE FROM seen WHERE seenAt <= ?').run(now - SEEN_TTL);
      const claimed = this.#db.prepare(`
        INSERT INTO seen (appId, fingerprint, seenAt) VALUES (?, ?, ?) ON CONFLICT DO NOTHING
      `).run(appId, fingerprint, now);
      if (!claimed.changes) return null;
      const grant = this.grant(route);
      if (grant) return grant;
      this.#db.prepare(`
        INSERT INTO pending (appId, kind, targetId, senderId, seenAt) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (appId, kind, targetId, senderId) DO UPDATE SET seenAt = excluded.seenAt
      `).run(appId, kind, targetId, senderId, now);
      this.#db.prepare(`
        DELETE FROM pending WHERE appId = ? AND (seenAt <= ? OR rowid NOT IN (
          SELECT rowid FROM pending WHERE appId = ? ORDER BY seenAt DESC, rowid DESC LIMIT ?
        ))
      `).run(appId, now - PENDING_TTL, appId, PENDING_LIMIT);
      return null;
    });
  }
}
