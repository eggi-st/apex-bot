const fs = require('fs');

// Tulis JSON ke file secara atomic: write ke .tmp dulu, lalu rename.
// Di Windows, rename-over-existing bisa throw EPERM jika file target dibuka proses lain.
// Fallback: hapus target dulu lalu rename, atau copyFileSync jika rename tetap gagal.
function atomicWriteJSON(filePath, data) {
  const tmp = filePath + '.tmp';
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
