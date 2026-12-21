'use strict'
// 案A・B・C が共有する土台。画面を持たず、API・在室更新・状態だけを扱う。
// 見た目と導線は各案の app.js / style.css に閉じているので、案をまたいで部品を移しやすい。
const $ = (selector, root = document) => root.querySelector(selector)
const $$ = (selector, root = document) =>
  Array.from(root.querySelectorAll(selector))
const esc = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        c
      ],
  )

const ICON_PATHS = {
  cameraOff:
    'M2 2l20 20M7 5h7q2 0 2 2v6m0-3 6-4v12l-3-2M3 6q-1 0-1 2v9q0 2 2 2h10q2 0 2-2',
  mute: 'M3 3l18 18M9 5a3 3 0 0 1 6 0v6m-6-2v2a3 3 0 0 0 4 3M5 10v1a7 7 0 0 0 11 6m3-6v-1M12 18v4m-4 0h8',
  chat: 'M5 3h14q3 0 3 3v10q0 3-3 3H9l-6 3V6q0-3 2-3Zm3 7h.1m4 0h.1m4 0h.1',
  hand: 'M7 13V5a1.6 1.6 0 0 1 3.2 0v6-8a1.6 1.6 0 0 1 3.2 0v8-7a1.6 1.6 0 0 1 3.2 0v8-5a1.6 1.6 0 0 1 3.2 0v8a7 7 0 0 1-13 4l-4-6q-1-3 2-2l2.2 2',
  smile: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM8 9v1m8-1v1m-8 4q4 5 8 0',
  pin: 'M8 3h8l-1 8 4 4H5l4-4-1-8Zm4 12v7',
  send: 'M3 3l19 9-19 9 3-9-3-9Zm3 9h15',
  exit: 'M10 3H4v18h6m-1-9h13m-5-5 5 5-5 5',
  wave: 'M3 10v4m4.5-8v12M12 2v20m4.5-15v10M21 10v4',
  plus: 'M5 12h14M12 5v14',
  down: 'M6 9l6 6 6-6',
  x: 'M6 6l12 12M18 6 6 18',
  link: 'M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7L12 5m2 6a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7L12 19',
  search: 'M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 1 1 15 0ZM16 16l5 5',
  users:
    'M15 21v-2q0-5-7-5t-7 5v2M12 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0ZM16 4a4 4 0 0 1 0 7m2 4q5 0 5 6',
  arrow: 'M4 12h16m-6-6 6 6-6 6',
  back: 'M20 12H4m6 6-6-6 6-6',
  trash: 'M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7',
  dots: 'M5 12h.1M12 12h.1M19 12h.1',
  copy: 'M9 9h10q2 0 2 2v8q0 2-2 2H11q-2 0-2-2V9Zm-4 6q-2 0-2-2V5q0-2 2-2h8q2 0 2 2',
  check: 'M4 12.5l5 5L20 6.5',
  edit: 'M4 20h4L19.5 8.5a2.8 2.8 0 0 0-4-4L4 16v4Zm9.5-13.5 4 4',
  clock: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM12 6.5V12l3.5 2',
  key: 'M3 7q0-2 2-2h14q2 0 2 2v10q0 2-2 2H5q-2 0-2-2V7Zm4 3h.1m3.4 0h.1m3.4 0h.1m3.4 0h.1M8 14.5h8',
  info: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM12 11v6m0-9.5v.1',
  lock: 'M6 11h12q2 0 2 2v6q0 2-2 2H6q-2 0-2-2v-6q0-2 2-2Zm2 0V7a4 4 0 0 1 8 0v4',
}
const icon = (name) =>
  `<svg class="ico" aria-hidden="true" viewBox="0 0 24 24"><path d="${ICON_PATHS[name]}"${name === 'dots' ? ' stroke-width="3.6"' : ''}/></svg>`
const art = (key) =>
  `<svg class="artSvg" aria-hidden="true" viewBox="0 0 48 48"><use href="/icons.svg#${key}"/></svg>`

