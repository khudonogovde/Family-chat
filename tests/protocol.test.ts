import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cleanAvatar,
  getDmPartner,
  getDmRoomId,
  hasRoomAccess,
  isSafeAudioDataUrl,
  isSafeImageDataUrl,
  isValidDmRoomId,
  normalizeCategory,
  normalizeName,
  parseAiJson
} from '../server/protocol';

test('DM room IDs are deterministic, lowercase, sorted, and reject self-DMs', () => {
  assert.equal(getDmRoomId('Папа', 'Мама'), 'dm:мама|папа');
  assert.equal(getDmRoomId('  мама ', 'ПАПА'), 'dm:мама|папа');
  assert.equal(getDmRoomId('Мама', 'мама'), null);
  assert.equal(isValidDmRoomId('dm:мама|папа'), true);
  assert.equal(isValidDmRoomId('dm:папа|мама'), false);
  assert.equal(isValidDmRoomId('dm:a|a'), false);
  assert.equal(isValidDmRoomId('family'), false);
});

test('room access enforces DM privacy and partner isolation', () => {
  const room = 'dm:мама|папа';
  assert.equal(hasRoomAccess('мама', 'family'), true);
  assert.equal(hasRoomAccess('мама', room), true);
  assert.equal(hasRoomAccess('папа', room), true);
  assert.equal(hasRoomAccess('лиза', room), false);
  assert.equal(getDmPartner('мама', room), 'папа');
  assert.equal(getDmPartner('папа', room), 'мама');
  assert.equal(getDmPartner('лиза', room), null);
});

test('sanitizers validate avatars, categories, and media data URLs', () => {
  assert.equal(normalizeName('Мама|Папа'), 'мама папа');
  assert.deepEqual(cleanAvatar({ emoji: '👩', color: 'not-a-color' }), { emoji: '👩', color: '#2481cc' });
  assert.equal(normalizeCategory('овощи'), 'Овощи');
  assert.equal(normalizeCategory('неизвестно'), 'Другое');
  assert.equal(isSafeImageDataUrl('data:image/jpeg;base64,AAAA'), true);
  assert.equal(isSafeImageDataUrl('data:image/svg+xml;base64,AAAA'), false);
  assert.equal(isSafeImageDataUrl('javascript:alert(1)'), false);
  assert.equal(isSafeAudioDataUrl('data:audio/webm;codecs=opus;base64,AAAA'), true);
  assert.equal(isSafeAudioDataUrl('data:text/html;base64,AAAA'), false);
});

test('parseAiJson parses structured response with or without markdown fences', () => {
  const raw = '```json\n{"reply":"Добавил молоко","addShopping":[{"title":"Молоко","category":"Молочное"}],"doneShopping":[],"addTasks":[],"doneTasks":[]}\n```';
  const parsed = parseAiJson(raw);
  assert.equal(parsed.reply, 'Добавил молоко');
  assert.equal(parsed.addShopping.length, 1);
  assert.equal(parsed.addShopping[0].title, 'Молоко');
});
