export const SHOPPING_CATEGORIES = ['Овощи', 'Молочное', 'Продукты', 'Бытовое', 'Питомец', 'Другое'] as const;
export const ALLOWED_REACTIONS = ['👍', '❤️', '😂', '😮', '🔥', '✅'] as const;
export const MAX_MESSAGES_PER_ROOM = 300;
export const MAX_AI_MESSAGES = 200;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface Avatar {
  emoji: string;
  color: string;
}

export interface Member {
  name: string;
  avatar: Avatar;
}

export interface ChatMessage {
  id: string;
  roomId: string;
  type: 'text' | 'image' | 'voice';
  author: string;
  avatar: Avatar;
  text: string;
  mediaData: string | null;
  replyTo: { id: string; author: string; text: string; type: 'text' | 'image' | 'voice' } | null;
  createdAt: number;
  edited: boolean;
  reactions: Record<string, string[]>;
}

export interface RoomData {
  messages: ChatMessage[];
  pinnedId: string | null;
}

export interface ShoppingItem {
  id: string;
  title: string;
  category: string;
  done: boolean;
  createdBy: string;
  createdAt: number;
}

export interface TaskItem {
  id: string;
  title: string;
  assignee: string;
  due: string;
  done: boolean;
  createdBy: string;
  createdAt: number;
}

export function normalizeName(name: unknown): string {
  return String(name ?? '').trim().toLowerCase().replace(/\|/g, ' ').replace(/\s+/g, ' ').slice(0, 40);
}

export function cleanDisplayName(name: unknown): string {
  return String(name ?? '').trim().replace(/\|/g, ' ').replace(/\s+/g, ' ').slice(0, 40);
}

export function cleanAvatar(avatar: Partial<Avatar> | null | undefined): Avatar {
  const emoji = typeof avatar?.emoji === 'string' ? avatar.emoji.trim().slice(0, 8) : '😊';
  const color = typeof avatar?.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(avatar.color.trim())
    ? avatar.color.trim()
    : '#2481cc';
  return { emoji: emoji || '😊', color };
}

export function isValidDmRoomId(roomId: unknown): roomId is string {
  if (typeof roomId !== 'string' || !roomId.startsWith('dm:')) return false;
  const parts = roomId.slice(3).split('|');
  if (parts.length !== 2) return false;
  const [a, b] = parts;
  if (!a || !b || a === b) return false;
  if (a !== normalizeName(a) || b !== normalizeName(b)) return false;
  return a < b;
}

export function getDmRoomId(nameA: string, nameB: string): string | null {
  const a = normalizeName(nameA);
  const b = normalizeName(nameB);
  if (!a || !b || a === b) return null;
  const pair = [a, b].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
  return `dm:${pair[0]}|${pair[1]}`;
}

export function getDmParticipants(roomId: string): [string, string] | null {
  if (!isValidDmRoomId(roomId)) return null;
  const [a, b] = roomId.slice(3).split('|');
  return [a, b];
}

export function hasRoomAccess(userNorm: string, roomId: string): boolean {
  if (!userNorm || typeof roomId !== 'string' || FORBIDDEN_KEYS.has(roomId)) return false;
  if (roomId === 'family') return true;
  const parts = getDmParticipants(roomId);
  return Boolean(parts && parts.includes(userNorm));
}

export function getDmPartner(userNorm: string, roomId: string): string | null {
  const parts = getDmParticipants(roomId);
  if (!parts || !parts.includes(userNorm)) return null;
  return parts[0] === userNorm ? parts[1] : parts[0];
}

export function normalizeCategory(cat: unknown): string {
  const c = String(cat ?? '').trim();
  const match = SHOPPING_CATEGORIES.find((x) => x.toLowerCase() === c.toLowerCase());
  return match || 'Другое';
}

export function isSafeImageDataUrl(value: unknown): value is string {
  return typeof value === 'string'
    && /^data:image\/(jpeg|jpg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(value)
    && value.length <= 4_500_000;
}

export function isSafeAudioDataUrl(value: unknown): value is string {
  return typeof value === 'string'
    && /^data:audio\/(webm|ogg|mp4|mpeg|wav|aac)(;[a-zA-Z0-9=.,-]+)*;base64,[A-Za-z0-9+/=]+$/.test(value)
    && value.length <= 4_500_000;
}

export function parseAiJson(rawText: string) {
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
