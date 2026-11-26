"use strict";
const path = require("path");
const fs = require("fs");
const http = require("http");
const express = require("express");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const multer = require("multer");
const Database = require("better-sqlite3");
const { Server } = require("socket.io");

const PORT = Number(process.env.PORT || 3000);
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET || JWT_SECRET.length < 24) {
  console.error("Set JWT_SECRET to a random secret of at least 24 characters.");
  process.exit(1);
}
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const UPLOAD_DIR = path.join(DATA_DIR, "uploads");
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
const db = new Database(path.join(DATA_DIR, "supertg.sqlite"));
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");
db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  from_id INTEGER NOT NULL REFERENCES users(id),
  to_id INTEGER NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL DEFAULT 'text',
  body TEXT,
  media_path TEXT,
  mime_type TEXT,
  duration REAL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_messages_pair ON messages(from_id, to_id, id);
`);

const app = express();
const server = http.createServer(app);
const io = new Server(server);
app.use(helmet({ crossOriginEmbedderPolicy: false, contentSecurityPolicy: false }));
app.use(express.json({ limit: "32kb" }));
app.use(express.static(path.join(__dirname, "public")));

const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: true, legacyHeaders: false });
const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, UPLOAD_DIR),
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname || "").slice(0, 10).replace(/[^.a-zA-Z0-9]/g, "");
      cb(null, `${Date.now()}-${Math.random().toString(36).slice(2)}${ext}`);
    }
  }),
  limits: { fileSize: 20 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const allowed = /^(audio\/(webm|ogg|mp4|mpeg|wav)|video\/(webm|mp4|ogg))$/i;
    cb(allowed.test(file.mimetype) ? null : new Error("Unsupported media type"), allowed.test(file.mimetype));
  }
});

function makeToken(user) {
  return jwt.sign({ id: user.id, username: user.username }, JWT_SECRET, { expiresIn: "7d" });
}
function auth(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ error: "Нужно войти в аккаунт" });
  }
}
function safeUser(row) { return { id: row.id, username: row.username }; }
function messageFor(row) {
  return {
    id: row.id, fromId: row.from_id, toId: row.to_id, kind: row.kind,
    body: row.body || "", mediaUrl: row.media_path ? `/api/media/${row.id}` : null,
    mimeType: row.mime_type || null, duration: row.duration || null, createdAt: row.created_at
  };
}
function getMessage(id) { return db.prepare("SELECT * FROM messages WHERE id=?").get(id); }

app.get("/health", (_req, res) => res.json({ ok: true }));
app.post("/api/register", authLimiter, async (req, res) => {
  const username = String(req.body.username || "").trim();
  const password = String(req.body.password || "");
  if (!/^[a-zA-Z0-9_]{3,20}$/.test(username)) return res.status(400).json({ error: "Имя: 3–20 символов, латинские буквы, цифры или _" });
  if (password.length < 8 || password.length > 72) return res.status(400).json({ error: "Пароль должен содержать от 8 до 72 символов" });
  try {
    const hash = await bcrypt.hash(password, 12);
    const info = db.prepare("INSERT INTO users(username,password_hash) VALUES(?,?)").run(username, hash);
    const user = { id: Number(info.lastInsertRowid), username };
    res.json({ token: makeToken(user), user });
  } catch (e) {
    if (String(e.code).includes("SQLITE_CONSTRAINT")) return res.status(409).json({ error: "Это имя уже занято" });
    res.status(500).json({ error: "Не удалось создать аккаунт" });
  }
});
app.post("/api/login", authLimiter, async (req, res) => {
  const username = String(req.body.username || "").trim();
  const password = String(req.body.password || "");
  const row = db.prepare("SELECT * FROM users WHERE username=? COLLATE NOCASE").get(username);
  if (!row || !(await bcrypt.compare(password, row.password_hash))) return res.status(401).json({ error: "Неверное имя пользователя или пароль" });
  const user = safeUser(row);
  res.json({ token: makeToken(user), user });
});
app.get("/api/me", auth, (req, res) => res.json({ user: { id: req.user.id, username: req.user.username } }));
app.get("/api/users", auth, (req, res) => {
  const q = String(req.query.q || "").trim().slice(0, 30);
  if (!q) return res.json({ users: [] });
  const rows = db.prepare("SELECT id,username FROM users WHERE id<>? AND username LIKE ? COLLATE NOCASE ORDER BY username LIMIT 20")
    .all(req.user.id, `%${q.replace(/[%_]/g, "")}%`);
  res.json({ users: rows.map(safeUser) });
});
app.get("/api/media/:messageId", auth, (req, res) => {
  const id = Number(req.params.messageId);
  const row = db.prepare("SELECT * FROM messages WHERE id=?").get(id);
  if (!row || !row.media_path || (row.from_id !== req.user.id && row.to_id !== req.user.id)) {
    return res.status(404).json({ error: "Файл не найден" });
  }
  const file = path.join(UPLOAD_DIR, row.media_path);
  if (!fs.existsSync(file)) return res.status(404).json({ error: "Файл недоступен" });
  res.setHeader("Content-Type", row.mime_type || "application/octet-stream");
  res.setHeader("Cache-Control", "private, no-store");
  res.sendFile(file);
});
app.get("/api/messages/:userId", auth, (req, res) => {
  const otherId = Number(req.params.userId);
  if (!Number.isInteger(otherId) || otherId < 1) return res.status(400).json({ error: "Некорректный пользователь" });
  const other = db.prepare("SELECT id FROM users WHERE id=?").get(otherId);
  if (!other) return res.status(404).json({ error: "Пользователь не найден" });
  const rows = db.prepare(`SELECT * FROM messages
    WHERE (from_id=? AND to_id=?) OR (from_id=? AND to_id=?)
    ORDER BY id DESC LIMIT 100`).all(req.user.id, otherId, otherId, req.user.id).reverse();
  res.json({ messages: rows.map(messageFor) });
});
app.post("/api/messages", auth, upload.single("media"), (req, res) => {
  const toId = Number(req.body.toId);
  const kind = String(req.body.kind || "text");
  const body = String(req.body.body || "").slice(0, 4000);
  const duration = Math.min(300, Math.max(0, Number(req.body.duration || 0)));
  if (!Number.isInteger(toId) || toId < 1 || toId === req.user.id) return res.status(400).json({ error: "Некорректный получатель" });
  if (!db.prepare("SELECT id FROM users WHERE id=?").get(toId)) return res.status(404).json({ error: "Получатель не найден" });
  if (!["text", "voice", "video"].includes(kind)) return res.status(400).json({ error: "Неизвестный тип сообщения" });
  if (kind === "text" && !body.trim()) return res.status(400).json({ error: "Пустое сообщение" });
  if (kind !== "text" && !req.file) return res.status(400).json({ error: "Медиафайл не загружен" });
  const mediaPath = req.file ? req.file.filename : null;
  const info = db.prepare(`INSERT INTO messages(from_id,to_id,kind,body,media_path,mime_type,duration)
    VALUES(?,?,?,?,?,?,?)`).run(req.user.id, toId, kind, body, mediaPath, req.file?.mimetype || null, duration);
  const msg = messageFor(getMessage(Number(info.lastInsertRowid)));
  io.to(`user:${toId}`).emit("message", msg);
  io.to(`user:${req.user.id}`).emit("message", msg);
  res.json({ message: msg });
});
app.use((err, _req, res, _next) => {
  console.error(err.message);
  res.status(400).json({ error: err.message || "Ошибка запроса" });
});

io.use((socket, next) => {
  try {
    const token = socket.handshake.auth?.token;
    socket.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch { next(new Error("unauthorized")); }
});
io.on("connection", socket => {
  socket.join(`user:${socket.user.id}`);
});

server.listen(PORT, "0.0.0.0", () => console.log(`supertg listening on ${PORT}`));
