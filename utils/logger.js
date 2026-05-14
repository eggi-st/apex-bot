const winston = require('winston');
const path = require('path');
const fs = require('fs');

const logsDir = path.join(__dirname, '..', 'logs');
let logFileEnabled = true;
try {
  if (!fs.existsSync(logsDir)) fs.mkdirSync(logsDir, { recursive: true });
} catch (err) {
  console.warn(`[logger] Tidak bisa buat direktori logs, file logging dinonaktifkan: ${err.message}`);
  logFileEnabled = false;
}

const validLevels = ['error', 'warn', 'info', 'http', 'debug', 'verbose', 'silly'];
const logLevel = validLevels.includes(process.env.LOG_LEVEL) ? process.env.LOG_LEVEL : 'info';

const R = '\x1b[0m';
const MODULE_COLORS = {
  // Lifecycle
  startup    : '\x1b[96m',   // bright cyan
  scheduler  : '\x1b[34m',   // blue
  health     : '\x1b[32m',   // green
  db         : '\x1b[90m',   // gray
  lessons    : '\x1b[90m',   // gray
  ws         : '\x1b[96m',   // bright cyan
  retry      : '\x1b[33m',   // yellow
  // Screening pipeline
  screener   : '\x1b[95m',   // bright magenta
  screening  : '\x1b[94m',   // bright blue
  sentiment  : '\x1b[33m',   // yellow
  'market-health': '\x1b[93m', // bright yellow
  // Trading actions
  BUY        : '\x1b[92m',   // bright green
  SELL       : '\x1b[91m',   // bright red
  'DRY-RUN'  : '\x1b[93m',   // bright yellow
  agent      : '\x1b[35m',   // magenta
  manager    : '\x1b[94m',   // bright blue
  exchange   : '\x1b[34m',   // blue
  priceStream: '\x1b[90m',   // gray
};

function colorizeMessage(message) {
  // Warnai tag [modul] di awal pesan
  return message.replace(/^\[([^\]]+)\]/, (_, tag) => {
    const color = MODULE_COLORS[tag] || '\x1b[37m';
    return `${color}[${tag}]${R}`;
  });
}

const logger = winston.createLogger({
  level: logLevel,
  format: winston.format.combine(
    winston.format.timestamp({ format: 'HH:mm:ss' }),
    winston.format.colorize(),
    winston.format.printf(({ timestamp, level, message }) => {
      return `\x1b[90m[${timestamp}]\x1b[0m ${level}: ${colorizeMessage(String(message))}`;
    })
  ),
  transports: [
    new winston.transports.Console(),
    ...(logFileEnabled ? [new winston.transports.File({
      filename: path.join(logsDir, 'apex.log'),
      format: winston.format.combine(
        winston.format.timestamp(),
        winston.format.uncolorize(),
        winston.format.json()
      ),
      maxsize: 5 * 1024 * 1024,
      maxFiles: 3,
    })] : []),
  ],
});

module.exports = logger;
