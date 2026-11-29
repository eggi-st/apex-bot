/**
 * PM2 Ecosystem Config
 *
 * Mode tersedia:
 *   pm2 start ecosystem.config.js                  → DRY-RUN (default, aman)
 *   pm2 start ecosystem.config.js --env dry        → DRY-RUN (eksplisit)
 *   pm2 start ecosystem.config.js --env live       → LIVE trading (hanya jika memang disengaja)
 *   pm2 start ecosystem.config.js --only apex      → proses utama (web + bot)
 *   pm2 start ecosystem.config.js --only apex-cli  → hanya CLI bot (tanpa web UI)
 *
 * Default env TIDAK men-set DRY_RUN=false. Live hanya aktif dengan --env live.
 *
 * Setup awal:
 *   npm install -g pm2
 *   pm2 start ecosystem.config.js --env dry
 *   pm2 save
 *   pm2 startup   ← ikuti instruksinya agar auto-start saat VPS reboot
 */

module.exports = {
  apps: [
    // ─── Mode utama: web dashboard + bot scheduler ───────────────────────────
    {
      name:    'apex',
      script:  'server.js',
      watch:   false,

      // Restart otomatis saat crash
      autorestart:   true,
      max_restarts:  10,
      restart_delay: 5000,      // tunggu 5s sebelum restart

      // Batas memori | restart otomatis jika melebihi 400MB
      max_memory_restart: '400M',

      // Default: dry-run (simulasi). Jangan diubah ke live di sini.
      env: {
        NODE_ENV:       'production',
        BOT_SCHEDULER:  'true',
        DRY_RUN:        'true',
      },

      // Env dry-run (pm2 start ... --env dry)
      env_dry: {
        NODE_ENV:      'production',
        BOT_SCHEDULER: 'true',
        DRY_RUN:       'true',
      },

      // Env live (pm2 start ... --env live) — hanya dengan perintah eksplisit
      env_live: {
        NODE_ENV:      'production',
        BOT_SCHEDULER: 'true',
        DRY_RUN:       'false',
      },

      // Log
      log_date_format: 'YYYY-MM-DD HH:mm:ss',
      error_file:      'logs/pm2-error.log',
      out_file:        'logs/pm2-out.log',
      merge_logs:      true,

      // Hanya 1 instance (tidak butuh cluster untuk trading bot)
      instances: 1,
      exec_mode: 'fork',
    },

    // ─── Mode alternatif: hanya CLI bot (tanpa web UI) ───────────────────────
    {
      name:    'apex-cli',
      script:  'index.js',
      watch:   false,

      autorestart:        true,
      max_restarts:       10,
      restart_delay:      5000,
      max_memory_restart: '300M',

      env: {
        NODE_ENV: 'production',
        DRY_RUN:  'true',
      },

      env_dry: {
        NODE_ENV: 'production',
        DRY_RUN:  'true',
      },

      env_live: {
        NODE_ENV: 'production',
        DRY_RUN:  'false',
      },

      log_date_format: 'YYYY-MM-DD HH:mm:ss',
      error_file:      'logs/pm2-cli-error.log',
      out_file:        'logs/pm2-cli-out.log',
      merge_logs:      true,

      instances: 1,
      exec_mode: 'fork',
    },
  ],
};
