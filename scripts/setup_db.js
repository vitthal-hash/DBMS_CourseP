// One-command database build:   node scripts/setup_db.js [--no-history]
// Runs schema -> seed -> functions, views, triggers, procedures -> warehouse -> roles -> scheduled events,
// then optionally generates demo order history and loads the warehouse.
// Needs an account allowed to CREATE DATABASE / ROLE / USER (use root for local demos).
require("dotenv").config();
const fs = require("fs");
const path = require("path");
const mysql = require("mysql2/promise");

const root = path.join(__dirname, "..", "db");
const files = ["schema.sql", "seed.sql", "migrations/003a_trace_functions_views.sql", "migrations/003b_triggers_procedures.sql",
  "migrations/004_history_and_warehouse.sql", "migrations/005_roles_security.sql",
  "migrations/007_category_hierarchy_and_indexes.sql", "migrations/008_returns_transfer_loyalty.sql", "migrations/009_column_privileges.sql", "migrations/011_scheduled_maintenance.sql", "migrations/012_admin_catalog.sql", "migrations/013_admin_coupons.sql"];

// Minimal client-side handling of the mysql CLI's DELIMITER command.
function split(sql) {
  const out = []; let delim = ";", buf = "";
  for (const line of sql.split(/\r?\n/)) {
    const m = /^\s*DELIMITER\s+(\S+)\s*$/i.exec(line);
    if (m) { delim = m[1]; continue; }
    if (/^\s*--/.test(line) && !buf.trim()) continue;       // full-line comment between statements
    buf += line + "\n";
    if (buf.trimEnd().endsWith(delim)) {
      const stmt = buf.trimEnd().slice(0, -delim.length).trim();
      if (stmt) out.push(stmt); buf = "";
    }
  }
  if (buf.trim()) out.push(buf.trim());
  return out;
}

(async () => {
  const conn = await mysql.createConnection({
    host: process.env.DB_HOST || "localhost", port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || "root", password: process.env.DB_PASSWORD || "",
    multipleStatements: true, charset: "utf8mb4"
  });
  await conn.query("SET NAMES utf8mb4");
  await conn.query("DROP DATABASE IF EXISTS retaildb");   // always build from an empty database, so nothing from an older version is left behind
  for (const f of files) {
    const sql = fs.readFileSync(path.join(root, f), "utf8");
    process.stdout.write(`• ${f} … `);
    try {
      if (/^\s*DELIMITER/im.test(sql)) { for (const st of split(sql)) await conn.query(st); }
      else await conn.query(sql);
      console.log("ok");
    } catch (e) { console.log("FAILED\n  " + e.message); process.exit(1); }
  }
  await conn.query("USE retaildb");
  const hash = await require("bcryptjs").hash("Demo123!", 10);
  await conn.query("UPDATE users SET password_hash = ? WHERE email IN ('admin@retaildb.local','customer@retaildb.local','seller@retaildb.local')", [hash]);
  console.log("• demo logins: admin@retaildb.local / customer@retaildb.local / seller@retaildb.local  (password: Demo123!)");
  if (!process.argv.includes("--no-history")) {
    process.stdout.write("• generating 500 demo orders + loading warehouse … ");
    await conn.query("CALL sp_seed_history(500)");
    await conn.query("CALL sp_seed_customer_demo('customer@retaildb.local', 3)");   // delivered orders for the demo login (returns demo)
    await conn.query("CALL sp_etl_warehouse(@f)");
    const [[r]] = await conn.query("SELECT @f AS facts");
    console.log(`ok (${r.facts} fact rows)`);
  }
  const [[c]] = await conn.query(`SELECT (SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA='retaildb' AND TABLE_TYPE='BASE TABLE') AS tables_n,
      (SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA='retaildb' AND TABLE_TYPE='VIEW') AS views_n,
      (SELECT COUNT(*) FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA='retaildb' AND ROUTINE_TYPE='PROCEDURE') AS procs,
      (SELECT COUNT(*) FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA='retaildb' AND ROUTINE_TYPE='FUNCTION') AS funcs,
      (SELECT COUNT(*) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA='retaildb') AS triggers_n`);
  console.log(`\nDatabase ready: ${c.tables_n} tables, ${c.views_n} views, ${c.procs} procedures, ${c.funcs} functions, ${c.triggers_n} triggers.`);
  await conn.end();
})();
