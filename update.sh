#!/bin/bash
# update.sh — jalankan setiap kali ada update dari GitHub
# Pull perubahan terbaru, install dependency baru, amankan .env, restart bot.
set -e

git pull origin main
npm install --omit=dev
chmod 600 .env
pm2 restart apex
echo "Done. Gunakan 'pm2 logs apex' untuk melihat log."
