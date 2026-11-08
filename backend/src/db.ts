import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type Db = Database.Database;

export function openDb(path: string): Db {
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = NORMAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS blocks (
      height INTEGER PRIMARY KEY,
      hash TEXT NOT NULL,
      time INTEGER NOT NULL,
      complete INTEGER NOT NULL      -- 0 when the body was already pruned
    );
    CREATE TABLE IF NOT EXISTS txs (
      txid TEXT PRIMARY KEY,
      height INTEGER NOT NULL,
      time INTEGER NOT NULL,
      fee INTEGER NOT NULL,
      kind TEXT NOT NULL,            -- payment | coinbase | contract
      input_owner TEXT
    );
    CREATE TABLE IF NOT EXISTS address_txs (
      address TEXT NOT NULL,
      txid TEXT NOT NULL,
      height INTEGER NOT NULL,
      time INTEGER NOT NULL,
      direction TEXT NOT NULL,       -- sent | received | self | mined | contract
      amount INTEGER NOT NULL,       -- what this address sent away or received (μNOID)
      fee INTEGER NOT NULL,          -- fee paid by this address (0 unless it is the sender)
      counterparty TEXT,
      PRIMARY KEY (address, txid)
    );
    -- History pages in (height DESC, txid) order straight from this index.
    CREATE INDEX IF NOT EXISTS address_txs_by_page ON address_txs (address, height DESC, txid);
    DROP INDEX IF EXISTS address_txs_by_height;
    CREATE INDEX IF NOT EXISTS txs_by_height ON txs (height);
    CREATE TABLE IF NOT EXISTS push_subs (
      address TEXT NOT NULL,
      token TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (address, token)
    );
    CREATE INDEX IF NOT EXISTS push_subs_by_token ON push_subs (token);
    CREATE TABLE IF NOT EXISTS push_sent (
      address TEXT NOT NULL,
      txid TEXT NOT NULL,
      height INTEGER NOT NULL,
      PRIMARY KEY (address, txid)
    );
  `);
  // Added with the NOID wallet fee; older databases get the column with 0.
  const cols = db.prepare("PRAGMA table_info(address_txs)").all() as { name: string }[];
  if (!cols.some((c) => c.name === "wallet_fee")) {
    db.exec("ALTER TABLE address_txs ADD COLUMN wallet_fee INTEGER NOT NULL DEFAULT 0");
  }
  // Added with received token and NFT rows (direction token_in / nft_in): the
  // token ID and units, or the NFT's collection ID, serial and how many NFTs.
  // Each column on its own, so a crash halfway never leaves one missing.
  for (const [name, type] of [
    ["item_id", "TEXT"],
    ["item_units", "TEXT"],
    ["item_count", "INTEGER"],
  ] as const) {
    if (!cols.some((c) => c.name === name)) db.exec(`ALTER TABLE address_txs ADD COLUMN ${name} ${type}`);
  }
  return db;
}
