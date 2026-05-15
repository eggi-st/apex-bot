/**
 * PM2 Ecosystem Config
 *
 * Mode tersedia:
 *   pm2 start ecosystem.config.js                  → production (web + bot)
 *   pm2 start ecosystem.config.js --only apex-bot  → hanya bot (tanpa web UI)
 *   pm2 start ecosystem.config.js --only apex-web  → hanya web UI (tanpa scheduler)
 *   pm2 start ecosystem.config.js --env dry         → dry-run mode
 *
 * Setup awal:
 *   npm install -g pm2
 *   pm2 start ecosystem.config.js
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

      // Env production (default)
      env: {
        NODE_ENV:       'production',
        BOT_SCHEDULER:  'true',
        DRY_RUN:        'false',
      },

      // Env dry-run (pm2 start ... --env dry)
      env_dry: {
        NODE_ENV:      'production',
        BOT_SCHEDULER: 'true',
        DRY_RUN:       'true',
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
        DRY_RUN:  'false',
      },

      env_dry: {
        NODE_ENV: 'production',
        DRY_RUN:  'true',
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
