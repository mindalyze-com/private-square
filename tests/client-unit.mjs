import assert from 'node:assert/strict'
import test from 'node:test'
import { readdir, readFile } from 'node:fs/promises'
import { checkEncryption, open, openInner, pack, seal } from '../client/src/encryption.ts'
import { binary } from '../client/generated/room-crypto.ts'
import { roomWasm } from '../client/src/room-wasm.ts'
import { CHUNK, CHUNK_OVERHEAD, chunkPosition, partCount, partLength } from '../client/src/chunk.ts'
import { fileKey, openSealed, randomId, relayRoomId, roomKeys, roomName, sealEvent, validRoomId } from '../client/src/crypto.ts'
import { cleanDisplayName } from '../client/src/display-name.ts'
import { inviteFragment, inviteLink, readInviteLink } from '../client/src/invite.ts'
import { commandHint, parseRemoteFetch } from '../client/src/remote-fetch.ts'
import { relayFailure, retry, retryAfterOf } from '../client/src/retry.ts'
import { TEXT_LIMIT, textProblem } from '../client/src/room.ts'
import { wordSecret } from '../client/src/secret-words.ts'
import { themes } from '../client/src/themes/registry.ts'
import { downloadState, offerState } from '../client/src/transfer-state.ts'

test('room IDs and names normalize consistently', async () => {
  const id = randomId()
  assert.ok(validRoomId(id))
  assert.equal(roomName(id), null)
  assert.equal(await relayRoomId(id), id)
  assert.equal(roomName('  ÉCOLE_2 '), 'école_2')
  assert.equal(await relayRoomId('ÉCOLE_2'), await relayRoomId('école_2'))
  assert.equal(validRoomId('too long for a room'), false)
  assert.equal(cleanDisplayName(' Áda\n\u202e '), 'Áda')
  assert.equal(Array.from(cleanDisplayName('😀'.repeat(40))).length, 32)
})

test('room invite fields and command suggestions', () => {
  const local = new URL('https://example.test')
  globalThis.location = local
  const hash = '#room=family&invite=one%20two&secret=three'
  assert.equal(inviteFragment('#site-key=legacy').siteKey, undefined)
  assert.deepEqual(inviteFragment(hash), { room: 'family', pass: 'one two', siteKey: undefined, secret: 'three' })
  assert.deepEqual(readInviteLink(local.origin + '/' + hash),
    { invite: { room: 'family', secret: 'three', siteAccess: true } })
  assert.deepEqual(readInviteLink('https://elsewhere.test/' + hash), { otherSite: 'https://elsewhere.test' })
  assert.equal(commandHint('/rem'), 'suggest')
  assert.equal(commandHint('/REMOTE-FETCH'), 'usage')
  assert.deepEqual(parseRemoteFetch('/remote-fetch https://example.test/file#fragment'),
    { host: 'example.test', url: 'https://example.test/file' })
  assert.ok(parseRemoteFetch('/remote-fetch http://example.test/file').error)
})

test('a reusable room link encodes the key only in the fragment and keeps it out of the room form', () => {
  globalThis.location = new URL('https://example.test/')
  const parts = { room: 'family', siteKey: 'test #+&%=? key', secret: 'one+two&three' }
  const url = new URL(inviteLink(parts))
  assert.equal(url.search, '')
  assert.deepEqual(inviteFragment(url.hash), { ...parts, pass: undefined })
  assert.deepEqual(readInviteLink(url.href), { invite: { room: parts.room, secret: parts.secret, siteAccess: true } })
  assert.equal(inviteFragment(url.hash + '&invite=single').siteKey, undefined)
  assert.equal(inviteLink({ ...parts, pass: 'single' }).includes('site-key'), false)
  assert.equal(inviteLink({ siteKey: parts.siteKey }), location.href)
})

