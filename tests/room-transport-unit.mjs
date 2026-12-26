import assert from 'node:assert/strict'
import test from 'node:test'
import { randomBytes } from 'node:crypto'
import { crc32 } from 'node:zlib'
import { channelKey, open, pngImage, pngRecord, seal, sealChunkImage, toBase64 } from '../client/src/png.ts'
import { joinTransport } from '../client/src/transport.ts'

test('PNG framing preserves small and full-sized encrypted records', () => {
  for (const size of [28, 1024, 1024 * 1024 + 68 + 28]) {
    const record = new Uint8Array(randomBytes(size))
    assert.deepEqual(pngRecord(pngImage(record)), record)
  }
})

test('PNG private chunks match the standard CRC at all eight tail lengths and unaligned offsets', () => {
  for (const size of [...Array.from({ length: 8 }, (_, i) => 28 + i), 1024 * 1024 + 68 + 28]) {
    const record = randomBytes(size + 3).subarray(3)
    const image = Buffer.from(pngImage(record))
    const typeAt = image.indexOf('psQX')
    assert.equal(image.readUInt32BE(typeAt - 4), size)
    const crcAt = typeAt + 4 + size
    assert.equal(image.readUInt32BE(crcAt), crc32(image.subarray(typeAt, crcAt)))
    const unaligned = Buffer.concat([Buffer.from([0]), image]).subarray(1)
    assert.deepEqual(Buffer.from(pngRecord(unaligned)), record)
  }
})

test('malformed signatures, lengths, types, checksums and truncated PNGs fail closed', () => {
  const image = pngImage(randomBytes(84))
  for (const position of [0, 20, 55, 59, 65, image.length - 13, image.length - 1]) {
    const corrupt = image.slice()
    corrupt[position] ^= 1
    assert.throws(() => pngRecord(corrupt), /Invalid room PNG/)
  }
  for (const cut of [0, 12, 60, image.length - 1])
    assert.throws(() => pngRecord(image.subarray(0, cut)), /Invalid room PNG/)
  assert.throws(() => pngRecord(pngImage(randomBytes(27))), /Invalid room PNG/)
})

test('ECDH peers derive matching keys, while bodies and replies are bound to their own request', async () => {
  const pair = () => crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits'])
  const publicKey = async (p) => toBase64(new Uint8Array(await crypto.subtle.exportKey('spki', p.publicKey)))
  const [client, server, other] = await Promise.all([pair(), pair(), pair()])
  const sender = await channelKey(client.privateKey, await publicKey(server))
  const receiver = await channelKey(server.privateKey, await publicKey(client))
  const unrelated = await channelKey(other.privateKey, await publicKey(client))
  const data = randomBytes(600), nonce = randomBytes(12)
  const record = await seal(sender, data, 1, nonce)
  assert.deepEqual(Buffer.from(await open(receiver, record, 1, nonce)), data)
  assert.notDeepEqual(await seal(sender, data, 1, nonce), record)
  await assert.rejects(open(receiver, record, 2, nonce))
  await assert.rejects(open(receiver, record, 1, randomBytes(12)))
  await assert.rejects(open(unrelated, record, 1, nonce))
  record[record.length - 1] ^= 1
  await assert.rejects(open(receiver, record, 1, nonce))
})

test('the multipart upload is a valid PNG with a request-bound encrypted file chunk', async () => {
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
  const data = randomBytes(1024 * 1024 + 68), nonce = randomBytes(12)
  const blob = await sealChunkImage(key, data, nonce)
  assert.equal(blob.type, 'image/png')
  const image = Buffer.from(await blob.arrayBuffer())
  const typeAt = image.indexOf('psQX'), crcAt = typeAt + 4 + image.readUInt32BE(typeAt - 4)
  assert.equal(image.readUInt32BE(crcAt), crc32(image.subarray(typeAt, crcAt)))
  const record = pngRecord(image)
  assert.deepEqual(Buffer.from(await open(key, record, 1, nonce)), data)
  await assert.rejects(open(key, record, 1, randomBytes(12)))
})

test('clients refuse a relay without double encryption support', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch')
  for (const protocol of [undefined, 1, 3]) {
    fetch.mock.mockImplementation(async () => Response.json({ protocol }))
    await assert.rejects(joinTransport({ id: 'room', proof: 'proof', selected: 'raw' }), { status: 426 })
  }
})

test('raw rooms use direct HTTP and PNG creation requires explicit relay support', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ protocol: 2, token: 'session', member: 'member', cursor: 0 }))
  const args = { id: 'room', proof: 'proof', create: true, selected: 'raw' }
  const { name, transport } = await joinTransport(args)
  assert.equal(name, 'raw')
  assert.equal(fetch.mock.calls[0].arguments[1].headers['X-Room-Protocol'], '2')
  assert.equal(fetch.mock.calls[0].arguments[1].headers['X-Room-Transport'], 'raw')
  await transport.request('messages/id', 'PUT', { body: Uint8Array.of(1) })
  const [url, options] = fetch.mock.calls[1].arguments
  assert.equal(url, '/api/rooms/room/messages/id')
  assert.equal(options.method, 'PUT')
  assert.equal(options.headers.Authorization, 'Bearer session')
  assert.equal(options.headers['Content-Type'], 'application/octet-stream')
  await assert.rejects(joinTransport({ ...args, selected: 'png' }), /unexpected room transport/)
  fetch.mock.mockImplementation(async () => Response.json({ protocol: 2, transport: 'unknown' }))
  await assert.rejects(joinTransport({ ...args, create: false, selected: undefined }), /unexpected room transport/)
})

test('a PNG failure keeps the status, the message and the wait the relay asked for', async (t) => {
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits'])
  const publicKey = toBase64(new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey)))
  let key
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (String(url).endsWith('/open')) {
      key = await channelKey(pair.privateKey, options.headers['X-Room-Public-Key'])
      return Response.json({ protocol: 2, token: 'session', member: 'member', cursor: 0, transport: 'png', publicKey })
    }
    const nonce = Buffer.from(options.headers['X-Room-Request'], 'base64').subarray(0, 12)
    const record = await seal(key, new TextEncoder().encode('The relay is busy.'), 2, nonce)
    return new Response(pngImage(record), { status: 429, headers: { 'Content-Type': 'image/png', 'Retry-After': '7' } })
  })
  const { name, transport } = await joinTransport({ id: 'room', proof: 'proof', selected: 'png' })
  assert.equal(name, 'png')
  await assert.rejects(transport.request('messages/id', 'PUT', { body: Uint8Array.of(1) }), (e) => {
    assert.equal(e.status, 429)
    assert.equal(e.retryAfter, 7)
    assert.equal(e.message, 'The relay is busy.')
    return true
  })
})
