import 'dotenv/config';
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
import { createServer as createViteServer } from 'vite';
import {
  ALLOWED_REACTIONS,
  MAX_AI_MESSAGES,
  MAX_MESSAGES_PER_ROOM,
  cleanAvatar,
  cleanDisplayName,
  getDmPartner,
  getDmParticipants,
  hasRoomAccess,
  isSafeAudioDataUrl,
  isSafeImageDataUrl,
  isValidDmRoomId,
  normalizeCategory,
  normalizeName,
  parseAiJson,
  type ChatMessage,
  type Member,
  type RoomData,
  type ShoppingItem,
  type TaskItem,
} from './server/protocol';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEPLOY_DIR = path.resolve(__dirname, 'deploy');
const DATA_FILE = path.resolve(__dirname, 'data.json');
const AI_COOLDOWN_MS = 3000;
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
  ? new GoogleGenAI({
      apiKey: process.env.GEMINI_API_KEY,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    })
  : null;

let pushEnabled = false;
if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
  try {
    webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
    pushEnabled = true;
  } catch (err) {
    console.warn('[PUSH] VAPID setup failed:', err instanceof Error ? err.message : err);
  }
}

interface AiMessage {
  id: string;
  role: 'user' | 'model';
  author: string;
  avatar: { emoji: string; color: string };
  text: string;
  actions?: {
    addedShopping: string[];
    doneShopping: string[];
    addedTasks: string[];
    doneTasks: string[];
  };
  createdAt: number;
}

