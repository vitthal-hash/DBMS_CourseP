const mysql = require("mysql2/promise");
const { wrapPool } = require("./tracer");

const rawPool = mysql.createPool({
  host: process.env.DB_HOST || "localhost",
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER || "root",
  password: process.env.DB_PASSWORD || "",
  database: process.env.DB_NAME || "retaildb",
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
  decimalNumbers: true,
  multipleStatements: false
});

// The traced facade has the same API as a mysql2 pool (execute / query / getConnection),
// but every statement is observed by the DBMS simulator.
module.exports = wrapPool(rawPool);