const THEMES = {
  coffee: 'コーヒー',
  laptop: 'パソコン',
  game: 'ゲーム',
  music: '音楽',
  moon: '月',
  heart: 'ハート',
}
const REACTIONS = ['👍', '👏', '💜', '😂', '🎉', '✨']
const MOODS = [
  { key: 'normal', label: '普通' },
  { key: 'happy', label: '楽しい' },
  { key: 'angry', label: '怒ってる' },
  { key: 'sad', label: '悲しい' },
]
const MOOD = Object.fromEntries(MOODS.map((m) => [m.key, m]))
const moodOf = (member) => (MOOD[member?.mood] ? member.mood : 'normal')
const tone = (id) => parseInt(String(id).slice(0, 4), 16) % 4 || 0

// 参加者のアバター。気分は「顔」に出す：バッジを読ませず、視界の端でも表情で伝わるようにする。
const FACES = {
  normal:
    '<path d="M65 110v7m61-7v7" stroke-width="8"/><path d="M81 124q7 11 15 0 8 11 15 0"/>',
  happy:
    '<path d="M57 116q8-11 16 0m46 0q8-11 16 0" stroke-width="6"/><path d="M80 122q16 20 32 0Z" fill="#ff8fa3"/>',
  angry:
    '<path d="M53 97l22 9m64-9-22 9" stroke-width="6"/><path d="M65 112v6m61-6v6" stroke-width="8"/><path d="M83 133q13-11 26 0"/>',
  sad: '<path d="M54 104l20-7m44 0 20 7" stroke-width="5"/><path d="M58 113q7 7 14 0m48 0q7 7 14 0" stroke-width="6"/><path d="M85 133q11-9 22 0"/><path d="M129 121q-6 10 0 14 6-4 0-14Z" fill="#7ab8ff" stroke-width="3"/>',
}
function mascot(id, mood = 'normal') {
  const animal = tone(id)
  const ears = [
    '<path d="M36 85Q30 14 53 12Q76 9 80 72M114 73Q127 3 151 15Q168 28 153 87" fill="#fffafd"/>',
    '<path d="M28 96L29 40Q29 24 44 34L84 62M109 63L151 34Q164 27 164 47L164 97" fill="#ffda99"/>',
    '<circle cx="47" cy="67" r="28" fill="#dbab90"/><circle cx="145" cy="67" r="28" fill="#dbab90"/>',
    '<path d="M32 79Q7 88 11 127T54 129M158 79Q189 88 180 129T141 129" fill="#b48dec"/>',
  ][animal]
  const color = ['#fffafd', '#ffda99', '#dbab90', '#fff8ea'][animal]
  return `<svg class="mascot" viewBox="0 0 192 192" aria-hidden="true">
 <g stroke="#41304f" stroke-width="4" fill="none" stroke-linecap="round" stroke-linejoin="round">${ears}
 <path d="M22 116C22 34 169 30 169 116Q169 170 96 170Q22 170 22 116Z" fill="${color}"/>
 <g class="face">${FACES[MOOD[mood] ? mood : 'normal']}</g>
 <path d="M48 131h10m75 0h10" stroke="#ff9ba9" stroke-width="11"/>
 <path d="M18 111C18 18 174 18 174 111" stroke-width="13"/><path d="M18 111C18 18 174 18 174 111" stroke="#ab8bff" stroke-width="6"/>
 <rect x="7" y="95" width="25" height="49" rx="12" fill="#9874ec"/><rect x="160" y="95" width="25" height="49" rx="12" fill="#9874ec"/>
 <path d="M170 144q-6 15-53 7"/><rect x="102" y="145" width="25" height="11" rx="5" fill="#66528a"/></g></svg>`
}

const CODE_PATTERN = /^(?:[A-Z2-7]{8}|[A-Z2-7]{12})$/
// 12文字のコードは4文字ずつ区切って見せる（チャンク化して読み上げ・照合しやすくする）。
const prettyCode = (code) => code.replace(/(.{4})(?=.)/g, '$1 ')