test('generated secrets use seven or twelve words from the word list', async () => {
  const { wordlist } = await import('../client/node_modules/@scure/bip39/wordlists/english.js')
  for (const [secret, count] of [[wordSecret(), 7], [wordSecret(12), 12]]) {
    const words = secret.split('-')
    assert.equal(words.length, count)
    assert.ok(words.every(word => wordlist.includes(word)))
  }
})

test('the compiled room module is self-contained and bounds-checks its buffer', async () => {
  const { module, instance } = await WebAssembly.instantiate(Buffer.from(binary, 'base64'))
  assert.deepEqual(WebAssembly.Module.imports(module), [])
  const wasm = instance.exports
  const address = wasm.workspace()
  assert.ok(address + CHUNK + 76 <= wasm.memory.buffer.byteLength)
  for (const length of [-1, CHUNK + 1]) {
    assert.equal(wasm.derive(length), 0)
    assert.equal(wasm.seal(length, 0), 0)
    assert.equal(wasm.open(length, 4), 0)
  }
  const binding = await roomWasm()
  const key = new Uint8Array(32), nonce = new Uint8Array(24), message = new Uint8Array(8)
  assert.throws(() => binding.derive(key, ''))
  assert.throws(() => binding.derive(key.subarray(1), 'test'))
  assert.throws(() => binding.seal(key, message, nonce.subarray(1)))
  assert.throws(() => binding.seal(key, message, nonce, new Uint8Array(3)))
  assert.throws(() => binding.seal(key, new Uint8Array(CHUNK + 1), nonce))
  assert.throws(() => binding.open(key, new Uint8Array(39)))
})

test('compiled Wasm matches native libsodium and rejects changes to every envelope field', async () => {
  const wasm = await roomWasm()
  const key = Uint8Array.from({ length: 32 }, (_, i) => i)
  const nonce = new Uint8Array(24).fill(7)
  const aad = chunkPosition(3)
  const plain = new TextEncoder().encode('room chunk')
  const sealed = wasm.seal(key, plain, nonce, aad)
  assert.equal(Buffer.from(sealed.subarray(24)).toString('hex'), '94d034b57e0aace112f14b8ce2a22de254530ecd97ba6bc33d67')
  for (const offset of [0, 23, 24, sealed.length - 1]) {
    const damaged = sealed.slice()
    damaged[offset] ^= 1
    assert.throws(() => wasm.open(key, damaged, aad))
  }
  assert.throws(() => wasm.open(key, sealed.subarray(1), aad))
  assert.throws(() => wasm.open(new Uint8Array(32), sealed, aad))
  assert.throws(() => wasm.open(key, sealed, chunkPosition(4)))
  assert.throws(() => wasm.open(key, sealed))
  assert.deepEqual(wasm.open(key, sealed, aad), plain)
})

test('fixed keyed BLAKE2b proof and XChaCha20-Poly1305 / AES-GCM vector', async (t) => {
  const root = Uint8Array.from({ length: 32 }, (_, i) => i)
  const keys = await roomKeys('1111111111111111', '', root)
  assert.equal(keys.proof, '8jeig3yB12nxp5r4d8g5diyvybhpfno4vkmAMkhgF1Lc')
  assert.notEqual(keys.transferScope, keys.proof)
  t.mock.method(crypto, 'getRandomValues', bytes => bytes.fill(7))
  const body = await sealEvent(keys, 'member', 'message', 'text', { text: 'test' })
  assert.equal(Buffer.from(body).toString('hex'),
    '0707070707070707070707079f1dff06d626f1b6e2a04cfc68c673ac32cbb098d1fe7c15fd2e39cb853be3087a1b05b588a304e7300af89009de9c10b66b7711f85cb4c2a100f5aafe54459a796bed5f7a9d95')
  assert.deepEqual(await openSealed(keys, 'member', 'message', 'text', body), { text: 'test' })
  await assert.rejects(openSealed(keys, 'other-member', 'message', 'text', body))
  await assert.rejects(openSealed(keys, 'member', 'message', 'receipt', body))
})

