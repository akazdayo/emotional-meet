import { startMedia } from './media.js'
let media
const $ = (selector) => document.querySelector(selector)
const paths = {
  screen: 'M2 4h20v14H2z M12 18v3 M7 21h10 M12 15V7 M8 11l4-4 4 4',
  camera: 'M3 5h12v14H3z M15 10l7-4v12l-7-4',
  mic: 'M9 5a3 3 0 0 1 6 0v6a3 3 0 0 1-6 0zM5 10v1a7 7 0 0 0 14 0v-1M12 18v4M9 22h6',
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
}
const icon = (name) =>
  `<svg aria-hidden="true" viewBox="0 0 24 24"><path d="${paths[name]}" ${name === 'dots' ? 'stroke-width="3.6"' : ''}/></svg>`
document
  .querySelectorAll('[data-icon]')
  .forEach((el) => (el.innerHTML = icon(el.dataset.icon)))
const themes = {
  coffee: 'コーヒー',
  laptop: 'パソコン',
  game: 'ゲーム',
  music: '音楽',
  moon: '月',
  heart: 'ハート',
}
const art = (key) =>
  `<svg aria-hidden="true" viewBox="0 0 48 48"><use href="/icons.svg#${key}"/></svg>`
function escapeText(value) {
  const el = document.createElement('span')
  el.textContent = value
  return el.innerHTML
}

let name = localStorage.getItem('meet-name') || 'ゲスト'
const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) =>
  n.toString(16).padStart(2, '0'),
).join('')
const key = crypto.getRandomValues(new Uint32Array(4)).join('-')
let rooms = [],
  current = '',
  timer,
  sequence = 0,
  lastBeat = 0,
  loaded = false
const modal = $('dialog')
function notify(message) {
  clearTimeout(timer)
  $('#toast').textContent = message
  $('#toast').hidden = false
  timer = setTimeout(() => ($('#toast').hidden = true), 3000)
}
const ownerKey = (code) => 'meet-owner-' + code
const invitation = (code) => location.origin + '/#' + code
const codePattern = /^(?:[A-Z2-7]{8}|[A-Z2-7]{12})$/
async function api(
  path = '',
  body,
  method = body ? 'POST' : 'GET',
  keepalive = false,
) {
  const result = await fetch('/api/rooms' + path, {
    method,
    keepalive,
    body: JSON.stringify(body),
    headers: body
      ? { 'Content-Type': 'application/json', 'X-Meet-Key': key }
      : method === 'DELETE'
        ? {
            'X-Meet-Owner': localStorage.getItem(ownerKey(path.slice(1))) || '',
          }
        : {},
  })
  if (!result.ok)
    throw Object.assign(Error('操作に失敗しました。もう一度お試しください。'), {
      status: result.status,
    })
  if (result.status !== 204) return result.json()
}
function profile() {
  $('#username').textContent = name
  $('.avatar').textContent = Array.from(name)[0]
  $('#profile').ariaLabel = name + ' の表示名を変更'
}
function showRooms() {
  const q = $('#query').value.trim().toLowerCase()
  const matches = rooms.filter((r) =>
    (r.name + ' ' + r.description).toLowerCase().includes(q),
  )
  $('#count').textContent = matches.length
  $('#rooms').innerHTML =
    matches
      .map(
        (r) => `
  <article data-id="${r.id}">
    <div class="row">
      <span class="art ${r.icon}">${art(r.icon)}</span>
      <button class="dots" aria-label="${escapeText(r.name).replaceAll('"', '&quot;')} のメニュー" aria-expanded="false">${icon('dots')}</button>
      <div class="menu" hidden>
        <button class="copy">${icon('link')}招待リンクをコピー</button>
        <button class="danger">${icon('trash')}部屋を削除</button>
      </div>
    </div>
    <h3>${escapeText(r.name)}</h3>
    <p>${escapeText(r.description)}</p>
    <div class="row bottom">
      <span class="status">${icon('users')}${r.members.length}人参加中</span>
      <button class="enter">入室する ${icon('arrow')}</button>
    </div>
  </article>`,
      )
      .join('') ||
    `<div class="empty">${q ? '一致する部屋がありません。' : '現在、公開中の部屋はありません。'}</div>`
}
let pinned = '',
  panel = 'roster',
  activeRoom = '',
  sessionSeq = 0,
  started = 0,
  lastRead = '',
  state
