// One-command logical backup using mysqldump:   npm run backup:db [-- --out path] [--dry-run]
// Uses --single-transaction (non-blocking InnoDB snapshot), --routines, --triggers, --events,
// and attempts --source-data=2 so binary-log PITR coordinates are embedded in the dump header.
require("dotenv").config();
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

function findBinary(name, envKey) {
  if (process.env[envKey] && fs.existsSync(process.env[envKey])) return process.env[envKey];
  if (process.platform === "win32") {
    const winDefault = path.join("C:\\Program Files\\MySQL\\MySQL Server 8.0\\bin", `${name}.exe`);
    if (fs.existsSync(winDefault)) return winDefault;
  }
  return name;
}

function runDump(bin, args, outPath) {
  const env = { ...process.env };
  if (process.env.DB_PASSWORD) env.MYSQL_PWD = process.env.DB_PASSWORD;
  const outFd = fs.openSync(outPath, "w");
  try {
    return spawnSync(bin, args, { env, stdio: ["ignore", outFd, "pipe"], encoding: "utf8" });
  } finally {
    fs.closeSync(outFd);
  }
}

(() => {
  const dbName = process.env.DB_NAME || "retaildb";
  const host = process.env.DB_HOST || "localhost";
  const port = String(process.env.DB_PORT || 3306);
  const user = process.env.DB_USER || "root";
  const bin = findBinary("mysqldump", "MYSQLDUMP_PATH");

  const outIdx = process.argv.indexOf("--out");
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const outPath = outIdx !== -1 && process.argv[outIdx + 1]
    ? path.resolve(process.argv[outIdx + 1])
    : path.join(__dirname, "..", "backups", `${dbName}_${stamp}.sql`);

  const baseArgs = [
    "-h", host, "-P", port, "-u", user,
    "--default-character-set=utf8mb4",
    "--single-transaction",
    "--routines",
    "--triggers",
    "--events"
  ];
  const argsWithBinlog = [...baseArgs, "--source-data=2", dbName];
  const argsFallback = [...baseArgs, dbName];

  if (process.argv.includes("--dry-run")) {
    console.log("Binary:", bin);
    console.log("Command:", bin, argsWithBinlog.join(" "), ">", outPath);
    process.exit(0);
  }

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  process.stdout.write(`• Backing up '${dbName}' to ${path.relative(process.cwd(), outPath)} … `);
  let res = runDump(bin, argsWithBinlog, outPath);
  let usedBinlogCoord = true;
  if (res.status !== 0 && /source-data|binlog|privilege|SUPER|REPLICATION/i.test(res.stderr || "")) {
    usedBinlogCoord = false;
    res = runDump(bin, argsFallback, outPath);
  }
  if (res.error) {
    console.log("FAILED\n ", res.error.message);
    process.exit(1);
  }
  if (res.status !== 0) {
    console.log("FAILED\n ", (res.stderr || "").trim());
    fs.rmSync(outPath, { force: true });
    process.exit(res.status || 1);
  }

  const sizeKb = Math.round((fs.statSync(outPath).size / 1024) * 10) / 10;
  const head = fs.readFileSync(outPath, "utf8").slice(0, 4096);
  const posMatch = /CHANGE (?:REPLICATION SOURCE|MASTER) TO .*?(?:SOURCE|MASTER)_LOG_FILE='([^']+)',\s*(?:SOURCE|MASTER)_LOG_POS=(\d+)/i.exec(head);
  console.log(`ok (${sizeKb} KB)`);
  if (usedBinlogCoord && posMatch) {
    console.log(`• PITR coordinate embedded: ${posMatch[1]} @ pos ${posMatch[2]}`);
  } else {
    console.log("• Note: binary-log coordinate omitted (server binlog off or privilege missing).");
  }
})();