test('only outer keys and inner ciphertext reach Web Crypto for room events', async (t) => {
  const imported = []
  const importKey = crypto.subtle.importKey.bind(crypto.subtle)
  t.mock.method(crypto.subtle, 'importKey', (...args) => {
    imported.push(Buffer.from(args[1]).toString('hex'))
    return importKey(...args)
  })
  const encrypt = t.mock.method(crypto.subtle, 'encrypt')
  const root = Uint8Array.from({ length: 32 }, (_, i) => i)
  const sender = await roomKeys('1111111111111111', '', root)
  const receiver = await roomKeys('1111111111111111', '', root.slice())
  assert.equal(sender.proof, receiver.proof)
  const text = 'Private message marker'
  const send = () => sealEvent(sender, 'member', 'message', 'text', { text })
  const a = await send(), b = await send()
  assert.notDeepEqual(a.subarray(0, 12), b.subarray(0, 12))
  const [first, second] = encrypt.mock.calls.map(call => Buffer.from(call.arguments[2]))
  assert.equal(first.includes(text), false)
  assert.equal(first.length, Buffer.byteLength(JSON.stringify({ text })) + 40)
  assert.notDeepEqual(first.subarray(0, 24), second.subarray(0, 24))
  assert.deepEqual(await openSealed(receiver, 'member', 'message', 'text', a), { text })
  assert.deepEqual(imported, Array(3).fill('484f9a528a06010ce74e16fa1c9a4223dc3c8a58f1bc64f8ffccebade2d66d6e'))
  await assert.rejects(openSealed(receiver, 'member', 'other', 'text', a))
})

test('saved room access needs the device wrapping key and cannot be created after leaving', async () => {
  const root = crypto.getRandomValues(new Uint8Array(32))
  const room = await roomKeys('1111111111111111', '', root)
  const device = crypto.getRandomValues(new Uint8Array(32))
  const wrapped = room.wrap(device)
  assert.notDeepEqual(wrapped, room.wrap(device))
  assert.deepEqual(await openInner(device, wrapped), root)
  await assert.rejects(openInner(new Uint8Array(32), wrapped))
  room.destroy()
  assert.deepEqual(root, new Uint8Array(32))
  assert.throws(() => room.wrap(device))
  await assert.rejects(fileKey(room, 'me', 'file'))
})

test('file chunks require both tags and the correct position, including empty chunks', async () => {
  const room = await roomKeys('1111111111111111', '', new Uint8Array(32))
  const keys = await fileKey(room, 'member', 'file')
  const aad = chunkPosition(3)
  for (const plain of [new Uint8Array(), Uint8Array.of(1, 2, 3), new Uint8Array(CHUNK).fill(43)]) {
    const body = pack(await seal(keys, plain, aad))
    assert.equal(body.length, plain.length + CHUNK_OVERHEAD)
    assert.deepEqual(await open(keys, body, aad), plain)
    await assert.rejects(open(keys, body, chunkPosition(4)))
    const inner = new Uint8Array(await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: body.subarray(0, 12), additionalData: aad }, keys.outer, body.subarray(12)))
    inner[inner.length - 1] ^= 1
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, keys.outer, inner)
    await assert.rejects(open(keys, pack({ iv, cipher }), aad))
    body[body.length - 1] ^= 1
    await assert.rejects(open(keys, body, aad))
  }
})

test('concurrent seals never share plaintext or keys across rooms', async () => {
  const root = new Uint8Array(32).fill(19)
  const a = await roomKeys('1111111111111111', '', root.slice())
  const b = await roomKeys('1111111111111112', '', root.slice())
  assert.notEqual(a.proof, b.proof)
  const messages = Array.from({ length: 32 }, (_, i) => ({ text: 'Message ' + i + ' 🔐' }))
  const bodies = await Promise.all(messages.map((value, i) =>
    sealEvent(i % 2 ? a : b, 'sender', String(i), 'text', value)))
  await Promise.all(bodies.map(async (body, i) => {
    const read = room => openSealed(room, 'sender', String(i), 'text', body)
    assert.deepEqual(await read(i % 2 ? a : b), messages[i])
    await assert.rejects(read(i % 2 ? b : a))
  }))
})