const reactions = ['👍', '👏', '💜', '😂', '🎉', '✨']
const moods = [
  { key: 'normal', label: '普通' },
  { key: 'happy', label: '楽しい' },
  { key: 'angry', label: '怒ってる' },
  { key: 'sad', label: '悲しい' },
]
const moodMap = Object.fromEntries(moods.map((m) => [m.key, m]))
let myMood = 'normal'
function mascot(m) {
  const animal = parseInt(m.id.slice(0, 4), 16) % 4
  const ears = [
    '<path d="M36 85Q30 14 53 12Q76 9 80 72M114 73Q127 3 151 15Q168 28 153 87" fill="#fffafd"/>',
    '<path d="M28 96L29 40Q29 24 44 34L84 62M109 63L151 34Q164 27 164 47L164 97" fill="#ffda99"/>',
    '<circle cx="47" cy="67" r="28" fill="#dbab90"/><circle cx="145" cy="67" r="28" fill="#dbab90"/>',
    '<path d="M32 79Q7 88 11 127T54 129M158 79Q189 88 180 129T141 129" fill="#b48dec"/>',
  ][animal]
  const color = ['#fffafd', '#ffda99', '#dbab90', '#fff8ea'][animal]
  return `<svg class="mascot" viewBox="0 0 192 192" aria-hidden="true">
 <g stroke="#41304f" stroke-width="4">${ears}
 <path d="M22 116C22 34 169 30 169 116Q169 170 96 170Q22 170 22 116Z" fill="${color}"/>
 <path d="M65 110v7m61-7v7" stroke-width="8"/>
 <path d="M81 124q7 11 15 0 8 11 15 0"/>
 <path d="M48 131h10m75 0h10" stroke="#ff9ba9" stroke-width="11"/>
 <path d="M18 111C18 18 174 18 174 111" stroke-width="13"/><path d="M18 111C18 18 174 18 174 111" stroke="#ab8bff" stroke-width="6"/>
 <rect x="7" y="95" width="25" height="49" rx="12" fill="#9874ec"/><rect x="160" y="95" width="25" height="49" rx="12" fill="#9874ec"/>
 <path d="M170 144q-6 15-53 7"/><rect x="102" y="145" width="25" height="11" rx="5" fill="#66528a"/></g></svg>`
}
function label(m) {
  return escapeText(m.name) + (m.id === id ? '（自分）' : '')
}
function openMeeting(r) {
  activeRoom = r.id
  panel = matchMedia('(max-width: 860px)').matches ? '' : 'roster'
  pinned = lastRead = ''
  myMood = 'normal'
  state = null
  started = 0
  document.body.classList.add('meeting')
  $('#inside').dataset.id = r.id
  $('#inside').innerHTML = `
 <div class="meetingHead row">
 <div class="titleGroup"><span class="art ${r.icon}">${art(r.icon)}</span><div><h2>${escapeText(r.name)}</h2><p>${r.id} · <span id="clock">00:00</span></p></div></div>
 <button class="primary copy">${icon('link')} 招待</button>
 </div>
 <div class="muse" data-mood="normal">
 <button type="button" id="museToggle" class="museCard" aria-controls="museMenu" aria-expanded="false" aria-label="neoの表情を変更（現在：普通）">
 <img id="museImg" src="/muse-normal.svg" alt="普通">
 <span class="museName">neo</span>
 <span id="museLabel">普通</span>
 </button>
 <div id="museMenu" class="museMenu" hidden>${moods.map((m) => `<button type="button" data-mood="${m.key}" aria-pressed="${m.key === myMood}"><img src="/muse-${m.key}.svg" alt=""><span>${m.label}</span></button>`).join('')}</div>
 </div>
 <div class="stage">
 <div class="canvas">
 <div class="atmosphereStrip">
 <emotional-atmosphere id="roomAtmosphereBar" execution-mode="worker" mode="ambient-bar" log-kappa="9" calibration-ms="8000"></emotional-atmosphere>
 </div>
 <div class="shares"></div>
 <div class="people"></div>
 </div>
 <aside hidden>
 <div class="tabs"><button data-panel="roster">参加者</button><button data-panel="chat">チャット</button><button data-panel="atmosphere">空気感</button><button id="collapse" aria-label="パネルを閉じる">${icon('x')}</button></div>
 <div id="roster"></div>
 <div id="chat" hidden>
 <div id="messages" role="log"></div>
 <form id="compose"><input aria-label="メッセージ" placeholder="全員にメッセージ" maxlength="500" autocomplete="off" required><button class="primary" aria-label="送信">${icon('send')}</button></form>
 </div>
 <div id="atmospherePanel" hidden></div>
 </aside>
 </div>
 <div class="dock">
 <button id="mic" disabled></button>
 <button id="camera" disabled></button>
 <button id="screen" disabled></button>
 <button id="listen" hidden>音声を再生</button>
 <button data-panel="roster">${icon('users')}<span>参加者 <b id="total"></b></span></button>
 <button data-panel="chat">${icon('chat')}チャット</button>
 <button data-panel="atmosphere">${icon('wave')}<span>空気感 <b id="moodShort">待機</b></span></button>
 <button id="hand">${icon('hand')}挙手</button>
 <button id="react">${icon('smile')}<span>リアクション</span></button>
 <div id="picker" hidden>${reactions.map((x) => `<button>${x}</button>`).join('')}</div>
 <button class="back">${icon('exit')}退出</button>
 </div>`
  $('#compose').onsubmit = async (e) => {
    e.preventDefault()
    const field = $('#compose input'),
      text = field.value.trim()
    if (!text) return
    field.value = ''
    if (!(await updateSession({ action: 'chat', text })) && !field.value)
      field.value = text
    field.focus()
  }
  togglePanel(panel)
  media = startMedia(r.id, id, () => api('/' + r.id + '/session', {id, action:'media'}), icon, notify)
  window.dispatchEvent(
    new CustomEvent('emeet:enter', {
      detail: { room: r, peerId: id, meetKey: key, name },
    }),
  )
}
function togglePanel(next) {
  panel = next
  $('aside').hidden = !panel
  $('#chat').hidden = panel !== 'chat'
  $('#roster').hidden = panel !== 'roster'
  const atmo = $('#atmospherePanel')
  if (atmo) atmo.hidden = panel !== 'atmosphere'
  document
    .querySelectorAll('[data-panel]')
    .forEach((el) =>
      el.setAttribute('aria-pressed', el.dataset.panel === panel),
    )
  if (panel === 'chat') {
    lastRead = state?.messages.at(-1)?.id
    $('#messages').scrollTop = $('#messages').scrollHeight
    $('#compose input').focus()
    $('#inside').classList.remove('unread')
  }
}
function updateClock() {
  if (!started || !activeRoom) return
  const seconds = Math.max(0, Math.floor((Date.now() - started) / 1000))
  $('#clock').textContent = [Math.floor(seconds / 60), seconds % 60]
    .map((v) => String(v).padStart(2, '0'))
    .join(':')
}
setInterval(updateClock, 1000)
function drawMuse() {
  const widget = $('.muse')
  if (!widget) return
  const info = moodMap[myMood] || moodMap.normal
  widget.dataset.mood = info.key
  $('#museImg').src = '/muse-' + info.key + '.svg'
  $('#museImg').alt = info.label
  $('#museLabel').textContent = info.label
  $('#museToggle').setAttribute(
    'aria-label',
    `neoの表情を変更（現在：${info.label}）`,
  )
  document.querySelectorAll('#museMenu button[data-mood]').forEach((el) => {
    el.setAttribute('aria-pressed', el.dataset.mood === info.key)
  })
}
function drawPeople() {
  const members = state.members
  const me = members.find((m) => m.id === id)
  if (me?.mood && moodMap[me.mood]) myMood = me.mood
  drawMuse()
  if (!members.some((m) => m.id === pinned)) pinned = ''
  const tiles = pinned ? members.filter((m) => m.id === pinned) : members
  $('#total').textContent = members.length
  $('#hand').setAttribute('aria-pressed', !!me?.raised)
  $('#hand').innerHTML = icon('hand') + (me?.raised ? '手を下ろす' : '挙手')
  $('.people').style.setProperty(
    '--cols',
    Math.min(4, Math.ceil(Math.sqrt(tiles.length))),
  )
  // Keep each camera slot mounted through reactions, profile updates and pinning.
  const gallery = $('.people')
  const existing = new Map(
    Array.from(gallery.children, (el) => [el.dataset.member, el]),
  )
  members.forEach((m, index) => {
    let tile = existing.get(m.id)
    if (!tile) {
      tile = document.createElement('div')
      tile.className = 'person tone' + (parseInt(m.id.slice(0, 4), 16) % 4)
      tile.dataset.member = m.id
      tile.innerHTML = `
        <video class="cameraSlot" muted playsinline hidden></video>
        ${mascot(m)}
        <div class="signals"></div>
        <span class="moodBadge" hidden></span>
        <button data-pin="${m.id}">${icon('pin')}</button>
        <div class="caption">${icon('mute')}${icon('cameraOff')}<span></span></div>`
      gallery.append(tile)
    }
    existing.delete(m.id)
    tile.style.order = index
    tile.hidden = !!pinned && pinned !== m.id
    tile.querySelector('video').ariaLabel = m.name + ' のカメラ'
    tile.querySelector('.caption span').textContent =
      m.name + (m.id === id ? '（自分）' : '')
    tile.querySelector('.signals').textContent =
      (m.raised ? '✋' : '') + m.reaction
    const badge = tile.querySelector('.moodBadge')
    badge.hidden = !m.mood || m.mood === 'normal' || !moodMap[m.mood]
    if (!badge.hidden) {
      badge.title = moodMap[m.mood].label
      badge.innerHTML = `<img src="/muse-${m.mood}.svg" alt="${badge.title}">`
    }
    const pin = tile.querySelector('[data-pin]')
    pin.ariaLabel = pinned ? '固定を解除' : '画面に固定'
    pin.setAttribute('aria-pressed', String(!!pinned))
  })
  existing.forEach((tile) => tile.remove())
  $('#roster').innerHTML =
    `<p>参加者（${members.length}）</p>` +
    members
      .map(
        (m) =>
          `<div class="member" data-peer="${m.id}"><span class="mini tone${parseInt(m.id.slice(0, 4), 16) % 4}">${mascot(m)}</span><strong>${label(m)}</strong>${m.raised ? '✋' : ''}${escapeText(m.reaction)}${icon('mute')}${icon('cameraOff')}</div>`,
      )
      .join('') +
    `<button class="copy">${icon('link')}招待リンクをコピー</button>` +
    (localStorage.getItem(ownerKey(activeRoom))
      ? '<button id="deleteMeeting" class="danger">会議を削除</button>'
      : '')
  media?.sync(members)
}
function drawChat() {
  const log = $('#messages')
  const bottom = log.scrollHeight - log.scrollTop - log.clientHeight < 60
  log.innerHTML =
    '<p>全員が退出するとチャットは消えます。</p>' +
    state.messages
      .map(
        (msg) => `
 <div class="message ${msg.sender === id ? 'mine' : ''}"><p>${escapeText(msg.name)}　${new Date(msg.at).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })}</p><span>${escapeText(msg.text)}</span></div>`,
      )
      .join('')
  if (bottom || state.messages.at(-1)?.sender === id)
    log.scrollTop = log.scrollHeight
  const latest = state.messages.at(-1)?.id
  if (panel === 'chat') lastRead = latest
  $('#inside').classList.toggle('unread', !!latest && lastRead !== latest)
}
async function updateSession(action = {}) {
  const seq = ++sessionSeq
  const room = activeRoom
  try {
    const next = await api('/' + room + '/session', { id, ...action })
    if (seq !== sessionSeq || room !== activeRoom) return true
    const previous = state
    state = next
    started = next.started
    updateClock()
    if (JSON.stringify(previous?.members) !== JSON.stringify(next.members)) {
      drawPeople()
      window.dispatchEvent(
        new CustomEvent('emeet:roster', {
          detail: { roomId: activeRoom, peerId: id, members: next.members },
        }),
      )
    }
    if (JSON.stringify(previous?.messages) !== JSON.stringify(next.messages))
      drawChat()
    return true
  } catch (e) {
    if (room === activeRoom) {
      if (e.status === 404) lastBeat = 0
      if (action.action) notify('送信できませんでした。再度お試しください。')
      else $('#error').hidden = false
    }
    return false
  }
}
document.addEventListener('click', (e) => {
  if (!activeRoom) return
  const b = e.target.closest('button')
  const museMenu = $('#museMenu')
  const museToggle = $('#museToggle')
  if (b?.id !== 'react') $('#picker').hidden = true
  if (museMenu && !e.target.closest('.muse')) {
    museMenu.hidden = true
    museToggle?.setAttribute('aria-expanded', 'false')
  }
  if (!b) return
  if (b.id === 'museToggle' && museMenu) {
    const open = museMenu.hidden
    museMenu.hidden = !open
    museToggle.setAttribute('aria-expanded', String(open))
    return
  }
  if (b.closest('#museMenu') && b.dataset.mood && moodMap[b.dataset.mood]) {
    myMood = b.dataset.mood
    drawMuse()
    museMenu.hidden = true
    museToggle?.setAttribute('aria-expanded', 'false')
    updateSession({ action: 'mood', text: myMood })
    return
  }
  if (b.dataset.panel)
    togglePanel(
      b.closest('.dock') && panel === b.dataset.panel ? '' : b.dataset.panel,
    )
  if (b.id === 'collapse') togglePanel('')
  if (b.id === 'react') $('#picker').hidden = !$('#picker').hidden
  if (b.closest('#picker'))
    updateSession({ action: 'react', text: b.textContent })
  if (!state) return
  if (b.id === 'hand')
    updateSession({
      action: 'hand',
      raised: !state.members.find((m) => m.id === id)?.raised,
    })
  if (b.dataset.pin) {
    pinned = pinned ? '' : b.dataset.pin
    drawPeople()
  }
})
function leave() {
  if (current || activeRoom) {
    window.dispatchEvent(
      new CustomEvent('emeet:leave', {
        detail: { roomId: current || activeRoom },
      }),
    )
  }
  media?.close()
  media = null
  if (current)
    api('/' + current + '/leave', { id }, 'POST', true).catch(() => {})
  activeRoom = ''
  myMood = 'normal'
  document.body.classList.remove('meeting')
  $('#inside').innerHTML = ''
  $('#inside').hidden = true
  current = ''
  lastBeat = 0
}
async function refresh(force = false) {
  const seq = ++sequence
  const hash = location.hash.slice(1).toUpperCase()
  if (current !== hash) leave()
  try {
    if (hash) {
      if (!codePattern.test(hash)) return missing()
      if (!current || Date.now() - lastBeat > 10000) {
        let room
        try {
          room = await api('/' + hash + '/join', { id, name })
        } catch (e) {
          if (seq !== sequence) return
          if (e.status === 404) return missing()
          throw e
        }
        if (seq !== sequence) return
        current = hash
        lastBeat = Date.now()
        if (activeRoom !== current) openMeeting(room)
      }
      $('#home').hidden = true
      $('#inside').hidden = false
      $('#error').hidden = true
      await updateSession()
      return
    }
    $('#home').hidden = false
    const next = await api()
    if (seq !== sequence) return
    $('#error').hidden = true
    const changed = !loaded || JSON.stringify(next) !== JSON.stringify(rooms)
    loaded = true
    rooms = next
    if (changed || force) showRooms()
  } catch (e) {
    if (seq === sequence) $('#error').hidden = false
  }
}
function missing() {
  location.hash = ''
  notify('会議が見つかりません。コードまたは招待URLを確認してください。')
}
function dialog(title, fields, button, action, danger = false) {
  $('#title').textContent = title
  $('#fields').innerHTML = fields
  $('#warning').textContent = ''
  $('#submit').textContent = button
  $('#submit').classList.toggle('red', danger)
  modal.setAttribute('aria-labelledby', 'title')
  modal.showModal()
  $('dialog form').onsubmit = async (e) => {
    e.preventDefault()
    $('#submit').disabled = true
    try {
      const afterClose = await action()
      modal.close()
      if (typeof afterClose === 'function') afterClose()
    } catch (e) {
      $('#warning').textContent =
        e instanceof TypeError ? '通信に失敗しました。' : e.message
    } finally {
      $('#submit').disabled = false
    }
  }
}
function input(label, length, placeholder) {
  return `<label for="value">${label}</label><input id="value" required autofocus maxlength="${length}" placeholder="${placeholder}">`
}
function value() {
  const v = $('#value').value.trim()
  if (!v) throw Error('空白以外の文字を入力してください。')
  return v
}
$('#close').onclick = () => modal.close()
$('#profile').onclick = () => {
  dialog('表示名を変更', input('表示名', 20, '名前を入力'), '保存する', () => {
    name = value()
    localStorage.setItem('meet-name', name)
    profile()
    lastBeat = 0
    refresh(true)
  })
  $('#value').value = name
  $('#value').select()
}
$('#create').onclick = () => {
  dialog(
    'プライベート会議を作成',
    `<p>公開一覧には表示されません。会議コードか招待URLを知っている人だけが参加できます。</p><label>アイコン</label><div class="choices">${Object.entries(
      themes,
    )
      .map(
        ([key, label]) =>
          `<button type="button" aria-label="${label}" class="art ${key} ${key === 'coffee' ? 'selected' : ''}" data-key="${key}">${art(key)}</button>`,
      )
      .join('')}</div>
    ${input('部屋名', 32, '例：チームミーティング')}
    <label for="desc">説明（任意）</label><input id="desc" maxlength="80" placeholder="どんな部屋ですか？"><label class="startOption"><input type="checkbox" checked id="start">作成後すぐに入室する</label>`,
    '作成する',
    async () => {
      const created = await api('', {
        name: value(),
        description: $('#desc').value.trim(),
        icon: $('.selected').dataset.key,
      })
      localStorage.setItem(ownerKey(created.id), created.owner)
      $('#query').value = ''
      if ($('#start').checked) location.hash = created.id
      else return () => showInvite(created.id)
    },
  )
  $('.choices').onclick = (e) => {
    const button = e.target.closest('button')
    if (button) {
      $('.selected').classList.remove('selected')
      button.classList.add('selected')
    }
  }
}
function showInvite(code) {
  dialog(
    '会議を作成しました',
    `<p>再入室に必要な会議コードか招待URLを控えてください。</p>
 <label for="inviteCode">会議コード</label><input id="inviteCode" readonly value="${code}">
 <label for="inviteURL">招待URL</label><input id="inviteURL" readonly>
 <button type="button" id="copyInvite">${icon('link')}招待URLをコピー</button>`,
    '閉じる',
    () => {},
  )
  $('#inviteURL').value = invitation(code)
  for (const el of [$('#inviteCode'), $('#inviteURL')])
    el.onclick = () => el.select()
  $('#copyInvite').onclick = async () => {
    try {
      await navigator.clipboard.writeText(invitation(code))
      $('#copyInvite').textContent = 'コピーしました'
    } catch {
      $('#inviteURL').select()
      $('#warning').textContent = '選択したURLをコピーしてください。'
    }
  }
}
$('#join').onclick = () =>
  dialog(
    'コードで参加',
    input('会議コードまたは招待URL', 512, 'コードまたはURLを入力'),
    '入室する',
    () => {
      const code = value().split('#').pop().trim().toUpperCase()
      if (!codePattern.test(code))
        throw Error('会議コードまたは招待URLを確認してください。')
      location.hash = code
    },
  )
