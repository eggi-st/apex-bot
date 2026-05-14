const fs = require('fs');
const path = require('path');
const readline = require('readline');

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const ask = (q) => new Promise((res) => rl.question(q, res));

async function main() {
  console.log('\n══════════════════════════════════');
  console.log('      APEX Bot Setup Wizard       ');
  console.log('══════════════════════════════════\n');

  // Buat .env dari input user
  const envPath = path.join(__dirname, '..', '.env');
  if (fs.existsSync(envPath)) {
    const overwrite = await ask('.env sudah ada. Timpa? (y/N): ');
    if (overwrite.toLowerCase() !== 'y') {
      console.log('Setup dibatalkan.');
      rl.close();
      return;
    }
  }

  console.log('\n[1/4] Indodax API Credentials');
  const apiKey = await ask('  INDODAX_API_KEY: ');
  const apiSecret = await ask('  INDODAX_API_SECRET: ');

  console.log('\n[2/4] LLM Provider');
  console.log('  Pilih provider:');
  console.log('  1. OpenRouter (recommended, support Claude/GPT)');
  console.log('  2. LM Studio lokal (gratis, butuh GPU)');
  const providerChoice = await ask('  Pilihan (1/2): ');

  let llmEnv = '';
  if (providerChoice === '2') {
    const lmUrl = await ask('  LM_STUDIO_BASE_URL (default: http://localhost:1234/v1): ') || 'http://localhost:1234/v1';
    llmEnv = `LM_STUDIO_BASE_URL=${lmUrl}`;
  } else {
    const orKey = await ask('  OPENROUTER_API_KEY: ');
    llmEnv = `OPENROUTER_API_KEY=${orKey}`;
  }

  console.log('\n[3/4] Telegram (opsional, tekan Enter untuk skip)');
  const tgToken = await ask('  TELEGRAM_BOT_TOKEN: ');
  const tgChatId = await ask('  TELEGRAM_CHAT_ID: ');

  console.log('\n[4/5] Safety Settings');
  const dryRun = await ask('  Aktifkan DRY-RUN mode? (Y/n): ');
  const isDryRun = dryRun.toLowerCase() !== 'n';
  const dailyLimit = await ask('  Batas kerugian harian (IDR, 0 = nonaktifkan, default: 50000): ') || '50000';

  console.log('\n[5/5] Web UI Security');
  console.log('  Password untuk melindungi akses web dashboard.');
  console.log('  ⚠️  Jangan biarkan kosong kalau server bisa diakses dari jaringan!');
  const webPassword = await ask('  WEB_PASSWORD (tekan Enter untuk skip — tidak aman di LAN): ');

  const envContent = [
    '# APEX Bot — Environment Variables',
    '# JANGAN commit file ini ke git!',
    '',
    '# Exchange',
    `INDODAX_API_KEY=${apiKey}`,
    `INDODAX_API_SECRET=${apiSecret}`,
    '',
    '# LLM',
    llmEnv,
    '',
    '# Telegram',
    tgToken ? `TELEGRAM_BOT_TOKEN=${tgToken}` : '# TELEGRAM_BOT_TOKEN=',
    tgChatId ? `TELEGRAM_CHAT_ID=${tgChatId}` : '# TELEGRAM_CHAT_ID=',
    '',
    '# Safety',
    `DRY_RUN=${isDryRun}`,
    `DAILY_LOSS_LIMIT_IDR=${dailyLimit}`,
    '',
    '# Web UI',
    webPassword ? `WEB_PASSWORD=${webPassword}` : '# WEB_PASSWORD=  (tidak diset — akses tanpa password)',
    'HOST=127.0.0.1',
    'PORT=3000',
    '',
    '# App',
    'LOG_LEVEL=info',
    'NODE_ENV=production',
  ].join('\n');

  fs.writeFileSync(envPath, envContent);

  // Buat direktori data
  const dataDir = path.join(__dirname, '..', 'data');
  if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir);

  const logsDir = path.join(__dirname, '..', 'logs');
  if (!fs.existsSync(logsDir)) fs.mkdirSync(logsDir);

  console.log('\n✅ Setup selesai!');
  console.log(`   DRY_RUN          : ${isDryRun ? 'AKTIF ✓' : 'NONAKTIF ⚠️'}`);
  console.log(`   Daily Loss Limit : ${dailyLimit !== '0' ? `Rp ${parseInt(dailyLimit).toLocaleString('id-ID')}` : 'Nonaktif'}`);
  console.log(`   Web Password     : ${webPassword ? 'Diset ✓' : 'Tidak diset ⚠️  (akses tanpa password)'}`);
  console.log('\nUntuk memulai:');
  console.log('   npm run web:bot:dry   (web + bot, dry-run) ← mulai dari sini');
  console.log('   npm run web:bot       (web + bot, live)');
  console.log('   npm run dry-run       (CLI only, dry-run)');
  console.log('   pm2 start ecosystem.config.js  (background/produksi)');
  console.log('\nBuka browser: http://127.0.0.1:3000');

  rl.close();
}

main().catch((err) => {
  console.error('Setup error:', err.message);
  process.exit(1);
});