test('the encryption self-test uses no live randomness and detects a wrong ciphertext', async (t) => {
  const random = t.mock.method(crypto, 'getRandomValues')
  assert.equal(await checkEncryption(), true)
  assert.equal(random.mock.callCount(), 0)
  const encrypt = crypto.subtle.encrypt.bind(crypto.subtle)
  t.mock.method(crypto.subtle, 'encrypt', async (...args) => {
    const body = await encrypt(...args)
    new Uint8Array(body)[0] ^= 1
    return body
  })
  assert.equal(await checkEncryption(), false)
})

test('the encryption self-test detects a decryptor that accepts a damaged tag', async (t) => {
  const decrypt = crypto.subtle.decrypt.bind(crypto.subtle)
  let first
  t.mock.method(crypto.subtle, 'decrypt', async (...args) => first ??= await decrypt(...args))
  assert.equal(await checkEncryption(), false)
})

test('retry deadline and protocol failure details', async () => {
  const busy = relayFailure(429, JSON.stringify({ code: 'transfer_busy', message: 'Later' }), 10)
  assert.equal(busy.code, 'transfer_busy')
  assert.equal(busy.status, 429)
  assert.equal(retryAfterOf(busy), 10)
  let attempts = 0
  await assert.rejects(retry(async () => { attempts++; throw busy }, new AbortController().signal, { budget: 20 }), busy)
  assert.equal(attempts, 1)
})

test('message, chunk and transfer boundaries', () => {
  assert.equal(textProblem('x'.repeat(TEXT_LIMIT)), '')
  assert.ok(textProblem('x'.repeat(TEXT_LIMIT + 1)))
  assert.ok(textProblem('\u0000'.repeat(TEXT_LIMIT)))
  assert.equal(partCount(0), 1)
  assert.equal(partCount(CHUNK), 1)
  assert.equal(partCount(CHUNK + 1), 2)
  assert.equal(partLength(CHUNK + 1, 1), 1)
  const card = { id: 'file', from: 'sender', available: true }
  const room = { members: ['sender'], downloadPicking: '', download: null }
  assert.equal(offerState(card, room), 'offered')
  assert.equal(downloadState(card, { ...room, downloadPicking: card.id }), 'choosing')
  assert.equal(downloadState(card, { ...room, download: { id: card.id, stalled: 'sender' } }), 'waiting-sender')
  assert.equal(downloadState({ ...card, kept: true, available: false }, room), 'complete')
})

// Each theme sits in `@layer theme { :root[data-theme='<id>'] { ... } }`, so its rules cannot
// reach the base styles or another theme. Every theme folder is listed in the registry.
test('themes stay inside their own scope', async () => {
  const dir = new URL('../client/src/themes/', import.meta.url)
  const folders = (await readdir(dir, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name)
  assert.deepEqual(folders.sort(), themes.map((t) => t.id).filter((id) => id !== 'evergreen').sort())
  for (const id of folders) {
    const css = (await readFile(new URL(id + '/theme.css', dir), 'utf8')).replace(/\/\*[\s\S]*?\*\//g, '')
    const start = new RegExp(String.raw`^\s*@layer\s+theme\s*\{\s*:root\[data-theme='${id}'\]\s*\{`).exec(css)
    assert.ok(start, id + ': theme.css must start with its scope')
    let depth = 2, end = -1
    for (let i = start[0].length; i < css.length && end < 0; i++) {
      if (css[i] === '{') depth++
      else if (css[i] === '}' && --depth === 1) end = i
    }
    assert.ok(end > 0 && /^\s*\}\s*$/.test(css.slice(end + 1)), id + ': rules must stay inside the scope')
  }
})