const Meet = (() => {
  const random = (bytes) =>
    Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (n) =>
      n.toString(16).padStart(2, '0'),
    ).join('')
  const listeners = {}
  const M = {
    id: random(16),
    key: random(16),
    name: localStorage.getItem('meet-name') || 'ゲスト',
    named: !!localStorage.getItem('meet-name'),
    mood: MOOD[localStorage.getItem('meet-mood')]
      ? localStorage.getItem('meet-mood')
      : 'normal',
    rooms: [],
    loaded: false,
    code: '',
    room: null,
    session: null,
    offline: false,
    watchRooms: false, // 会議中も公開ルーム一覧を更新するか（案C）
  }
  let lastBeat = 0
  let joinSeq = 0
  let sessionSeq = 0
  let listSeq = 0

  const on = (event, fn) => (listeners[event] ||= []).push(fn)
  const emit = (event, ...args) =>
    (listeners[event] || []).forEach((fn) => fn(...args))
  const ownerKey = (code) => 'meet-owner-' + code

  async function api(path = '', body, method, keepalive = false) {
    method ||= body ? 'POST' : 'GET'
    const headers = body
      ? { 'Content-Type': 'application/json', 'X-Meet-Key': M.key }
      : method === 'DELETE'
        ? { 'X-Meet-Owner': localStorage.getItem(ownerKey(path.slice(1))) || '' }
        : {}
    const result = await fetch('/api/rooms' + path, {
      method,
      keepalive,
      headers,
      body: body && JSON.stringify(body),
    })
    if (!result.ok)
      throw Object.assign(
        Error('操作に失敗しました。もう一度お試しください。'),
        { status: result.status },
      )
    if (result.status !== 204) return result.json()
  }
  function setOffline(value) {
    if (M.offline === value) return
    M.offline = value
    emit('status', value)
  }

  // 最近の会議：非公開会議は一覧に出ないため、再入室の手がかりをブラウザに残す。
  function recent() {
    try {
      const list = JSON.parse(localStorage.getItem('meet-recent') || '[]')
      return Array.isArray(list) ? list.filter((r) => CODE_PATTERN.test(r.id)) : []
    } catch {
      return []
    }
  }
  function remember(room) {
    const list = recent().filter((r) => r.id !== room.id)
    list.unshift({
      id: room.id,
      name: room.name,
      description: room.description,
      icon: room.icon,
      at: Date.now(),
    })
    localStorage.setItem('meet-recent', JSON.stringify(list.slice(0, 6)))
    emit('recent')
  }
  function forget(code) {
    localStorage.setItem(
      'meet-recent',
      JSON.stringify(recent().filter((r) => r.id !== code)),
    )
    emit('recent')
  }

  async function listRooms() {
    const seq = ++listSeq
    try {
      const next = await api()
      if (seq !== listSeq) return
      setOffline(false)
      const changed =
        !M.loaded || JSON.stringify(next) !== JSON.stringify(M.rooms)
      M.loaded = true
      M.rooms = next
      if (changed) emit('rooms', next)
    } catch {
      if (seq === listSeq) setOffline(true)
    }
  }
  async function sync(action) {
    const seq = ++sessionSeq
    const code = M.code
    if (!code) return false
    try {
      const next = await api('/' + code + '/session', { id: M.id, ...action })
      if (code !== M.code || seq !== sessionSeq) return true
      setOffline(false)
      const changed = JSON.stringify(next) !== JSON.stringify(M.session)
      M.session = next
      if (changed) emit('session', next)
      return true
    } catch (e) {
      if (code !== M.code) return false
      if (e.status === 404) lastBeat = 0
      else if (!action) setOffline(true)
      return false
    }
  }
  async function beat() {
    const code = M.code
    try {
      await api('/' + code + '/join', { id: M.id, name: M.name })
      if (code === M.code) lastBeat = Date.now()
    } catch (e) {
      if (code !== M.code) return
      if (e.status === 404) return gone('missing')
      setOffline(true)
    }
  }
  function gone(reason) {
    const code = M.code
    reset()
    forget(code)
    emit('left', reason, code)
  }
  function reset() {
    M.code = ''
    M.room = M.session = null
    lastBeat = 0
    joinSeq++
    sessionSeq++
  }
  async function tick() {
    if (M.code) {
      if (Date.now() - lastBeat > 10000) await beat()
      if (M.code) await sync()
    }
    if (!M.code || M.watchRooms) await listRooms()
  }

  async function join(code) {
    if (M.code && M.code !== code) leave(true)
    const seq = ++joinSeq
    let room
    try {
      room = await api('/' + code + '/join', { id: M.id, name: M.name })
    } catch (e) {
      if (e.status === 404) forget(code)
      throw e
    }
    if (seq !== joinSeq) return null
    M.code = code
    M.room = room
    M.session = null
    lastBeat = Date.now()
    remember(room)
    emit('joined', room)
    await sync()
    // ロビーや入室前に選んだ気分を、そのまま会議へ持ち込む。
    const me = self()
    if (me && M.code === code && moodOf(me) !== M.mood)
      act('mood', { text: M.mood })
    return room
  }
  function leave(silent = false) {
    const code = M.code
    if (!code) return
    api('/' + code + '/leave', { id: M.id }, 'POST', true).catch(() => {})
    reset()
    if (!silent) emit('left', 'self', code)
  }
  const self = () => M.session?.members.find((m) => m.id === M.id)

  // 自分の操作は応答を待たずに画面へ反映する（押した手応えを100ms以内に返す）。
  async function act(kind, payload) {
    const me = self()
    if (me) {
      if (kind === 'mood') me.mood = payload.text
      if (kind === 'hand') me.raised = payload.raised
      if (kind === 'react') me.reaction = payload.text
      if (kind !== 'chat') emit('session', M.session)
    }
    const ok = await sync({ action: kind, ...payload })
    if (!ok) emit('error', '送信できませんでした。もう一度お試しください。')
    return ok
  }
  function setMood(mood) {
    if (!MOOD[mood]) return
    M.mood = mood
    localStorage.setItem('meet-mood', mood)
    emit('mood', mood)
    if (M.code) act('mood', { text: mood })
  }
  function setName(value) {
    const next = value.trim()
    if (!next) throw Error('空白以外の文字を入力してください。')
    M.name = Array.from(next).slice(0, 20).join('')
    M.named = true
    localStorage.setItem('meet-name', M.name)
    emit('name', M.name)
    if (M.code) {
      lastBeat = 0
      tick()
    }
  }
  async function createRoom(data) {
    const created = await api('', data)
    localStorage.setItem(ownerKey(created.id), created.owner)
    remember(created)
    return created
  }
  async function removeRoom(code) {
    await api('/' + code, undefined, 'DELETE')
    localStorage.removeItem(ownerKey(code))
    forget(code)
    if (M.code === code) {
      reset()
      emit('left', 'deleted', code)
    } else await listRooms()
  }
  const isOwner = (code) => !!localStorage.getItem(ownerKey(code))
  // 招待URLは「いま開いている案」のパスで作る。受け取った人も同じ画面で開く。
  const invitation = (code) =>
    location.origin + location.pathname + '#' + code
  function parseCode(text) {
    const code = String(text).split('#').pop().replace(/[\s-]/g, '').toUpperCase()
    return CODE_PATTERN.test(code) ? code : ''
  }
  async function copy(text) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      return false
    }
  }
  const hashCode = () => location.hash.slice(1).toUpperCase()

  window.addEventListener('pagehide', () => {
    if (M.code)
      api('/' + M.code + '/leave', { id: M.id }, 'POST', true).catch(() => {})
    lastBeat = 0
  })
  window.addEventListener('pageshow', (e) => e.persisted && tick())
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      lastBeat = 0
      tick()
    }
  })
  // 背景タブでも在室を保つため、非表示中も止めない（現行と同じ）。
  setInterval(tick, 3000)

  return Object.assign(M, {
    on,
    tick,
    join,
    leave,
    act,
    self,
    setMood,
    setName,
    createRoom,
    removeRoom,
    isOwner,
    invitation,
    parseCode,
    copy,
    recent,
    hashCode,
  })
})()

// 経過時間。1時間を超えたら h:mm:ss に切り替える。
function elapsed(started) {
  const s = Math.max(0, Math.floor((Date.now() - started) / 1000))
  const pad = (v) => String(v).padStart(2, '0')
  return s >= 3600
    ? `${Math.floor(s / 3600)}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`
    : `${pad(Math.floor(s / 60))}:${pad(s % 60)}`
}
const timeOf = (at) =>
  new Date(at).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })
