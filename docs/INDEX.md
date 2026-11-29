# APEX Bot — Dokumentasi

Panduan lengkap setup, deployment, operasional, dan troubleshooting APEX CEX Bot.

---

## Mulai dari Sini

| Kamu adalah... | Mulai dari... |
|---|---|
| **Pengguna baru, install di lokal** | [Local Setup →](01-getting-started/01-local-setup.md) |
| **Pengguna baru, deploy ke VPS** | [Deployment Guide →](02-deployment/01-deployment.md) |
| **Sudah jalan, mau go live** | [Live Trading Checklist →](01-getting-started/02-live-trading-checklist.md) |
| **Ada masalah / error** | [Troubleshooting →](06-troubleshooting/01-troubleshooting.md) |
| **Ingin memahami arsitektur** | [Architecture →](05-reference/01-architecture.md) |

---

## 01 — Getting Started

| File | Keterangan |
|---|---|
| [01-local-setup.md](01-getting-started/01-local-setup.md) | Setup lokal: clone, install, konfigurasi pertama, dry-run |
| [02-live-trading-checklist.md](01-getting-started/02-live-trading-checklist.md) | Checklist wajib sebelum switch ke live trading |
| [03-faq.md](01-getting-started/03-faq.md) | Pertanyaan umum: modal, profit, error, keamanan |

---

## 02 — Deployment

| File | Keterangan |
|---|---|
| [01-deployment.md](02-deployment/01-deployment.md) | Setup VPS lengkap: SSH, Node.js, PM2, Nginx, HTTPS |
| [02-api-keys.md](02-deployment/02-api-keys.md) | Cara dapat dan setup API key: Indodax, OpenRouter, SumoPod, Telegram |
| [03-environment-reference.md](02-deployment/03-environment-reference.md) | Referensi semua variabel `.env` dan `user-config.json` |
| [04-upgrade-guide.md](02-deployment/04-upgrade-guide.md) | Cara update bot, rollback, dan migrasi antar versi |
| [05-dry-run-settings.md](02-deployment/05-dry-run-settings.md) | Rencana setelan dry-run merpex, saldo virtual, dan audit filter |

---

## 03 — Operations

| File | Keterangan |
|---|---|
| [01-operations.md](03-operations/01-operations.md) | Rutinitas harian: monitoring, health check, backup |
| [02-strategy-guide.md](03-operations/02-strategy-guide.md) | Panduan strategi: ATR, per-category exit, TP ladder, sizing |
| [03-logs-understanding.md](03-operations/03-logs-understanding.md) | Cara baca log bot: format, level, contoh normal vs error |

---

## 04 — Security

| File | Keterangan |
|---|---|
| [01-security.md](04-security/01-security.md) | Keamanan API key, file permission, VPS hardening |
| [02-backup-recovery.md](04-security/02-backup-recovery.md) | Backup otomatis, backup manual, prosedur recovery |

---

## 05 — Reference

| File | Keterangan |
|---|---|
| [01-architecture.md](05-reference/01-architecture.md) | Arsitektur sistem, modul, flow data, config pipeline |

---

## 06 — Troubleshooting

| File | Keterangan |
|---|---|
| [01-troubleshooting.md](06-troubleshooting/01-troubleshooting.md) | Error umum dan solusinya: crash, Telegram, dashboard, state |

---

## Status Dokumen

| Section | Status |
|---|---|
| 01 Getting Started | ✅ Lengkap |
| 02 Deployment | ✅ Lengkap |
| 03 Operations | ✅ Lengkap |
| 04 Security | ✅ Lengkap |
| 05 Reference | ✅ Lengkap |
| 06 Troubleshooting | ✅ Lengkap |
