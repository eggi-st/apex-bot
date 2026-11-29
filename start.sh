#!/bin/bash
# start.sh — jalankan setelah fresh clone di VPS
# Memastikan .env tidak bisa dibaca user lain (chmod 600), lalu start bot via PM2
# dalam mode dry-run (simulasi). Untuk live: pm2 start ecosystem.config.js --env live
# (hanya setelah uji dan perintah eksplisit).
set -e

chmod 600 .env
pm2 start ecosystem.config.js --env dry
echo "Done. Gunakan 'pm2 logs apex' untuk melihat log."
