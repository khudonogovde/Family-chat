import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import { Server } from 'socket.io';
import { GoogleGenAI } from '@google/genai';
import * as webpush from 'web-push';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_FILE = path.join(__dirname, 'data.json');
const MAX_MESSAGES_PER_ROOM = 300;
const MAX_AI_MESSAGES = 200;
const AI_COOLDOWN_MS = 3000;
const SHOPPING_CATEGORIES = ['Овощи', 'Молочное', 'Продукты', 'Бытовое', 'Питомец', 'Другое'];
const ALLOWED_REACTIONS = ['👍', '❤️', '😂', '😮', '🔥', '✅'];
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const PORT = Number(process.env.PORT) || 3000;
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
const FAMILY_PIN = typeof process.env.FAMILY_PIN === 'string' ? process.env.FAMILY_PIN : '';
const ADMIN_PIN = typeof process.env.ADMIN_PIN === 'string' ? process.env.ADMIN_PIN : '';
const ALLOWED_ORIGIN = (process.env.ALLOWED_ORIGIN || '*').trim();
const VAPID_PUBLIC_KEY = (process.env.VAPID_PUBLIC_KEY || '').trim();
const VAPID_PRIVATE_KEY = (process.env.VAPID_PRIVATE_KEY || '').trim();
const VAPID_SUBJECT = (process.env.VAPID_SUBJECT || 'mailto:family@example.com').trim();
const TURN_URL = (process.env.TURN_URL || '').trim();
const TURN_USER = (process.env.TURN_USER || '').trim();
const TURN_PASS = (process.env.TURN_PASS || '').trim();

const ai = process.env.GEMINI_API_KEY
  ? new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY })
  : null;

if (!process.env.GEMINI_API_KEY) {
  console.warn('[AI] GEMINI_API_KEY не задан — запросы к ИИ-ассистенту будут возвращать ошибку error:ai.');
}
if (!FAMILY_PIN) {
  console.warn('[AUTH] FAMILY_PIN не задан — вход участников будет разрешён без проверки PIN.');
}
if (!ADMIN_PIN) {
  console.warn('[ADMIN] ADMIN_PIN не задан — все события admin:* будут отклоняться с error:auth.');
}

let pushEnabled = false;
if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
  try {
    webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
    pushEnabled = true;
    console.log('[PUSH] Web Push уведомления включены.');
  } catch (err) {
    console.warn('[PUSH] Ошибка настройки VAPID ключей, Web Push отключён:', err?.message || err);
  }
} else {
  console.warn('[PUSH] VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY не заданы — Web Push отключён.');
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const hashA = crypto.createHash('sha256').update(a).digest();
  const hashB = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function normalizeName(name) {
  return String(name || '').trim().toLowerCase().replace(/\|/g, ' ').replace(/\s+/g, ' ').slice(0, 40);
}

function cleanDisplayName(name) {
  return String(name || '').trim().replace(/\|/g, ' ').replace(/\s+/g, ' ').slice(0, 40);
}

function cleanAvatar(avatar) {
  const emoji = typeof avatar?.emoji === 'string' ? avatar.emoji.trim().slice(0, 8) : '😊';
  const color = typeof avatar?.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(avatar.color.trim())
    ? avatar.color.trim()
    : '#2481cc';
  return { emoji: emoji || '😊', color };
}

function createId(prefix = 'id') {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

function ensureRoomShape(room) {
  return {
    messages: Array.isArray(room?.messages) ? room.messages.slice(-MAX_MESSAGES_PER_ROOM) : [],
    pinnedId: typeof room?.pinnedId === 'string' ? room.pinnedId : null
  };
}

function createEmptyState() {
  return {
    members: [],
    rooms: {
      family: { messages: [], pinnedId: null }
    },
    pushSubscriptions: {},
    aiMessages: [],
    shopping: [],
    tasks: []
  };
}

function loadState() {
  try {
    if (!fs.existsSync(DATA_FILE)) return createEmptyState();
    const raw = fs.readFileSync(DATA_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    const rooms = { family: ensureRoomShape(parsed?.rooms?.family) };
    if (parsed?.rooms && typeof parsed.rooms === 'object') {
      for (const [key, val] of Object.entries(parsed.rooms)) {
        if (key === 'family' || FORBIDDEN_KEYS.has(key)) continue;
        if (isValidDmRoomId(key)) {
          rooms[key] = ensureRoomShape(val);
        }
      }
    }
    const pushSubscriptions = {};
    if (parsed?.pushSubscriptions && typeof parsed.pushSubscriptions === 'object') {
      for (const [key, list] of Object.entries(parsed.pushSubscriptions)) {
        if (FORBIDDEN_KEYS.has(key) || !Array.isArray(list)) continue;
        pushSubscriptions[key] = list.filter((s) => s && typeof s.endpoint === 'string');
      }
    }
    return {
      members: Array.isArray(parsed?.members) ? parsed.members : [],
      rooms,
      pushSubscriptions,
      aiMessages: Array.isArray(parsed?.aiMessages) ? parsed.aiMessages.slice(-MAX_AI_MESSAGES) : [],
      shopping: Array.isArray(parsed?.shopping) ? parsed.shopping : [],
      tasks: Array.isArray(parsed?.tasks) ? parsed.tasks : []
    };
  } catch (err) {
    console.error('[DATA] Не удалось прочитать data.json, создаём новое состояние:', err?.message || err);
    return createEmptyState();
  }
}

let state = loadState();
let lastAiRequestAt = 0;

function saveState() {
  try {
    const tmpFile = `${DATA_FILE}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(state, null, 2), 'utf8');
    fs.renameSync(tmpFile, DATA_FILE);
  } catch (err) {
    console.error('[DATA] Ошибка сохранения data.json:', err?.message || err);
  }
}

function isValidDmRoomId(roomId) {
  if (typeof roomId !== 'string' || !roomId.startsWith('dm:')) return false;
  const parts = roomId.slice(3).split('|');
  if (parts.length !== 2) return false;
  const [a, b] = parts;
  if (!a || !b || a === b) return false;
  if (a !== normalizeName(a) || b !== normalizeName(b)) return false;
  return a < b;
}

function getDmRoomId(nameA, nameB) {
  const a = normalizeName(nameA);
  const b = normalizeName(nameB);
  if (!a || !b || a === b) return null;
  const pair = [a, b].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
  return `dm:${pair[0]}|${pair[1]}`;
}

function getDmParticipants(roomId) {
  if (!isValidDmRoomId(roomId)) return null;
  return roomId.slice(3).split('|');
}

function hasRoomAccess(userNorm, roomId) {
  if (!userNorm || typeof roomId !== 'string') return false;
  if (roomId === 'family') return true;
  const parts = getDmParticipants(roomId);
  return Boolean(parts && parts.includes(userNorm));
}

function getDmPartner(userNorm, roomId) {
  const parts = getDmParticipants(roomId);
  if (!parts || !parts.includes(userNorm)) return null;
  return parts[0] === userNorm ? parts[1] : parts[0];
}

function ensureRoom(roomId) {
  if (FORBIDDEN_KEYS.has(roomId)) return null;
  if (!state.rooms[roomId]) {
    state.rooms[roomId] = { messages: [], pinnedId: null };
  }
  return state.rooms[roomId];
}

function isSafeImageDataUrl(value) {
  return typeof value === 'string'
    && /^data:image\/(jpeg|jpg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(value)
    && value.length <= 4_500_000;
}

function isSafeAudioDataUrl(value) {
  return typeof value === 'string'
    && /^data:audio\/(webm|ogg|mp4|mpeg|wav|aac)(;[a-zA-Z0-9=.,-]+)*;base64,[A-Za-z0-9+/=]+$/.test(value)
    && value.length <= 4_500_000;
}

function getOnlineUsers() {
  const set = new Set();
  for (const s of io.sockets.sockets.values()) {
    if (s.data?.user?.name) {
      set.add(s.data.user.name);
    }
  }
  return Array.from(set);
}

function getRoomsForUser(userNorm) {
  const accessible = {
    family: ensureRoom('family')
  };
  for (const [roomId, roomData] of Object.entries(state.rooms)) {
    if (roomId !== 'family' && hasRoomAccess(userNorm, roomId)) {
      accessible[roomId] = ensureRoomShape(roomData);
    }
  }
  return accessible;
}

function getPushCounts() {
  const counts = {};
  for (const m of state.members) {
    const key = normalizeName(m.name);
    counts[m.name] = Array.isArray(state.pushSubscriptions[key]) ? state.pushSubscriptions[key].length : 0;
  }
  return counts;
}

function getAdminStatePayload() {
  return {
    members: state.members,
    onlineUsers: getOnlineUsers(),
    pushCounts: getPushCounts(),
    familyRoom: ensureRoomShape(state.rooms.family),
    aiMessages: state.aiMessages,
    shopping: state.shopping,
    tasks: state.tasks,
    pushEnabled
  };
}

function broadcastPresence() {
  io.emit('chat:presence', {
    members: state.members,
    onlineUsers: getOnlineUsers()
  });
  io.to('admins').emit('admin:state', getAdminStatePayload());
}

function emitToRoom(roomId, eventName, payload, excludeSocket = null) {
  if (roomId === 'family') {
    const target = excludeSocket ? excludeSocket.to('family') : io.to('family');
    target.emit(eventName, payload);
    return;
  }
  const parts = getDmParticipants(roomId);
  if (!parts) return;
  const target = excludeSocket
    ? excludeSocket.to(`user:${parts[0]}`).to(`user:${parts[1]}`)
    : io.to(`user:${parts[0]}`).to(`user:${parts[1]}`);
  target.emit(eventName, payload);
}

function syncAdminState() {
  io.to('admins').emit('admin:state', getAdminStatePayload());
}

async function sendPushToUser(userNorm, payloadObj) {
  if (!pushEnabled) return;
  const subs = state.pushSubscriptions[userNorm];
  if (!Array.isArray(subs) || subs.length === 0) return;

  const payload = JSON.stringify({
    title: String(payloadObj.title || 'Семейный чат').slice(0, 120),
    body: String(payloadObj.body || '').slice(0, 240),
    roomId: String(payloadObj.roomId || 'family')
  });

  const keep = [];
  let changed = false;

  await Promise.all(subs.map(async (subscription) => {
    try {
      await webpush.sendNotification(subscription, payload);
      keep.push(subscription);
    } catch (err) {
      const status = err?.statusCode;
      if (status === 404 || status === 410) {
        changed = true;
      } else {
        keep.push(subscription);
        console.warn('[PUSH] Ошибка отправки:', status || err?.message || err);
      }
    }
  }));

  if (changed) {
    state.pushSubscriptions[userNorm] = keep;
    saveState();
    syncAdminState();
  }
}

async function sendPushForMessage(roomId, authorNorm, payloadObj) {
  if (!pushEnabled) return;
  if (roomId === 'family') {
    const targets = state.members
      .map((m) => normalizeName(m.name))
      .filter((n) => n && n !== authorNorm);
    await Promise.all(targets.map((n) => sendPushToUser(n, payloadObj)));
    return;
  }
  const partner = getDmPartner(authorNorm, roomId);
  if (partner) {
    await sendPushToUser(partner, payloadObj);
  }
}

function normalizeCategory(cat) {
  const c = String(cat || '').trim();
  const match = SHOPPING_CATEGORIES.find((x) => x.toLowerCase() === c.toLowerCase());
  return match || 'Другое';
}

function findIndexByTitle(list, title) {
  const needle = String(title || '').trim().toLowerCase();
  if (!needle) return -1;
  const exact = list.findIndex((item) => !item.done && item.title.toLowerCase() === needle);
  if (exact !== -1) return exact;
  return list.findIndex((item) => !item.done && (item.title.toLowerCase().includes(needle) || needle.includes(item.title.toLowerCase())));
}

function parseAiJson(rawText) {
  const cleaned = String(rawText || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const parsed = JSON.parse(cleaned);
  return {
    reply: typeof parsed?.reply === 'string' ? parsed.reply.trim() : 'Готово!',
    addShopping: Array.isArray(parsed?.addShopping) ? parsed.addShopping : [],
    doneShopping: Array.isArray(parsed?.doneShopping) ? parsed.doneShopping : [],
    addTasks: Array.isArray(parsed?.addTasks) ? parsed.addTasks : [],
    doneTasks: Array.isArray(parsed?.doneTasks) ? parsed.doneTasks : []
  };
}

function applyAiChanges(parsed, authorName) {
  let shoppingChanged = false;
  let tasksChanged = false;
  const addedShopping = [];
  const doneShopping = [];
  const addedTasks = [];
  const doneTasks = [];

  for (const item of parsed.addShopping) {
    const title = String(item?.title || '').trim().slice(0, 120);
    if (!title) continue;
    const category = normalizeCategory(item?.category);
    const exists = state.shopping.some((x) => !x.done && x.title.toLowerCase() === title.toLowerCase());
    if (!exists) {
      state.shopping.unshift({
        id: createId('shop'),
        title,
        category,
        done: false,
        createdBy: authorName || 'ИИ',
        createdAt: Date.now()
      });
      addedShopping.push(title);
      shoppingChanged = true;
    }
  }

  for (const titleRaw of parsed.doneShopping) {
    const idx = findIndexByTitle(state.shopping, titleRaw);
    if (idx !== -1) {
      state.shopping[idx].done = true;
      doneShopping.push(state.shopping[idx].title);
      shoppingChanged = true;
    }
  }

  for (const item of parsed.addTasks) {
    const title = String(item?.title || '').trim().slice(0, 160);
    if (!title) continue;
    const assignee = String(item?.assignee || '').trim().slice(0, 40);
    const due = String(item?.due || '').trim().slice(0, 60);
    state.tasks.unshift({
      id: createId('task'),
      title,
      assignee,
      due,
      done: false,
      createdBy: authorName || 'ИИ',
      createdAt: Date.now()
    });
    addedTasks.push(title);
    tasksChanged = true;
  }

  for (const titleRaw of parsed.doneTasks) {
    const idx = findIndexByTitle(state.tasks, titleRaw);
    if (idx !== -1) {
      state.tasks[idx].done = true;
      doneTasks.push(state.tasks[idx].title);
      tasksChanged = true;
    }
  }

  return {
    shoppingChanged,
    tasksChanged,
    actions: { addedShopping, doneShopping, addedTasks, doneTasks }
  };
}

function buildCorsOrigin() {
  if (!ALLOWED_ORIGIN || ALLOWED_ORIGIN === '*') return '*';
  const list = ALLOWED_ORIGIN.split(',').map((s) => s.trim()).filter(Boolean);
  return list.length === 1 ? list[0] : list;
}

const app = express();
const corsOrigin = buildCorsOrigin();
app.use(cors({ origin: corsOrigin }));
app.use(express.json({ limit: '5mb' }));

app.get('/health', (_req, res) => {
  res.json({ status: 'ok' });
});

app.get('/push/public-key', (_req, res) => {
  res.json({ publicKey: VAPID_PUBLIC_KEY || '' });
});

app.get('/rtc/config', (_req, res) => {
  const iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];
  if (TURN_URL) {
    const turnEntry = { urls: TURN_URL };
    if (TURN_USER) turnEntry.username = TURN_USER;
    if (TURN_PASS) turnEntry.credential = TURN_PASS;
    iceServers.push(turnEntry);
  }
  res.json({ iceServers });
});

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: corsOrigin, methods: ['GET', 'POST'] },
  maxHttpBufferSize: 5e6
});

function requireUser(socket) {
  return socket.data?.user || null;
}

function requireAdmin(socket) {
  if (!socket.data?.isAdmin) {
    socket.emit('error:auth', { message: 'Требуется авторизация администратора.' });
    return false;
  }
  return true;
}

function sanitizeBackupData(data) {
  if (!data || typeof data !== 'object') return null;

  const members = Array.isArray(data.members)
    ? data.members
        .filter((m) => m && typeof m.name === 'string' && cleanDisplayName(m.name))
        .map((m) => ({ name: cleanDisplayName(m.name), avatar: cleanAvatar(m.avatar) }))
    : [];

  const uniqueMembers = [];
  const seen = new Set();
  for (const m of members) {
    const n = normalizeName(m.name);
    if (!seen.has(n)) {
      seen.add(n);
      uniqueMembers.push(m);
    }
  }

  const familyRaw = data.rooms?.family || data.familyRoom || { messages: [], pinnedId: null };
  const familyRoom = ensureRoomShape({
    messages: Array.isArray(familyRaw.messages)
      ? familyRaw.messages
          .filter((msg) => msg && typeof msg.id === 'string' && typeof msg.author === 'string')
          .slice(-MAX_MESSAGES_PER_ROOM)
      : [],
    pinnedId: typeof familyRaw.pinnedId === 'string' ? familyRaw.pinnedId : null
  });

  const aiMessages = Array.isArray(data.aiMessages)
    ? data.aiMessages.filter((m) => m && typeof m.id === 'string' && typeof m.text === 'string').slice(-MAX_AI_MESSAGES)
    : [];

  const shopping = Array.isArray(data.shopping)
    ? data.shopping
        .filter((s) => s && typeof s.id === 'string' && typeof s.title === 'string')
        .map((s) => ({
          id: s.id,
          title: String(s.title).trim().slice(0, 120),
          category: normalizeCategory(s.category),
          done: Boolean(s.done),
          createdBy: cleanDisplayName(s.createdBy || 'Семья'),
          createdAt: Number(s.createdAt) || Date.now()
        }))
    : [];

  const tasks = Array.isArray(data.tasks)
    ? data.tasks
        .filter((t) => t && typeof t.id === 'string' && typeof t.title === 'string')
        .map((t) => ({
          id: t.id,
          title: String(t.title).trim().slice(0, 160),
          assignee: String(t.assignee || '').trim().slice(0, 40),
          due: String(t.due || '').trim().slice(0, 60),
          done: Boolean(t.done),
          createdBy: cleanDisplayName(t.createdBy || 'Семья'),
          createdAt: Number(t.createdAt) || Date.now()
        }))
    : [];

  return { members: uniqueMembers, familyRoom, aiMessages, shopping, tasks };
}

io.on('connection', (socket) => {
  // === АВТОРИЗАЦИЯ УЧАСТНИКА ===
  socket.on('join', (payload = {}) => {
    const displayName = cleanDisplayName(payload.name);
    const userNorm = normalizeName(displayName);
    const pin = typeof payload.pin === 'string' ? payload.pin.trim() : '';

    if (!displayName || !userNorm) {
      socket.emit('error:auth', { message: 'Введите имя участника.' });
      return;
    }

    if (FAMILY_PIN && !safeEqual(pin, FAMILY_PIN)) {
      socket.emit('error:auth', { message: 'Неверный семейный код (PIN).' });
      return;
    }

    const avatar = cleanAvatar(payload.avatar);

    if (socket.data?.user?.norm) {
      socket.leave(`user:${socket.data.user.norm}`);
    }

    const existingIdx = state.members.findIndex((m) => normalizeName(m.name) === userNorm);
    let finalName = displayName;
    if (existingIdx !== -1) {
      finalName = state.members[existingIdx].name;
      state.members[existingIdx].avatar = avatar;
    } else {
      state.members.push({ name: finalName, avatar });
    }
    saveState();

    socket.data.user = { name: finalName, norm: userNorm, avatar };
    socket.join('family');
    socket.join(`user:${userNorm}`);

    socket.emit('state', {
      me: { name: finalName, avatar },
      members: state.members,
      onlineUsers: getOnlineUsers(),
      rooms: getRoomsForUser(userNorm),
      aiMessages: state.aiMessages,
      shopping: state.shopping,
      tasks: state.tasks,
      pushEnabled
    });

    broadcastPresence();
  });

  // === СООБЩЕНИЯ (family и dm:...) ===
  socket.on('chat:send', (payload = {}) => {
    const user = requireUser(socket);
    if (!user) return socket.emit('error:auth', { message: 'Сначала войдите в чат.' });

    const roomId = typeof payload.roomId === 'string' ? payload.roomId : 'family';
    if (!hasRoomAccess(user.norm, roomId)) return;

    const type = ['text', 'image', 'voice'].includes(payload.type) ? payload.type : 'text';
    const text = typeof payload.text === 'string' ? payload.text.trim().slice(0, 4000) : '';
    let mediaData = null;

    if (type === 'image') {
      if (!isSafeImageDataUrl(payload.mediaData)) return;
      mediaData = payload.mediaData;
    } else if (type === 'voice') {
      if (!isSafeAudioDataUrl(payload.mediaData)) return;
      mediaData = payload.mediaData;
    } else if (!text) {
      return;
    }

    let replyTo = null;
    if (payload.replyTo && typeof payload.replyTo.id === 'string') {
      replyTo = {
        id: payload.replyTo.id,
        author: cleanDisplayName(payload.replyTo.author || ''),
        text: String(payload.replyTo.text || '').slice(0, 180),
        type: ['text', 'image', 'voice'].includes(payload.replyTo.type) ? payload.replyTo.type : 'text'
      };
    }

    const room = ensureRoom(roomId);
    if (!room) return;

    const message = {
      id: createId('msg'),
      roomId,
      type,
      author: user.name,
      avatar: user.avatar,
      text,
      mediaData,
      replyTo,
      createdAt: Date.now(),
      edited: false,
      reactions: {}
    };

    room.messages.push(message);
    if (room.messages.length > MAX_MESSAGES_PER_ROOM) {
      room.messages = room.messages.slice(-MAX_MESSAGES_PER_ROOM);
    }
    saveState();

    emitToRoom(roomId, 'chat:message', { roomId, message });
    if (roomId === 'family') syncAdminState();

    const previewBody = type === 'image' ? 'Фото' : type === 'voice' ? 'Голосовое сообщение' : text.slice(0, 120);
    const pushTitle = roomId === 'family' ? `${user.name} · Общий чат` : user.name;
    sendPushForMessage(roomId, user.norm, { title: pushTitle, body: previewBody, roomId }).catch(() => {});
  });

  socket.on('chat:edit', (payload = {}) => {
    const user = requireUser(socket);
    if (!user) return;
    const roomId = typeof payload.roomId === 'string' ? payload.roomId : '';
    if (!hasRoomAccess(user.norm, roomId)) return;

    const text = typeof payload.text === 'string' ? payload.text.trim().slice(0, 4000) : '';
    if (!text) return;

    const room = state.rooms[roomId];
    if (!room) return;
    const msg = room.messages.find((m) => m.id === payload.id);
    if (!msg || normalizeName(msg.author) !== user.norm) return;

    msg.text = text;
    msg.edited = true;
    saveState();

    emitToRoom(roomId, 'chat:update', { roomId, message: msg });
    if (roomId === 'family') syncAdminState();
  });

  socket.on('chat:delete', (payload = {}) => {
    const user = requireUser(socket);
    if (!user) return;
    const roomId = typeof payload.roomId === 'string' ? payload.roomId : '';
    if (!hasRoomAccess(user.norm, roomId)) return;

    const room = state.rooms[roomId];
    if (!room) return;
    const idx = room.messages.findIndex((m) => m.id === payload.id);
    if (idx === -1) return;
    if (normalizeName(room.messages[idx].author) !== user.norm) return;

    const [removed] = room.messages.splice(idx, 1);
    if (room.pinnedId === removed.id) {
      room.pinnedId = null;
      emitToRoom(roomId, 'chat:pin', { roomId, pinnedId: null });
    }
    saveState();

    emitToRoom(roomId, 'chat:delete', { roomId, id: removed.id });
    if (roomId === 'family') syncAdminState();
  });

  socket.on('chat:react', (payload = {}) => {
    const user = requireUser(socket);
    if (!user) return;
    const roomId = typeof payload.roomId === 'string' ? payload.roomId : '';
    if (!hasRoomAccess(user.norm, roomId)) return;

    const emoji = typeof payload.emoji === 'string' ? payload.emoji : '';
    if (!ALLOWED_REACTIONS.includes(emoji)) return;

    const room = state.rooms[roomId];
    if (!room) return;
    const msg = room.messages.find((m) => m.id === payload.id);
    if (!msg) return;

    if (!msg.reactions || typeof msg.reactions !== 'object') msg.reactions = {};
    const list = Array.isArray(msg.reactions[emoji]) ? [...msg.reactions[emoji]] : [];
    const existingIdx = list.findIndex((n) => normalizeName(n) === user.norm);
    if (existingIdx !== -1) {
      list.splice(existingIdx, 1);
    } else {
      list.push(user.name);
    }
    if (list.length === 0) {
      delete msg.reactions[emoji];
    } else {
      msg.reactions[emoji] = list;
    }
    saveState();

    emitToRoom(roomId, 'chat:update', { roomId, message: msg });
    if (roomId === 'family') syncAdminState();
  });

  socket.on('chat:pin', (payload = {}) => {
    const user = requireUser(socket);
    if (!user) return;
    const roomId = typeof payload.roomId === 'string' ? payload.roomId : '';
    if (!hasRoomAccess(user.norm, roomId)) return;

    const room = ensureRoom(roomId);
    if (!room) return;
    const targetId = typeof payload.id === 'string' && payload.id ? payload.id : null;
    if (targetId && !room.messages.some((m) => m.id === targetId)) return;

    room.pinnedId = room.pinnedId === targetId ? null : targetId;
    saveState();

    emitToRoom(roomId, 'chat:pin', { roomId, pinnedId: room.pinnedId });
    if (roomId === 'family') syncAdminState();
  });

  socket.on('chat:typing', (payload = {}) => {
    const user = requireUser(socket);
    if (!user) return;
    const roomId = typeof payload.roomId === 'string' ? payload.roomId : '';
    if (!hasRoomAccess(user.norm, roomId)) return;

    emitToRoom(roomId, 'chat:typing', {
      roomId,
      name: user.name,
      isTyping: Boolean(payload.isTyping)
    }, socket);
  });

  // === ЗВОНКИ 1 НА 1 (WebRTC сигналинг) ===
  socket.on('call:invite', (payload = {}) => {
    const user = requireUser(socket);
    if (!user) return;
    const roomId = typeof payload.roomId === 'string' ? payload.roomId : '';
    const targetNorm = getDmPartner(user.norm, roomId);
    if (!targetNorm || targetNorm === user.norm) return;

    const callId = typeof payload.callId === 'string' && payload.callId ? payload.callId : createId('call');
    const mode = payload.mode === 'video' ? 'video' : 'audio';

    io.to(`user:${targetNorm}`).emit('call:incoming', {
      roomId,
      callId,
      from: user.name,
      avatar: user.avatar,
      mode
    });

    sendPushToUser(targetNorm, {
      title: `Звонок от ${user.name}`,
      body: mode === 'video' ? 'Входящий видеозвонок' : 'Входящий аудиозвонок',
      roomId
    }).catch(() => {});
  });

  socket.on('call:accept', (payload = {}) => {
    const user = requireUser(socket);
    if (!user) return;
    const roomId = typeof payload.roomId === 'string' ? payload.roomId : '';
    const targetNorm = getDmPartner(user.norm, roomId);
    if (!targetNorm || targetNorm === user.norm || !payload.callId) return;

    io.to(`user:${targetNorm}`).emit('call:accepted', {
      roomId,
      callId: payload.callId,
      from: user.name
    });
  });

  socket.on('call:reject', (payload = {}) => {
    const user = requireUser(socket);
    if (!user) return;
    const roomId = typeof payload.roomId === 'string' ? payload.roomId : '';
    const targetNorm = getDmPartner(user.norm, roomId);
    if (!targetNorm || targetNorm === user.norm || !payload.callId) return;

    io.to(`user:${targetNorm}`).emit('call:rejected', {
      roomId,
      callId: payload.callId,
      from: user.name,
      reason: typeof payload.reason === 'string' ? payload.reason : 'declined'
    });
  });

  socket.on('call:signal', (payload = {}) => {
    const user = requireUser(socket);
    if (!user) return;
    const roomId = typeof payload.roomId === 'string' ? payload.roomId : '';
    const targetNorm = getDmPartner(user.norm, roomId);
    if (!targetNorm || targetNorm === user.norm || !payload.callId || !payload.data) return;

    io.to(`user:${targetNorm}`).emit('call:signal', {
      roomId,
      callId: payload.callId,
      from: user.name,
      data: payload.data
    });
  });

  socket.on('call:end', (payload = {}) => {
    const user = requireUser(socket);
    if (!user) return;
    const roomId = typeof payload.roomId === 'string' ? payload.roomId : '';
    const targetNorm = getDmPartner(user.norm, roomId);
    if (!targetNorm || targetNorm === user.norm || !payload.callId) return;

    io.to(`user:${targetNorm}`).emit('call:ended', {
      roomId,
      callId: payload.callId,
      from: user.name
    });
  });

  // === WEB PUSH ПОДПИСКА ===
  socket.on('push:subscribe', (payload = {}) => {
    const user = requireUser(socket);
    if (!user) return;
    const sub = payload.subscription;
    if (!sub || typeof sub.endpoint !== 'string' || !sub.keys || typeof sub.keys.p256dh !== 'string' || typeof sub.keys.auth !== 'string') {
      return;
    }

    if (!Array.isArray(state.pushSubscriptions[user.norm])) {
      state.pushSubscriptions[user.norm] = [];
    }
    const list = state.pushSubscriptions[user.norm];
    if (!list.some((item) => item.endpoint === sub.endpoint)) {
      list.push(sub);
      if (list.length > 10) list.shift();
      saveState();
      syncAdminState();
    }
    socket.emit('push:subscribed', { ok: true, count: list.length });
  });

  // === ИИ-АССИСТЕНТ ===
  socket.on('ai:send', async (payload = {}) => {
    const user = requireUser(socket);
    if (!user) return;
    const text = typeof payload.text === 'string' ? payload.text.trim().slice(0, 2000) : '';
    if (!text) return;

    const userMsg = {
      id: createId('aiu'),
      role: 'user',
      author: user.name,
      avatar: user.avatar,
      text,
      createdAt: Date.now()
    };
    state.aiMessages.push(userMsg);
    if (state.aiMessages.length > MAX_AI_MESSAGES) {
      state.aiMessages = state.aiMessages.slice(-MAX_AI_MESSAGES);
    }
    saveState();
    io.to('family').emit('ai:message', { message: userMsg });
    syncAdminState();

    const now = Date.now();
    if (now - lastAiRequestAt < AI_COOLDOWN_MS) {
      socket.emit('error:ai', { message: 'Слишком частые запросы. Подождите 3 секунды.' });
      return;
    }
    lastAiRequestAt = now;

    if (!ai) {
      socket.emit('error:ai', { message: 'ИИ-ассистент не настроен: отсутствует GEMINI_API_KEY на сервере.' });
      return;
    }

    try {
      const openShopping = state.shopping
        .filter((s) => !s.done)
        .map((s) => `- ${s.title} (${s.category})`)
        .join('\n') || 'пусто';
      const openTasks = state.tasks
        .filter((t) => !t.done)
        .map((t) => `- ${t.title}${t.assignee ? ` [кто: ${t.assignee}]` : ''}${t.due ? ` [срок: ${t.due}]` : ''}`)
        .join('\n') || 'пусто';
      const membersList = state.members.map((m) => m.name).join(', ') || user.name;

      const systemInstruction = `Ты семейный ИИ-помощник. Отвечай по-русски коротко, дружелюбно и по делу.
Участники семьи: ${membersList}.
Сейчас пишет: ${user.name}.
Текущий список покупок (не куплено):
${openShopping}
Текущий список дел (не выполнено):
${openTasks}

Всегда возвращай СТРОГО валидный JSON без пояснений и без markdown-обёрток:
{
  "reply": "текст ответа семье",
  "addShopping": [{ "title": "название", "category": "Овощи|Молочное|Продукты|Бытовое|Питомец|Другое" }],
  "doneShopping": ["название купленного товара"],
  "addTasks": [{ "title": "задача", "assignee": "имя или пусто", "due": "время или пусто" }],
  "doneTasks": ["название выполненной задачи"]
}`;

      const response = await ai.models.generateContent({
        model: GEMINI_MODEL,
        contents: text,
        config: {
          systemInstruction,
          responseMimeType: 'application/json'
        }
      });

      const rawText = typeof response?.text === 'string'
        ? response.text
        : response?.candidates?.[0]?.content?.parts?.[0]?.text || '';
      const parsed = parseAiJson(rawText);
      const { shoppingChanged, tasksChanged, actions } = applyAiChanges(parsed, user.name);

      const aiMsg = {
        id: createId('aim'),
        role: 'model',
        author: 'ИИ-ассистент',
        avatar: { emoji: '🤖', color: '#2481cc' },
        text: parsed.reply,
        actions,
        createdAt: Date.now()
      };
      state.aiMessages.push(aiMsg);
      if (state.aiMessages.length > MAX_AI_MESSAGES) {
        state.aiMessages = state.aiMessages.slice(-MAX_AI_MESSAGES);
      }
      saveState();

      io.to('family').emit('ai:message', { message: aiMsg });
      if (shoppingChanged) io.to('family').emit('shopping:update', { shopping: state.shopping });
      if (tasksChanged) io.to('family').emit('tasks:update', { tasks: state.tasks });
      syncAdminState();
    } catch (err) {
      console.error('[AI] Ошибка Gemini API:', err?.message || err);
      socket.emit('error:ai', { message: 'Не удалось получить ответ от ИИ. Попробуйте ещё раз.' });
    }
  });

  // === СПИСОК ПОКУПОК ===
  socket.on('shopping:add', (payload = {}) => {
    const user = requireUser(socket);
    if (!user) return;
    const title = String(payload.title || '').trim().slice(0, 120);
    if (!title) return;
    state.shopping.unshift({
      id: createId('shop'),
      title,
      category: normalizeCategory(payload.category),
      done: false,
      createdBy: user.name,
      createdAt: Date.now()
    });
    saveState();
    io.to('family').emit('shopping:update', { shopping: state.shopping });
    syncAdminState();
  });

  socket.on('shopping:toggle', (payload = {}) => {
    const user = requireUser(socket);
    if (!user) return;
    const item = state.shopping.find((s) => s.id === payload.id);
    if (!item) return;
    item.done = !item.done;
    saveState();
    io.to('family').emit('shopping:update', { shopping: state.shopping });
    syncAdminState();
  });

  socket.on('shopping:delete', (payload = {}) => {
    const user = requireUser(socket);
    if (!user) return;
    const before = state.shopping.length;
    state.shopping = state.shopping.filter((s) => s.id !== payload.id);
    if (state.shopping.length === before) return;
    saveState();
    io.to('family').emit('shopping:update', { shopping: state.shopping });
    syncAdminState();
  });

  // === СПИСОК ДЕЛ ===
  socket.on('tasks:add', (payload = {}) => {
    const user = requireUser(socket);
    if (!user) return;
    const title = String(payload.title || '').trim().slice(0, 160);
    if (!title) return;
    state.tasks.unshift({
      id: createId('task'),
      title,
      assignee: String(payload.assignee || '').trim().slice(0, 40),
      due: String(payload.due || '').trim().slice(0, 60),
      done: false,
      createdBy: user.name,
      createdAt: Date.now()
    });
    saveState();
    io.to('family').emit('tasks:update', { tasks: state.tasks });
    syncAdminState();
  });

  socket.on('tasks:toggle', (payload = {}) => {
    const user = requireUser(socket);
    if (!user) return;
    const item = state.tasks.find((t) => t.id === payload.id);
    if (!item) return;
    item.done = !item.done;
    saveState();
    io.to('family').emit('tasks:update', { tasks: state.tasks });
    syncAdminState();
  });

  socket.on('tasks:delete', (payload = {}) => {
    const user = requireUser(socket);
    if (!user) return;
    const before = state.tasks.length;
    state.tasks = state.tasks.filter((t) => t.id !== payload.id);
    if (state.tasks.length === before) return;
    saveState();
    io.to('family').emit('tasks:update', { tasks: state.tasks });
    syncAdminState();
  });

  // === АДМИН-ПАНЕЛЬ ===
  socket.on('admin:join', (payload = {}) => {
    if (!ADMIN_PIN) {
      socket.emit('error:auth', { message: 'ADMIN_PIN не задан на сервере — доступ в админ-панель отключён.' });
      return;
    }
    const adminPin = typeof payload.adminPin === 'string' ? payload.adminPin.trim() : '';
    if (!safeEqual(adminPin, ADMIN_PIN)) {
      socket.emit('error:auth', { message: 'Неверный пароль администратора.' });
      return;
    }
    socket.data.isAdmin = true;
    socket.join('admins');
    socket.emit('admin:state', getAdminStatePayload());
  });

  socket.on('admin:member:delete', (payload = {}) => {
    if (!requireAdmin(socket)) return;
    const targetNorm = normalizeName(payload.name);
    if (!targetNorm) return;

    const before = state.members.length;
    state.members = state.members.filter((m) => normalizeName(m.name) !== targetNorm);
    if (state.members.length === before) return;
    delete state.pushSubscriptions[targetNorm];
    saveState();

    for (const s of io.sockets.sockets.values()) {
      if (s.data?.user?.norm === targetNorm) {
        s.emit('error:auth', { message: 'Ваш профиль был удалён администратором.' });
        s.leave('family');
        s.leave(`user:${targetNorm}`);
        s.data.user = null;
      }
    }

    broadcastPresence();
    socket.emit('admin:toast', { ok: true, message: 'Участник удалён.' });
  });

  socket.on('admin:push:clear', (payload = {}) => {
    if (!requireAdmin(socket)) return;
    const targetNorm = normalizeName(payload.name);
    if (!targetNorm) return;
    state.pushSubscriptions[targetNorm] = [];
    saveState();
    syncAdminState();
    socket.emit('admin:toast', { ok: true, message: 'Web Push подписки сброшены.' });
  });

  socket.on('admin:message:delete', (payload = {}) => {
    if (!requireAdmin(socket)) return;
    if (payload.roomId !== 'family') return;
    const room = ensureRoom('family');
    const idx = room.messages.findIndex((m) => m.id === payload.id);
    if (idx === -1) return;

    const [removed] = room.messages.splice(idx, 1);
    if (room.pinnedId === removed.id) {
      room.pinnedId = null;
      emitToRoom('family', 'chat:pin', { roomId: 'family', pinnedId: null });
    }
    saveState();
    emitToRoom('family', 'chat:delete', { roomId: 'family', id: removed.id });
    syncAdminState();
    socket.emit('admin:toast', { ok: true, message: 'Сообщение удалено.' });
  });

  socket.on('admin:room:clear', (payload = {}) => {
    if (!requireAdmin(socket)) return;
    if (payload.roomId !== 'family') return;
    const room = ensureRoom('family');
    room.messages = [];
    room.pinnedId = null;
    saveState();

    for (const s of io.sockets.sockets.values()) {
      if (s.data?.user?.norm) {
        s.emit('state', {
          me: { name: s.data.user.name, avatar: s.data.user.avatar },
          members: state.members,
          onlineUsers: getOnlineUsers(),
          rooms: getRoomsForUser(s.data.user.norm),
          aiMessages: state.aiMessages,
          shopping: state.shopping,
          tasks: state.tasks,
          pushEnabled
        });
      }
    }
    syncAdminState();
    socket.emit('admin:toast', { ok: true, message: 'Общий чат полностью очищен.' });
  });

  socket.on('admin:data:clear', (payload = {}) => {
    if (!requireAdmin(socket)) return;
    const target = payload.target;
    if (target === 'ai') {
      state.aiMessages = [];
      saveState();
      for (const s of io.sockets.sockets.values()) {
        if (s.data?.user?.norm) {
          s.emit('state', {
            me: { name: s.data.user.name, avatar: s.data.user.avatar },
            members: state.members,
            onlineUsers: getOnlineUsers(),
            rooms: getRoomsForUser(s.data.user.norm),
            aiMessages: state.aiMessages,
            shopping: state.shopping,
            tasks: state.tasks,
            pushEnabled
          });
        }
      }
      syncAdminState();
      socket.emit('admin:toast', { ok: true, message: 'История ИИ очищена.' });
    } else if (target === 'shoppingDone') {
      state.shopping = state.shopping.filter((s) => !s.done);
      saveState();
      io.to('family').emit('shopping:update', { shopping: state.shopping });
      syncAdminState();
      socket.emit('admin:toast', { ok: true, message: 'Купленные покупки удалены.' });
    } else if (target === 'tasksDone') {
      state.tasks = state.tasks.filter((t) => !t.done);
      saveState();
      io.to('family').emit('tasks:update', { tasks: state.tasks });
      syncAdminState();
      socket.emit('admin:toast', { ok: true, message: 'Выполненные дела удалены.' });
    }
  });

  socket.on('admin:backup:export', () => {
    if (!requireAdmin(socket)) return;
    // Личные переписки dm:... никогда не экспортируются в админку.
    const exportPayload = {
      version: 1,
      exportedAt: new Date().toISOString(),
      members: state.members,
      rooms: {
        family: ensureRoomShape(state.rooms.family)
      },
      aiMessages: state.aiMessages,
      shopping: state.shopping,
      tasks: state.tasks
    };
    socket.emit('admin:backup:data', { data: exportPayload, exportedAt: exportPayload.exportedAt });
  });

  socket.on('admin:backup:import', (payload = {}) => {
    if (!requireAdmin(socket)) return;
    const clean = sanitizeBackupData(payload.data);
    if (!clean) {
      socket.emit('admin:toast', { ok: false, message: 'Некорректный формат файла резервной копии.' });
      return;
    }

    state.members = clean.members;
    state.rooms.family = clean.familyRoom;
    state.aiMessages = clean.aiMessages;
    state.shopping = clean.shopping;
    state.tasks = clean.tasks;
    saveState();

    for (const s of io.sockets.sockets.values()) {
      if (s.data?.user?.norm) {
        s.emit('state', {
          me: { name: s.data.user.name, avatar: s.data.user.avatar },
          members: state.members,
          onlineUsers: getOnlineUsers(),
          rooms: getRoomsForUser(s.data.user.norm),
          aiMessages: state.aiMessages,
          shopping: state.shopping,
          tasks: state.tasks,
          pushEnabled
        });
      }
    }
    broadcastPresence();
    socket.emit('admin:toast', { ok: true, message: 'Резервная копия успешно восстановлена.' });
  });

  socket.on('disconnect', () => {
    if (socket.data?.user) {
      broadcastPresence();
    }
  });
});

server.listen(PORT, () => {
  console.log(`Семейный чат сервер запущен на порту ${PORT}`);
});
