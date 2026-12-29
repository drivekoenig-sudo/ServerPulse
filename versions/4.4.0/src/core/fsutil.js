'use strict';

const fs = require('node:fs');
const path = require('node:path');

/**
 * Атомарная запись файла: сначала во временный файл, затем переименование.
 * На Windows rename поверх существующего файла иногда блокируется антивирусом —
 * в этом случае используется прямая запись.
 */
function atomicWriteFileSync(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data);
  try {
    fs.renameSync(tmp, filePath);
  } catch {
    try {
      fs.writeFileSync(filePath, data);
    } finally {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    }
  }
}

module.exports = { atomicWriteFileSync };