async function copyLink(code) {
  const link = invitation(code)
  try {
    await navigator.clipboard.writeText(link)
    notify('招待リンクをコピーしました')
  } catch {
    dialog(
      '招待リンク',
      input('リンクを選択してコピーしてください', 512, ''),
      '閉じる',
      () => {},
    )
    $('#value').value = link
    $('#value').select()
  }
}
document.addEventListener('click', (e) => {
  const btn = e.target.closest('button')
  const open = $('.menu:not([hidden])')
  if (open) {
    open.hidden = true
    open.previousElementSibling.ariaExpanded = 'false'
  }
  if (!btn) return
  if (btn.matches('.back')) {
    location.hash = ''
    return
  }
  const code = btn.closest('[data-id]')?.dataset.id
  if (!code) return
  if (btn.matches('.enter')) location.hash = code
  if (btn.matches('.copy')) copyLink(code)
  if (btn.matches('.dots') && btn.nextElementSibling !== open) {
    btn.nextElementSibling.hidden = false
    btn.ariaExpanded = 'true'
  }
  if (btn.matches('.menu .danger, #deleteMeeting')) {
    const r =
      btn.id === 'deleteMeeting'
        ? { name: $('.titleGroup h2').textContent }
        : rooms.find((r) => r.id === code)
    dialog(
      '部屋を削除しますか？',
      `「${escapeText(r.name)}」を削除すると、参加者全員が退出します。この操作は取り消せません。`,
      '削除する',
      async () => {
        await api('/' + code, undefined, 'DELETE')
        localStorage.removeItem(ownerKey(code))
        if (current === code) location.hash = ''
        else await refresh(true)
        notify('部屋を削除しました')
      },
      true,
    )
  }
})
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !modal.open) {
    if (activeRoom) {
      if ($('#museMenu') && !$('#museMenu').hidden) {
        $('#museMenu').hidden = true
        $('#museToggle')?.setAttribute('aria-expanded', 'false')
      } else if (!$('#picker').hidden) $('#picker').hidden = true
      else togglePanel('')
    } else $('.menu:not([hidden])')?.previousElementSibling.click()
  }
})
$('#query').oninput = showRooms
window.onhashchange = () => {
  window.scrollTo(0, 0)
  refresh(true)
}
window.onpagehide = leave
window.onpageshow = () => refresh(true)
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    lastBeat = 0
    refresh(true)
  }
})
profile()
window.emotionalMeetBridge = {
  icon,
  notify,
  getSession() {
    return {
      roomId: activeRoom,
      peerId: id,
      meetKey: key,
      name,
      myMood,
      members: state?.members ?? [],
    }
  },
  setVoiceVisual(active, unmuted) {
    const btn = $('#voiceToggle')
    if (!btn) return
    btn.setAttribute('aria-pressed', String(Boolean(active && unmuted)))
    btn.classList.toggle('voiceLive', Boolean(active && unmuted))
    const ic = $('#voiceIcon')
    if (ic) ic.innerHTML = icon(active && unmuted ? 'mic' : 'mute')
    const st = $('#voiceStatus')
    if (st) st.textContent = !active ? 'ミュート' : unmuted ? '通話中' : 'ミュート'
  },
  setAutoMood(nextMood) {
    if (!activeRoom || !moodMap[nextMood] || myMood === nextMood) return false
    myMood = nextMood
    drawMuse()
    void updateSession({ action: 'mood', text: myMood })
    return true
  },
}
setInterval(() => refresh(), 3000)
