#!/bin/bash
# start.sh — jalankan setelah fresh clone di VPS
# Memastikan .env tidak bisa dibaca user lain (chmod 600), lalu start bot via PM2.
set -e

chmod 600 .env
pm2 start ecosystem.config.cjs
echo "Done. Gunakan 'pm2 logs apex' untuk melihat log."
