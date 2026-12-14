import { parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { Decimal } from 'decimal.js';
const decimalCompare = (a, b) =>
  a === null || b === null
    ? null
    : new Decimal(String(a)).comparedTo(String(b));
const decimalSort = (value, digits, places) => {
  if (value === null) return null;
  const d = new Decimal(String(value)),
    text = d
      .abs()
      .toFixed(Number(places))
      .replace('.', '')
      .padStart(Number(digits), '0');
  return d.isNegative() && !d.isZero()
    ? '0' + text.replace(/\d/g, (n) => String(9 - Number(n)))
    : '1' + text;
};
const db = new DatabaseSync(workerData.path, {
  enableForeignKeyConstraints: true,
});
db.exec('PRAGMA busy_timeout = 5000');
db.function('lenjs_decimal_compare', { deterministic: true }, decimalCompare);
db.function('lenjs_decimal_sort', { deterministic: true }, decimalSort);
parentPort.on('message', ({ id, sql, parameters = [], mode }) => {
  try {
    if (mode === 'close') {
      db.close();
      parentPort.postMessage({ id, result: { rows: [], rowCount: 0 } });
      parentPort.close();
      return;
    }
    if (mode === 'exec') {
      db.exec(sql);
      parentPort.postMessage({ id, result: { rows: [], rowCount: 0 } });
      return;
    }
    const statement = db.prepare(sql);
    statement.setReadBigInts(true);
    const reader = statement.columns().length > 0;
    if (reader) {
      const rows = statement.all(...parameters);
      parentPort.postMessage({ id, result: { rows, rowCount: rows.length } });
    } else {
      const result = statement.run(...parameters);
      parentPort.postMessage({
        id,
        result: {
          rows: [],
          rowCount: Number(result.changes),
          insertId: Number(result.lastInsertRowid),
        },
      });
    }
  } catch (error) {
    parentPort.postMessage({
      id,
      error: {
        message: error.message,
        code: error.code,
        errcode: error.errcode,
      },
    });
  }
});
