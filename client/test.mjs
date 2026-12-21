import { connect } from '../web/moq.js'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'

const base = process.env.MEET_TEST_URL || 'http://127.0.0.1:3000'
const rooms = await (await fetch(base + '/api/rooms')).json()
const cleanup = []
const timeout = setTimeout(() => { throw Error('MoQ test timed out') }, 15000)

async function join(room) {
  const id = randomBytes(16).toString('hex')
  const key = randomBytes(16).toString('hex')
  async function post(path) {
    const response = await fetch(base + '/api/rooms/' + room + '/' + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Meet-Key': key },
      body: JSON.stringify({ id, name: 'relay test', action: 'media' }),
    })
    assert.ok(response.ok, path + ' ' + response.status)
    return response
  }
  await post('join')
  cleanup.push(() => post('leave'))
  const { ticket } = await (await post('session')).json()
  const url = new URL('/moq/rooms/' + room + '/' + id, base)
  url.searchParams.set('ticket', ticket)
  const session = await connect(url, id)
  cleanup.push(() => session.close())
  return { id, session }
}

try {
  const a = await join(rooms[0].id)
  const b = await join(rooms[0].id)
  const other = await join(rooms[1].id)
  const request = b.session.request(a.id)
  const broadcast = await request.broadcast()
  const outside = other.session.request(a.id)
  try {
    assert.equal(await Promise.race([
      outside.broadcast().then(() => true, () => false),
      delay(800, false),
    ]), false)
  } finally { outside.close() }
  await Promise.all(['screen', 'audio', 'video'].map(async (kind, index) => {
    const reader = broadcast.track(kind).subscribe().ordered()
    const payload = new Uint8Array([180000, 8192, 24000][index]).fill(index + 1)
    const timer = setInterval(() => a.session.publish(kind, payload), 100)
    try { assert.deepEqual((await reader.readFrame()).payload, payload) }
    finally { clearInterval(timer); reader.close() }
  }))
  request.close()
  console.log('All tracks and room isolation passed')
} finally {
  for (const close of cleanup.reverse()) await close()
  clearTimeout(timeout)
}
