// Restore a mysqldump backup:   npm run restore:db [-- <path-to.sql>] [--target db_name] [--verify]
// With --verify, restores into temporary schema 'retaildb_restore_test', compares table/view/routine counts
// against retaildb, and drops the temporary schema (non-destructive verification).
require("dotenv").config();
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const mysql = require("mysql2/promise");

function findBinary(name, envKey) {
  if (process.env[envKey] && fs.existsSync(process.env[envKey])) return process.env[envKey];
  if (process.platform === "win32") {
    const winDefault = path.join("C:\\Program Files\\MySQL\\MySQL Server 8.0\\bin", `${name}.exe`);
    if (fs.existsSync(winDefault)) return winDefault;
  }
  return name;
}

function newestBackup(dir) {
  if (!fs.existsSync(dir)) return null;
  const files = fs.readdirSync(dir).filter(f => f.endsWith(".sql")).sort();
  return files.length ? path.join(dir, files[files.length - 1]) : null;
}

(async () => {
  const verifyMode = process.argv.includes("--verify");
  const targetIdx = process.argv.indexOf("--target");
  const sourceDb = process.env.DB_NAME || "retaildb";
  const targetDb = verifyMode
    ? `${sourceDb}_restore_test`
    : (targetIdx !== -1 && process.argv[targetIdx + 1] ? process.argv[targetIdx + 1] : sourceDb);

  const positional = process.argv.slice(2).find(a => !a.startsWith("--") && (targetIdx === -1 || a !== process.argv[targetIdx + 1]));
  const dumpPath = positional ? path.resolve(positional) : newestBackup(path.join(__dirname, "..", "backups"));

  if (process.argv.includes("--dry-run")) {
    console.log("Binary:", findBinary("mysql", "MYSQL_PATH"));
    console.log("Target DB:", targetDb, "| Dump:", dumpPath || "(latest in backups/*.sql)");
    process.exit(0);
  }
  if (!dumpPath || !fs.existsSync(dumpPath)) {
    console.error("No backup file found. Run `npm run backup:db` first or pass a .sql path.");
    process.exit(1);
  }

  const conn = await mysql.createConnection({
    host: process.env.DB_HOST || "localhost",
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || "root",
    password: process.env.DB_PASSWORD || ""
  });
  await conn.query(`DROP DATABASE IF EXISTS \`${targetDb}\``);
  await conn.query(`CREATE DATABASE \`${targetDb}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);

  const bin = findBinary("mysql", "MYSQL_PATH");
  const env = { ...process.env };
  if (process.env.DB_PASSWORD) env.MYSQL_PWD = process.env.DB_PASSWORD;
  const args = ["-h", process.env.DB_HOST || "localhost", "-P", String(process.env.DB_PORT || 3306), "-u", process.env.DB_USER || "root", "--default-character-set=utf8mb4", targetDb];

  process.stdout.write(`• Restoring ${path.basename(dumpPath)} into '${targetDb}' … `);
  const inFd = fs.openSync(dumpPath, "r");
  let res;
  try {
    res = spawnSync(bin, args, { env, stdio: [inFd, "pipe", "pipe"], encoding: "utf8" });
  } finally {
    fs.closeSync(inFd);
  }
  if (res.error || res.status !== 0) {
    console.log("FAILED\n ", res.error ? res.error.message : (res.stderr || "").trim());
    if (verifyMode) await conn.query(`DROP DATABASE IF EXISTS \`${targetDb}\``);
    await conn.end();
    process.exit(1);
  }
  console.log("ok");

  const counts = async (schema) => {
    const [[c]] = await conn.query(`
      SELECT (SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA=? AND TABLE_TYPE='BASE TABLE') AS tables_n,
             (SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA=? AND TABLE_TYPE='VIEW') AS views_n,
             (SELECT COUNT(*) FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA=?) AS routines_n,
             (SELECT COUNT(*) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=?) AS triggers_n`,
      [schema, schema, schema, schema]);
    return c;
  };

  const restored = await counts(targetDb);
  console.log(`• Restored '${targetDb}': ${restored.tables_n} tables, ${restored.views_n} views, ${restored.routines_n} routines, ${restored.triggers_n} triggers.`);

  if (verifyMode) {
    const orig = await counts(sourceDb);
    await conn.query(`DROP DATABASE IF EXISTS \`${targetDb}\``);
    const match = JSON.stringify(orig) === JSON.stringify(restored);
    console.log(match ? `✓ Verify passed: '${targetDb}' matched '${sourceDb}' and was cleaned up.` : `✗ Mismatch vs '${sourceDb}': ${JSON.stringify(orig)}`);
    await conn.end();
    process.exit(match ? 0 : 1);
  }
  await conn.end();
})();
