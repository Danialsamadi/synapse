import assert from "node:assert/strict";
import { describe, it } from "node:test";
import Database from "better-sqlite3";
import { MIGRATIONS, runMigrations } from "./schema.js";

describe("runMigrations", () => {
  it("stamps a fresh DB to the latest version", () => {
    const db = new Database(":memory:");
    runMigrations(db);
    assert.equal(db.pragma("user_version", { simple: true }), MIGRATIONS.length);
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .map((r: any) => r.name);
    assert.ok(tables.includes("memories"));
    assert.ok(tables.includes("links"));
  });

  it("adopts a legacy pre-versioning DB (tables exist, user_version 0)", () => {
    const db = new Database(":memory:");
    for (const m of MIGRATIONS) db.exec(m); // legacy path: applied without stamping
    assert.equal(db.pragma("user_version", { simple: true }), 0);
    runMigrations(db);
    assert.equal(db.pragma("user_version", { simple: true }), MIGRATIONS.length);
  });

  it("is idempotent", () => {
    const db = new Database(":memory:");
    runMigrations(db);
    runMigrations(db);
    assert.equal(db.pragma("user_version", { simple: true }), MIGRATIONS.length);
  });

  it("fails closed on a DB from a newer version of the code", () => {
    const db = new Database(":memory:");
    db.pragma(`user_version = ${MIGRATIONS.length + 5}`);
    assert.throws(() => runMigrations(db), /newer/i);
  });

  it("MIGRATION_V5 adds vector_blob column to embeddings on fresh and upgraded V4 DBs", () => {
    const fresh = new Database(":memory:");
    runMigrations(fresh);
    const freshCols = (fresh.pragma("table_info(embeddings)") as Array<{ name: string }>).map((c) => c.name);
    assert.ok(freshCols.includes("vector_blob"));
    fresh.close();

    const upgraded = new Database(":memory:");
    for (let i = 0; i < 4; i++) upgraded.exec(MIGRATIONS[i]!);
    upgraded.pragma("user_version = 4");
    const preCols = (upgraded.pragma("table_info(embeddings)") as Array<{ name: string }>).map((c) => c.name);
    assert.ok(!preCols.includes("vector_blob"));

    runMigrations(upgraded);
    const postCols = (upgraded.pragma("table_info(embeddings)") as Array<{ name: string }>).map((c) => c.name);
    assert.ok(postCols.includes("vector_blob"));
    assert.equal(upgraded.pragma("user_version", { simple: true }), MIGRATIONS.length);

    upgraded.pragma("user_version = 0");
    runMigrations(upgraded);
    assert.equal(upgraded.pragma("user_version", { simple: true }), MIGRATIONS.length);
    upgraded.close();
  });

  it("MIGRATION_V6..V8 add valid_from, valid_until, and entity_aliases cleanly from V5", () => {
    assert.equal(MIGRATIONS.length, 8);
    const db = new Database(":memory:");
    for (let i = 0; i < 5; i++) db.exec(MIGRATIONS[i]!);
    db.pragma("user_version = 5");
    runMigrations(db);
    assert.equal(db.pragma("user_version", { simple: true }), 8);

    const memCols = (db.pragma("table_info(memories)") as Array<{ name: string }>).map((c) => c.name);
    assert.ok(memCols.includes("valid_from"));
    assert.ok(memCols.includes("valid_until"));

    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map((r) => r.name);
    assert.ok(tables.includes("entity_aliases"));
    const indexes = (db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all() as Array<{ name: string }>).map((r) => r.name);
    assert.ok(indexes.includes("idx_entity_aliases_canonical"));

    db.pragma("user_version = 0");
    runMigrations(db);
    assert.equal(db.pragma("user_version", { simple: true }), 8);
    db.close();
  });
});
