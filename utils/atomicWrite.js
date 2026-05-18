const fs   = require('fs');
const path = require('path');

// Tulis JSON ke file secara atomic: write ke .tmp dulu, lalu rename.
// Di Windows, rename-over-existing bisa throw EPERM jika file target dibuka proses lain.
// Fallback: hapus target dulu lalu rename, atau copyFileSync jika rename tetap gagal.
function atomicWriteJSON(filePath, data) {
  // BUG-1: Pastikan direktori ada (penting saat fresh install atau path nested)
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  // BUG-2: Unique tmp name (pid + timestamp) agar concurrent write ke file yang sama
  //        tidak saling overwrite .tmp dan menyebabkan data corruption.
  const tmp = filePath + '.' + process.pid + '.' + Date.now() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  try {
    fs.renameSync(tmp, filePath);
  } catch (err) {
    if (process.platform === 'win32' && (err.code === 'EPERM' || err.code === 'EACCES')) {
      try {
        // Fallback Windows: copy lalu hapus .tmp (tidak atomic tapi aman untuk file kecil JSON)
        fs.copyFileSync(tmp, filePath);
        try { fs.unlinkSync(tmp); } catch { /* abaikan */ }
        return;
      } catch (copyErr) {
        try { fs.unlinkSync(tmp); } catch { /* abaikan */ }
        throw copyErr;
      }
    }
    try { fs.unlinkSync(tmp); } catch { /* abaikan */ }
    throw err;
  }
}

module.exports = { atomicWriteJSON };