interface PushSub {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

interface AppState {
  members: Member[];
  rooms: Record<string, RoomData>;
  pushSubscriptions: Record<string, PushSub[]>;
  aiMessages: AiMessage[];
  shopping: ShoppingItem[];
  tasks: TaskItem[];
}

function safeEqual(a: unknown, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const hashA = crypto.createHash('sha256').update(a).digest();
  const hashB = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function createId(prefix = 'id'): string {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

function ensureRoomShape(room: Partial<RoomData> | undefined): RoomData {
  return {
    messages: Array.isArray(room?.messages) ? room.messages.slice(-MAX_MESSAGES_PER_ROOM) : [],
    pinnedId: typeof room?.pinnedId === 'string' ? room.pinnedId : null,
  };
}

function createEmptyState(): AppState {
  return {
    members: [],
    rooms: { family: { messages: [], pinnedId: null } },
    pushSubscriptions: {},
    aiMessages: [],
    shopping: [],
    tasks: [],
  };
}

function loadState(): AppState {
  try {
    if (!fs.existsSync(DATA_FILE)) return createEmptyState();
    const parsed = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    const rooms: Record<string, RoomData> = { family: ensureRoomShape(parsed?.rooms?.family) };
    if (parsed?.rooms && typeof parsed.rooms === 'object') {
      for (const [key, val] of Object.entries(parsed.rooms)) {
        if (key === 'family' || FORBIDDEN_KEYS.has(key)) continue;
        if (isValidDmRoomId(key)) rooms[key] = ensureRoomShape(val as Partial<RoomData>);
      }
    }
    const pushSubscriptions: Record<string, PushSub[]> = {};
    if (parsed?.pushSubscriptions && typeof parsed.pushSubscriptions === 'object') {
      for (const [key, list] of Object.entries(parsed.pushSubscriptions)) {
        if (FORBIDDEN_KEYS.has(key) || !Array.isArray(list)) continue;
        pushSubscriptions[key] = (list as PushSub[]).filter((s) => s && typeof s.endpoint === 'string');
      }
    }
    return {
      members: Array.isArray(parsed?.members) ? parsed.members : [],
      rooms,
      pushSubscriptions,
      aiMessages: Array.isArray(parsed?.aiMessages) ? parsed.aiMessages.slice(-MAX_AI_MESSAGES) : [],
      shopping: Array.isArray(parsed?.shopping) ? parsed.shopping : [],
      tasks: Array.isArray(parsed?.tasks) ? parsed.tasks : [],
    };
  } catch {
    return createEmptyState();
  }
}

const state = loadState();
let lastAiRequestAt = 0;

function saveState() {
  try {
    const tmp = `${DATA_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
    fs.renameSync(tmp, DATA_FILE);
  } catch (err) {
    console.error('[DATA] save error:', err);
  }
}

function ensureRoom(roomId: string): RoomData | null {
  if (FORBIDDEN_KEYS.has(roomId)) return null;
  if (!state.rooms[roomId]) state.rooms[roomId] = { messages: [], pinnedId: null };
  return state.rooms[roomId];
}

function findIndexByTitle<T extends { done: boolean; title: string }>(list: T[], title: unknown): number {
  const needle = String(title ?? '').trim().toLowerCase();
  if (!needle) return -1;
  const exact = list.findIndex((item) => !item.done && item.title.toLowerCase() === needle);
  if (exact !== -1) return exact;
  return list.findIndex(
    (item) => !item.done && (item.title.toLowerCase().includes(needle) || needle.includes(item.title.toLowerCase()))
  );
}

function applyAiChanges(parsed: ReturnType<typeof parseAiJson>, authorName: string) {
  let shoppingChanged = false;
  let tasksChanged = false;
  const addedShopping: string[] = [];
  const doneShopping: string[] = [];
  const addedTasks: string[] = [];
  const doneTasks: string[] = [];

  for (const item of parsed.addShopping) {
    const title = String(item?.title || '').trim().slice(0, 120);
    if (!title) continue;
    const category = normalizeCategory(item?.category);
    if (!state.shopping.some((x) => !x.done && x.title.toLowerCase() === title.toLowerCase())) {
      state.shopping.unshift({ id: createId('shop'), title, category, done: false, createdBy: authorName || 'ИИ', createdAt: Date.now() });
      addedShopping.push(title);
      shoppingChanged = true;
    }
  }
  for (const t of parsed.doneShopping) {
    const idx = findIndexByTitle(state.shopping, t);
    if (idx !== -1) {
      state.shopping[idx].done = true;
      doneShopping.push(state.shopping[idx].title);
      shoppingChanged = true;
    }
  }
  for (const item of parsed.addTasks) {
    const title = String(item?.title || '').trim().slice(0, 160);
    if (!title) continue;
    state.tasks.unshift({
      id: createId('task'),
      title,
      assignee: String(item?.assignee || '').trim().slice(0, 40),
      due: String(item?.due || '').trim().slice(0, 60),
      done: false,
      createdBy: authorName || 'ИИ',
      createdAt: Date.now(),
    });
    addedTasks.push(title);
    tasksChanged = true;
  }
  for (const t of parsed.doneTasks) {
    const idx = findIndexByTitle(state.tasks, t);
    if (idx !== -1) {
      state.tasks[idx].done = true;
      doneTasks.push(state.tasks[idx].title);
      tasksChanged = true;
    }
  }

  return { shoppingChanged, tasksChanged, actions: { addedShopping, doneShopping, addedTasks, doneTasks } };
}

function sanitizeBackupData(data: Record<string, unknown> | null | undefined) {
  if (!data || typeof data !== 'object') return null;
  const membersRaw = Array.isArray(data.members) ? data.members : [];
  const uniqueMembers: Member[] = [];
  const seen = new Set<string>();
  for (const m of membersRaw) {
    if (!m || typeof m !== 'object') continue;
    const display = cleanDisplayName((m as Member).name);
    const norm = normalizeName(display);
    if (!display || seen.has(norm)) continue;
    seen.add(norm);
    uniqueMembers.push({ name: display, avatar: cleanAvatar((m as Member).avatar) });
  }
  const roomsObj = data.rooms && typeof data.rooms === 'object' ? (data.rooms as Record<string, Partial<RoomData>>) : {};
  const familyRaw = roomsObj.family || (data.familyRoom as Partial<RoomData>) || { messages: [], pinnedId: null };
  const familyRoom = ensureRoomShape({
    messages: Array.isArray(familyRaw.messages)
      ? familyRaw.messages.filter((m) => m && typeof m.id === 'string' && typeof m.author === 'string').slice(-MAX_MESSAGES_PER_ROOM)
      : [],
    pinnedId: typeof familyRaw.pinnedId === 'string' ? familyRaw.pinnedId : null,
  });
  const aiMessages = Array.isArray(data.aiMessages)
    ? (data.aiMessages as AiMessage[]).filter((m) => m && typeof m.id === 'string' && typeof m.text === 'string').slice(-MAX_AI_MESSAGES)
    : [];
  const shopping = Array.isArray(data.shopping)
    ? (data.shopping as ShoppingItem[])
        .filter((s) => s && typeof s.id === 'string' && typeof s.title === 'string')
        .map((s) => ({
          id: s.id,
          title: String(s.title).trim().slice(0, 120),
          category: normalizeCategory(s.category),
          done: Boolean(s.done),
          createdBy: cleanDisplayName(s.createdBy || 'Семья'),
          createdAt: Number(s.createdAt) || Date.now(),
        }))
    : [];
  const tasks = Array.isArray(data.tasks)
    ? (data.tasks as TaskItem[])
        .filter((t) => t && typeof t.id === 'string' && typeof t.title === 'string')
        .map((t) => ({
          id: t.id,
          title: String(t.title).trim().slice(0, 160),
          assignee: String(t.assignee || '').trim().slice(0, 40),
          due: String(t.due || '').trim().slice(0, 60),
          done: Boolean(t.done),
          createdBy: cleanDisplayName(t.createdBy || 'Семья'),
          createdAt: Number(t.createdAt) || Date.now(),
        }))
    : [];
  return { members: uniqueMembers, familyRoom, aiMessages, shopping, tasks };
}

async function start() {
  const app = express();
  const corsOrigin = !ALLOWED_ORIGIN || ALLOWED_ORIGIN === '*'
    ? '*'
    : ALLOWED_ORIGIN.split(',').map((s) => s.trim()).filter(Boolean);

  app.use(cors({ origin: corsOrigin }));
  app.use(express.json({ limit: '5mb' }));

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  app.get('/push/public-key', (_req, res) => {
    res.json({ publicKey: VAPID_PUBLIC_KEY || '' });
  });

  app.get('/rtc/config', (_req, res) => {
    const iceServers: Array<{ urls: string; username?: string; credential?: string }> = [
      { urls: 'stun:stun.l.google.com:19302' },
    ];
    if (TURN_URL) {
      const turn: { urls: string; username?: string; credential?: string } = { urls: TURN_URL };
      if (TURN_USER) turn.username = TURN_USER;
      if (TURN_PASS) turn.credential = TURN_PASS;
      iceServers.push(turn);
    }
    res.json({ iceServers });
  });

  // Static standalone files from /deploy for live preview & direct testing
  const staticMap: Record<string, { file: string; type: string }> = {
    '/client.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
    '/admin.html': { file: 'admin.html', type: 'text/html; charset=utf-8' },
    '/manifest.json': { file: 'manifest.json', type: 'application/manifest+json; charset=utf-8' },
    '/sw.js': { file: 'sw.js', type: 'application/javascript; charset=utf-8' },
  };
  for (const [route, meta] of Object.entries(staticMap)) {
    app.get(route, (_req, res) => {
      const target = path.resolve(DEPLOY_DIR, meta.file);
      if (!target.startsWith(DEPLOY_DIR + path.sep) || !fs.existsSync(target)) {
        res.status(404).send('Not found');
        return;
      }
      res.type(meta.type).sendFile(target);
    });
  }

  app.get('/api/deploy-files', (_req, res) => {
    const names = ['index.html', 'admin.html', 'manifest.json', 'sw.js', 'package.json', 'server.js'];
    const descriptions: Record<string, string> = {
      'index.html': 'Клиент под GitHub Pages (HTML + CSS + JS)',
      'admin.html': 'Админ-панель под GitHub Pages (HTML + CSS + JS)',
      'manifest.json': 'PWA-манифест со встроенной SVG-иконкой',
      'sw.js': 'Service Worker для Web Push и кликов по уведомлениям',
      'package.json': 'Конфигурация сервера (ESM, Node.js 22+)',
      'server.js': 'Сервер под Render (Express, Socket.IO, Gemini, Web Push)',
    };
    const files = names.map((name) => {
      const target = path.resolve(DEPLOY_DIR, name);
      const content = target.startsWith(DEPLOY_DIR + path.sep) && fs.existsSync(target)
        ? fs.readFileSync(target, 'utf8')
        : '';
      return { name, description: descriptions[name] || '', content, bytes: Buffer.byteLength(content, 'utf8') };
    });
    res.json({ files });
  });

  const server = http.createServer(app);
  const io = new Server(server, {
    cors: { origin: corsOrigin, methods: ['GET', 'POST'] },
    maxHttpBufferSize: 5e6,
  });

  const getOnlineUsers = () => {
    const set = new Set<string>();
    for (const s of io.sockets.sockets.values()) {
      if (s.data?.user?.name) set.add(s.data.user.name);
    }
    return Array.from(set);
  };

  const getRoomsForUser = (userNorm: string) => {
    const accessible: Record<string, RoomData> = { family: ensureRoomShape(state.rooms.family) };
    for (const [rid, data] of Object.entries(state.rooms)) {
      if (rid !== 'family' && hasRoomAccess(userNorm, rid)) accessible[rid] = ensureRoomShape(data);
    }
    return accessible;
  };

  const getPushCounts = () => {
    const counts: Record<string, number> = {};
    for (const m of state.members) {
      counts[m.name] = (state.pushSubscriptions[normalizeName(m.name)] || []).length;
    }
    return counts;
  };

  const getAdminStatePayload = () => ({
    members: state.members,
    onlineUsers: getOnlineUsers(),
    pushCounts: getPushCounts(),
    familyRoom: ensureRoomShape(state.rooms.family),
    aiMessages: state.aiMessages,
    shopping: state.shopping,
    tasks: state.tasks,
    pushEnabled,
  });

  const syncAdmin = () => io.to('admins').emit('admin:state', getAdminStatePayload());
  const broadcastPresence = () => {
    io.emit('chat:presence', { members: state.members, onlineUsers: getOnlineUsers() });
    syncAdmin();
  };

  const emitToRoom = (roomId: string, event: string, payload: unknown, excludeSocket?: { to: (r: string) => { emit: (e: string, p: unknown) => void; to: (r2: string) => { emit: (e: string, p: unknown) => void } } }) => {
    if (roomId === 'family') {
      (excludeSocket ? excludeSocket.to('family') : io.to('family')).emit(event, payload);
      return;
    }
    const parts = getDmParticipants(roomId);
    if (!parts) return;
    (excludeSocket
      ? excludeSocket.to(`user:${parts[0]}`).to(`user:${parts[1]}`)
      : io.to(`user:${parts[0]}`).to(`user:${parts[1]}`)
    ).emit(event, payload);
  };

  const sendPushToUser = async (userNorm: string, payloadObj: { title: string; body: string; roomId: string }) => {
    if (!pushEnabled) return;
    const subs = state.pushSubscriptions[userNorm];
    if (!Array.isArray(subs) || !subs.length) return;
    const payload = JSON.stringify(payloadObj);
    const keep: PushSub[] = [];
    let changed = false;
    await Promise.all(
      subs.map(async (sub) => {
        try {
          await webpush.sendNotification(sub, payload);
          keep.push(sub);
        } catch (err) {
          const status = (err as { statusCode?: number })?.statusCode;
          if (status === 404 || status === 410) changed = true;
          else keep.push(sub);
        }
      })
    );
    if (changed) {
      state.pushSubscriptions[userNorm] = keep;
      saveState();
      syncAdmin();
    }
  };

  io.on('connection', (socket) => {
    socket.on('join', (payload = {}) => {
      const displayName = cleanDisplayName(payload.name);
      const userNorm = normalizeName(displayName);
      if (!displayName || !userNorm) return socket.emit('error:auth', { message: 'Введите имя участника.' });
      if (FAMILY_PIN && !safeEqual(payload.pin, FAMILY_PIN)) {
        return socket.emit('error:auth', { message: 'Неверный семейный код (PIN).' });
      }
      const avatar = cleanAvatar(payload.avatar);
      if (socket.data?.user?.norm) socket.leave(`user:${socket.data.user.norm}`);
      const existing = state.members.find((m) => normalizeName(m.name) === userNorm);
      let finalName = displayName;
      if (existing) {
        finalName = existing.name;
        existing.avatar = avatar;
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
        pushEnabled,
      });
      broadcastPresence();
    });

    socket.on('chat:send', (payload = {}) => {
      const user = socket.data?.user;
      if (!user) return socket.emit('error:auth', { message: 'Сначала войдите в чат.' });
      const roomId = typeof payload.roomId === 'string' ? payload.roomId : 'family';
      if (!hasRoomAccess(user.norm, roomId)) return;
      const type = ['text', 'image', 'voice'].includes(payload.type) ? payload.type : 'text';
      const text = typeof payload.text === 'string' ? payload.text.trim().slice(0, 4000) : '';
      let mediaData: string | null = null;
      if (type === 'image') {
        if (!isSafeImageDataUrl(payload.mediaData)) return;
        mediaData = payload.mediaData;
      } else if (type === 'voice') {
        if (!isSafeAudioDataUrl(payload.mediaData)) return;
        mediaData = payload.mediaData;
      } else if (!text) return;

      const room = ensureRoom(roomId);
      if (!room) return;
      const message: ChatMessage = {
        id: createId('msg'),
        roomId,
        type,
        author: user.name,
        avatar: user.avatar,
        text,
        mediaData,
        replyTo: payload.replyTo?.id
          ? {
              id: String(payload.replyTo.id),
              author: cleanDisplayName(payload.replyTo.author),
              text: String(payload.replyTo.text || '').slice(0, 180),
              type: ['text', 'image', 'voice'].includes(payload.replyTo.type) ? payload.replyTo.type : 'text',
            }
          : null,
        createdAt: Date.now(),
        edited: false,
        reactions: {},
      };
      room.messages.push(message);
      if (room.messages.length > MAX_MESSAGES_PER_ROOM) room.messages = room.messages.slice(-MAX_MESSAGES_PER_ROOM);
      saveState();
      emitToRoom(roomId, 'chat:message', { roomId, message });
      if (roomId === 'family') syncAdmin();

      const body = type === 'image' ? 'Фото' : type === 'voice' ? 'Голосовое сообщение' : text.slice(0, 120);
      if (roomId === 'family') {
        for (const m of state.members) {
          const n = normalizeName(m.name);
          if (n && n !== user.norm) sendPushToUser(n, { title: `${user.name} · Общий чат`, body, roomId }).catch(() => {});
        }
      } else {
        const partner = getDmPartner(user.norm, roomId);
        if (partner) sendPushToUser(partner, { title: user.name, body, roomId }).catch(() => {});
      }
    });

    socket.on('chat:edit', (payload = {}) => {
      const user = socket.data?.user;
      if (!user || !hasRoomAccess(user.norm, payload.roomId)) return;
      const text = typeof payload.text === 'string' ? payload.text.trim().slice(0, 4000) : '';
      if (!text) return;
      const msg = state.rooms[payload.roomId]?.messages.find((m) => m.id === payload.id);
      if (!msg || normalizeName(msg.author) !== user.norm) return;
      msg.text = text;
      msg.edited = true;
      saveState();
      emitToRoom(payload.roomId, 'chat:update', { roomId: payload.roomId, message: msg });
      if (payload.roomId === 'family') syncAdmin();
    });

    socket.on('chat:delete', (payload = {}) => {
      const user = socket.data?.user;
      if (!user || !hasRoomAccess(user.norm, payload.roomId)) return;
      const room = state.rooms[payload.roomId];
      if (!room) return;
      const idx = room.messages.findIndex((m) => m.id === payload.id);
      if (idx === -1 || normalizeName(room.messages[idx].author) !== user.norm) return;
      const [removed] = room.messages.splice(idx, 1);
      if (room.pinnedId === removed.id) {
        room.pinnedId = null;
        emitToRoom(payload.roomId, 'chat:pin', { roomId: payload.roomId, pinnedId: null });
      }
      saveState();
      emitToRoom(payload.roomId, 'chat:delete', { roomId: payload.roomId, id: removed.id });
      if (payload.roomId === 'family') syncAdmin();
    });

    socket.on('chat:react', (payload = {}) => {
      const user = socket.data?.user;
      if (!user || !hasRoomAccess(user.norm, payload.roomId)) return;
      if (!ALLOWED_REACTIONS.includes(payload.emoji)) return;
      const msg = state.rooms[payload.roomId]?.messages.find((m) => m.id === payload.id);
      if (!msg) return;
      const list = Array.isArray(msg.reactions[payload.emoji]) ? [...msg.reactions[payload.emoji]] : [];
      const i = list.findIndex((n) => normalizeName(n) === user.norm);
      if (i !== -1) list.splice(i, 1);
      else list.push(user.name);
      if (list.length) msg.reactions[payload.emoji] = list;
      else delete msg.reactions[payload.emoji];
      saveState();
      emitToRoom(payload.roomId, 'chat:update', { roomId: payload.roomId, message: msg });
      if (payload.roomId === 'family') syncAdmin();
    });

    socket.on('chat:pin', (payload = {}) => {
      const user = socket.data?.user;
      if (!user || !hasRoomAccess(user.norm, payload.roomId)) return;
      const room = ensureRoom(payload.roomId);
      if (!room) return;
      if (payload.id && !room.messages.some((m) => m.id === payload.id)) return;
      room.pinnedId = room.pinnedId === payload.id ? null : (payload.id || null);
      saveState();
      emitToRoom(payload.roomId, 'chat:pin', { roomId: payload.roomId, pinnedId: room.pinnedId });
      if (payload.roomId === 'family') syncAdmin();
    });

    socket.on('chat:typing', (payload = {}) => {
      const user = socket.data?.user;
      if (!user || !hasRoomAccess(user.norm, payload.roomId)) return;
      emitToRoom(payload.roomId, 'chat:typing', { roomId: payload.roomId, name: user.name, isTyping: Boolean(payload.isTyping) }, socket);
    });

    socket.on('call:invite', (payload = {}) => {
      const user = socket.data?.user;
      if (!user) return;
      const target = getDmPartner(user.norm, payload.roomId);
      if (!target || target === user.norm) return;
      const mode = payload.mode === 'video' ? 'video' : 'audio';
      const callId = payload.callId || createId('call');
      io.to(`user:${target}`).emit('call:incoming', { roomId: payload.roomId, callId, from: user.name, avatar: user.avatar, mode });
      sendPushToUser(target, { title: `Звонок от ${user.name}`, body: mode === 'video' ? 'Входящий видеозвонок' : 'Входящий аудиозвонок', roomId: payload.roomId }).catch(() => {});
    });

    socket.on('call:accept', (payload = {}) => {
      const user = socket.data?.user;
      const target = user ? getDmPartner(user.norm, payload.roomId) : null;
      if (!target || !payload.callId) return;
      io.to(`user:${target}`).emit('call:accepted', { roomId: payload.roomId, callId: payload.callId, from: user.name });
    });

    socket.on('call:reject', (payload = {}) => {
      const user = socket.data?.user;
      const target = user ? getDmPartner(user.norm, payload.roomId) : null;
      if (!target || !payload.callId) return;
      io.to(`user:${target}`).emit('call:rejected', { roomId: payload.roomId, callId: payload.callId, from: user.name, reason: payload.reason || 'declined' });
    });

    socket.on('call:signal', (payload = {}) => {
      const user = socket.data?.user;
      const target = user ? getDmPartner(user.norm, payload.roomId) : null;
      if (!target || !payload.callId || !payload.data) return;
      io.to(`user:${target}`).emit('call:signal', { roomId: payload.roomId, callId: payload.callId, from: user.name, data: payload.data });
    });

    socket.on('call:end', (payload = {}) => {
      const user = socket.data?.user;
      const target = user ? getDmPartner(user.norm, payload.roomId) : null;
      if (!target || !payload.callId) return;
      io.to(`user:${target}`).emit('call:ended', { roomId: payload.roomId, callId: payload.callId, from: user.name });
    });

    socket.on('push:subscribe', (payload = {}) => {
      const user = socket.data?.user;
      const sub = payload.subscription as PushSub | undefined;
      if (!user || !sub?.endpoint || !sub.keys?.p256dh || !sub.keys?.auth) return;
      if (!state.pushSubscriptions[user.norm]) state.pushSubscriptions[user.norm] = [];
      if (!state.pushSubscriptions[user.norm].some((s) => s.endpoint === sub.endpoint)) {
        state.pushSubscriptions[user.norm].push(sub);
        saveState();
        syncAdmin();
      }
      socket.emit('push:subscribed', { ok: true, count: state.pushSubscriptions[user.norm].length });
    });

    socket.on('ai:send', async (payload = {}) => {
      const user = socket.data?.user;
      if (!user) return;
      const text = typeof payload.text === 'string' ? payload.text.trim().slice(0, 2000) : '';
      if (!text) return;

      const userMsg: AiMessage = { id: createId('aiu'), role: 'user', author: user.name, avatar: user.avatar, text, createdAt: Date.now() };
      state.aiMessages.push(userMsg);
      saveState();
      io.to('family').emit('ai:message', { message: userMsg });
      syncAdmin();

      if (Date.now() - lastAiRequestAt < AI_COOLDOWN_MS) {
        return socket.emit('error:ai', { message: 'Слишком частые запросы. Подождите 3 секунды.' });
      }
      lastAiRequestAt = Date.now();
      if (!ai) {
        return socket.emit('error:ai', { message: 'ИИ-ассистент не настроен: отсутствует GEMINI_API_KEY.' });
      }
      try {
        const openShopping = state.shopping.filter((s) => !s.done).map((s) => `- ${s.title} (${s.category})`).join('\n') || 'пусто';
        const openTasks = state.tasks.filter((t) => !t.done).map((t) => `- ${t.title}${t.assignee ? ` [кто: ${t.assignee}]` : ''}${t.due ? ` [срок: ${t.due}]` : ''}`).join('\n') || 'пусто';
        const systemInstruction = `Ты семейный ИИ-помощник. Отвечай по-русски коротко и по делу.\nПокупки:\n${openShopping}\nДела:\n${openTasks}\nВозвращай строго JSON:\n{"reply":"текст","addShopping":[{"title":"","category":"Овощи|Молочное|Продукты|Бытовое|Питомец|Другое"}],"doneShopping":[""],"addTasks":[{"title":"","assignee":"","due":""}],"doneTasks":[""]}`;
        const response = await ai.models.generateContent({
          model: GEMINI_MODEL,
          contents: text,
          config: { systemInstruction, responseMimeType: 'application/json' },
        });
        const parsed = parseAiJson(response.text || '');
        const { shoppingChanged, tasksChanged, actions } = applyAiChanges(parsed, user.name);
        const aiMsg: AiMessage = { id: createId('aim'), role: 'model', author: 'ИИ-ассистент', avatar: { emoji: '🤖', color: '#2481cc' }, text: parsed.reply, actions, createdAt: Date.now() };
        state.aiMessages.push(aiMsg);
        saveState();
        io.to('family').emit('ai:message', { message: aiMsg });
        if (shoppingChanged) io.to('family').emit('shopping:update', { shopping: state.shopping });
        if (tasksChanged) io.to('family').emit('tasks:update', { tasks: state.tasks });
        syncAdmin();
      } catch (err) {
        console.error('[AI]', err);
        socket.emit('error:ai', { message: 'Не удалось получить ответ от ИИ.' });
      }
    });

    socket.on('shopping:add', (payload = {}) => {
      const user = socket.data?.user;
      if (!user) return;
      const title = String(payload.title || '').trim().slice(0, 120);
      if (!title) return;
      state.shopping.unshift({ id: createId('shop'), title, category: normalizeCategory(payload.category), done: false, createdBy: user.name, createdAt: Date.now() });
      saveState();
      io.to('family').emit('shopping:update', { shopping: state.shopping });
      syncAdmin();
    });
    socket.on('shopping:toggle', (payload = {}) => {
      if (!socket.data?.user) return;
      const item = state.shopping.find((s) => s.id === payload.id);
      if (!item) return;
      item.done = !item.done;
      saveState();
      io.to('family').emit('shopping:update', { shopping: state.shopping });
      syncAdmin();
    });
    socket.on('shopping:delete', (payload = {}) => {
      if (!socket.data?.user) return;
      state.shopping = state.shopping.filter((s) => s.id !== payload.id);
      saveState();
      io.to('family').emit('shopping:update', { shopping: state.shopping });
      syncAdmin();
    });

    socket.on('tasks:add', (payload = {}) => {
      const user = socket.data?.user;
      if (!user) return;
      const title = String(payload.title || '').trim().slice(0, 160);
      if (!title) return;
      state.tasks.unshift({ id: createId('task'), title, assignee: String(payload.assignee || '').trim().slice(0, 40), due: String(payload.due || '').trim().slice(0, 60), done: false, createdBy: user.name, createdAt: Date.now() });
      saveState();
      io.to('family').emit('tasks:update', { tasks: state.tasks });
      syncAdmin();
    });
    socket.on('tasks:toggle', (payload = {}) => {
      if (!socket.data?.user) return;
      const item = state.tasks.find((t) => t.id === payload.id);
      if (!item) return;
      item.done = !item.done;
      saveState();
      io.to('family').emit('tasks:update', { tasks: state.tasks });
      syncAdmin();
    });
    socket.on('tasks:delete', (payload = {}) => {
      if (!socket.data?.user) return;
      state.tasks = state.tasks.filter((t) => t.id !== payload.id);
      saveState();
      io.to('family').emit('tasks:update', { tasks: state.tasks });
      syncAdmin();
    });

    socket.on('admin:join', (payload = {}) => {
      if (!ADMIN_PIN) return socket.emit('error:auth', { message: 'ADMIN_PIN не задан на сервере.' });
      if (!safeEqual(payload.adminPin, ADMIN_PIN)) return socket.emit('error:auth', { message: 'Неверный пароль администратора.' });
      socket.data.isAdmin = true;
      socket.join('admins');
      socket.emit('admin:state', getAdminStatePayload());
    });
    socket.on('admin:member:delete', (payload = {}) => {
      if (!socket.data?.isAdmin) return socket.emit('error:auth', { message: 'Нет доступа.' });
      const norm = normalizeName(payload.name);
      state.members = state.members.filter((m) => normalizeName(m.name) !== norm);
      delete state.pushSubscriptions[norm];
      saveState();
      broadcastPresence();
      socket.emit('admin:toast', { ok: true, message: 'Участник удалён.' });
    });
    socket.on('admin:push:clear', (payload = {}) => {
      if (!socket.data?.isAdmin) return socket.emit('error:auth', { message: 'Нет доступа.' });
      state.pushSubscriptions[normalizeName(payload.name)] = [];
      saveState();
      syncAdmin();
      socket.emit('admin:toast', { ok: true, message: 'Подписки сброшены.' });
    });
    socket.on('admin:message:delete', (payload = {}) => {
      if (!socket.data?.isAdmin || payload.roomId !== 'family') return;
      const room = ensureRoom('family');
      if (!room) return;
      room.messages = room.messages.filter((m) => m.id !== payload.id);
      if (room.pinnedId === payload.id) {
        room.pinnedId = null;
        emitToRoom('family', 'chat:pin', { roomId: 'family', pinnedId: null });
      }
      saveState();
      emitToRoom('family', 'chat:delete', { roomId: 'family', id: payload.id });
      syncAdmin();
    });
    socket.on('admin:room:clear', (payload = {}) => {
      if (!socket.data?.isAdmin || payload.roomId !== 'family') return;
      state.rooms.family = { messages: [], pinnedId: null };
      saveState();
      for (const s of io.sockets.sockets.values()) {
        if (s.data?.user?.norm) {
          s.emit('state', { me: { name: s.data.user.name, avatar: s.data.user.avatar }, members: state.members, onlineUsers: getOnlineUsers(), rooms: getRoomsForUser(s.data.user.norm), aiMessages: state.aiMessages, shopping: state.shopping, tasks: state.tasks, pushEnabled });
        }
      }
      syncAdmin();
    });
    socket.on('admin:data:clear', (payload = {}) => {
      if (!socket.data?.isAdmin) return;
      if (payload.target === 'ai') state.aiMessages = [];
      if (payload.target === 'shoppingDone') state.shopping = state.shopping.filter((s) => !s.done);
      if (payload.target === 'tasksDone') state.tasks = state.tasks.filter((t) => !t.done);
      saveState();
      io.to('family').emit('shopping:update', { shopping: state.shopping });
      io.to('family').emit('tasks:update', { tasks: state.tasks });
      syncAdmin();
    });
    socket.on('admin:backup:export', () => {
      if (!socket.data?.isAdmin) return;
      const exportedAt = new Date().toISOString();
      socket.emit('admin:backup:data', {
        data: { version: 1, exportedAt, members: state.members, rooms: { family: ensureRoomShape(state.rooms.family) }, aiMessages: state.aiMessages, shopping: state.shopping, tasks: state.tasks },
        exportedAt,
      });
    });
    socket.on('admin:backup:import', (payload = {}) => {
      if (!socket.data?.isAdmin) return;
      const clean = sanitizeBackupData(payload.data);
      if (!clean) return socket.emit('admin:toast', { ok: false, message: 'Некорректный JSON.' });
      state.members = clean.members;
      state.rooms.family = clean.familyRoom;
      state.aiMessages = clean.aiMessages;
      state.shopping = clean.shopping;
      state.tasks = clean.tasks;
      saveState();
      broadcastPresence();
      socket.emit('admin:toast', { ok: true, message: 'Резервная копия восстановлена.' });
    });

    socket.on('disconnect', () => {
      if (socket.data?.user) broadcastPresence();
    });
  });

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({ server: { middlewareMode: true }, appType: 'spa' });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Server listening on http://localhost:${PORT}`);
  });
}

start();
