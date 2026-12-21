'use strict'
// 案C「Workspace」— 常駐・高密度・キーボード中心。
// 音声会議は作業の「ながら」で使う。画面遷移をなくし、部屋の一覧・いまの部屋・チャットを並べて置く。
// 自分の名前と気分は左下に固定し、どの部屋にいても同じ場所で変えられる。
$$('[data-icon]').forEach((el) => (el.innerHTML = icon(el.dataset.icon)))
Meet.watchRooms = true
const compact = matchMedia('(max-width: 760px)')
const wide = matchMedia('(min-width: 1180px)')
const app = $('#app')

// ───────── 通知とダイアログ ─────────
function toast(message, action) {
  const el = document.createElement('div')
  el.className = 'toast'
  el.innerHTML = `<span>${esc(message)}</span>`
  if (action) {
    const b = document.createElement('button')
    b.type = 'button'
    b.textContent = action.label
    b.onclick = () => {
      el.remove()
      action.run()
    }
    el.append(b)
  }
  $('#toasts').append(el)
  setTimeout(() => el.remove(), action ? 7000 : 3000)
}
const modal = $('#modal')
function dialog({ title, body, submit, run, danger = false, cancel = true }) {
  $('#modalTitle').textContent = title
  $('#modalBody').innerHTML = body
  $('#modalWarn').textContent = ''
  $('#modalSubmit').textContent = submit
  $('#modalSubmit').hidden = !submit
  $('#modalSubmit').classList.toggle('danger', danger)
  $('#modalCancel').hidden = !cancel
  modal.showModal()
  ;(danger
    ? $('#modalCancel')
    : $('#modalBody input, #modalSubmit:not([hidden]), #modalClose')
  ).focus()
  $('#modal form').onsubmit = async (e) => {
    e.preventDefault()
    $('#modalSubmit').disabled = true
    try {
      const after = await run()
      modal.close()
      if (typeof after === 'function') after()
    } catch (err) {
      $('#modalWarn').textContent =
        err instanceof TypeError ? '通信に失敗しました。' : err.message
    } finally {
      $('#modalSubmit').disabled = false
    }
  }
}
$('#modalClose').onclick = $('#modalCancel').onclick = () => modal.close()
modal.addEventListener('click', (e) => e.target === modal && modal.close())

async function copyInvite(code) {
  const link = Meet.invitation(code)
  if (await Meet.copy(link)) return toast('招待リンクをコピーしました')
  dialog({
    title: '招待リンク',
    body: `<label for="linkOut">リンクを選択してコピーしてください</label><input id="linkOut" readonly value="${esc(link)}">`,
    submit: '閉じる',
    cancel: false,
    run() {},
  })
  $('#linkOut').select()
}
function confirmRemove(code, name) {
  dialog({
    title: '部屋を削除しますか？',
    body: `<p>「${esc(name)}」を削除すると、参加者全員が退出します。この操作は取り消せません。</p>`,
    submit: '削除する',
    danger: true,
    async run() {
      await Meet.removeRoom(code)
      toast('部屋を削除しました')
    },
  })
}
const SHORTCUTS = [
  ['N', '新しい会議を作る'],
  ['J', 'コード / URL の入力欄へ'],
  ['/', '部屋を検索'],
  ['1 〜 4', '気分を切り替える（普通・楽しい・怒ってる・悲しい）'],
  ['H', '挙手する / 手を下ろす'],
  ['C', 'チャットを開いて入力する'],
  ['I', '招待リンクをコピー'],
  ['Esc', '入力をやめる・メニューを閉じる'],
  ['?', 'この一覧を表示'],
]
function showShortcuts() {
  dialog({
    title: 'キーボードショートカット',
    body: `<dl class="keys">${SHORTCUTS.map(([k, v]) => `<dt><kbd>${k}</kbd></dt><dd>${v}</dd>`).join('')}</dl>`,
    submit: '',
    cancel: false,
    run() {},
  })
}

// ───────── 左：一覧と自分 ─────────
const moodSeg = (where) =>
  `<div class="moodSeg" role="radiogroup" aria-label="いまの気分">${MOODS.map(
    (m, i) =>
      `<button type="button" role="radio" data-mood="${m.key}" aria-checked="false" aria-label="${m.label}" title="${m.label}${where === 'user' ? `（${i + 1}）` : ''}"><img src="/muse-${m.key}.svg" alt=""><span>${m.label}</span></button>`,
  ).join('')}</div>`
function drawMoods() {
  $$('.moodSeg [data-mood]').forEach((b) =>
    b.setAttribute('aria-checked', b.dataset.mood === Meet.mood),
  )
  const face = $('#user .mini')
  if (face) {
    face.className = `mini tone${tone(Meet.id)} mood-${Meet.mood}`
    face.innerHTML = mascot(Meet.id, Meet.mood)
  }
  const label = $('#user .userMood')
  if (label) {
    label.textContent = MOOD[Meet.mood].label
    label.className = 'userMood mood-' + Meet.mood
  }
}
function drawUser() {
  $('#user').innerHTML = `
    <div class="userRow">
      <span class="mini"></span>
      <button type="button" id="nameBtn" class="nameBtn" aria-label="表示名を変更（現在：${esc(Meet.name)}）">
        <strong>${esc(Meet.name)}</strong>${icon('edit')}
        <span class="userMood"></span>
      </button>
      <button type="button" id="helpBtn" class="iconBtn" aria-label="キーボードショートカット" title="キーボードショートカット（?）">${icon('key')}</button>
    </div>
    ${Meet.named ? '' : '<p class="nameNudge">名前を設定すると、参加者に伝わります。</p>'}
    ${moodSeg('user')}`
  drawMoods()
}
// 名前はその場で書き換える。ダイアログを開かず、いま見ている場所で完結させる。
function editName() {
  const button = $('#nameBtn')
  const input = document.createElement('input')
  input.className = 'nameEdit'
  input.maxLength = 20
  input.value = Meet.named ? Meet.name : ''
  input.placeholder = '表示名'
  input.ariaLabel = '表示名（Enter で保存）'
  input.autocomplete = 'nickname'
  button.replaceWith(input)
  input.focus()
  input.select()
  let done = false
  const finish = (save) => {
    if (done) return
    done = true
    if (save && input.value.trim()) Meet.setName(input.value)
    else drawUser()
  }
  input.onkeydown = (e) => {
    if (e.key === 'Enter') finish(true)
    if (e.key === 'Escape') {
      e.stopPropagation()
      finish(false)
    }
  }
  input.onblur = () => finish(true)
}
const miniAvatar = (m) =>
  `<span class="mini tone${tone(m.id)} mood-${moodOf(m)}" title="${esc(m.name)}・${MOOD[moodOf(m)].label}">${mascot(m.id, moodOf(m))}</span>`
function roomRow(r, kind) {
  const here = r.id === Meet.code
  const members = here && Meet.session ? Meet.session.members : r.members || []
  return `
  <li class="row${here ? ' here' : ''}" data-id="${r.id}">
    <button type="button" class="rowMain"${here ? ' aria-current="true"' : ''}>
      <span class="art ${esc(r.icon)}">${art(esc(r.icon))}</span>
      <span class="rowText"><strong>${esc(r.name)}</strong>${
        members.length
          ? `<span class="rowWho">${members.slice(0, 4).map(miniAvatar).join('')}${members.length > 4 ? `<em>+${members.length - 4}</em>` : ''}</span>`
          : ''
      }</span>
      ${
        here
          ? '<span class="live">参加中</span>'
          : kind === 'public'
            ? `<span class="num" aria-label="${members.length}人">${members.length}</span>`
            : icon('lock')
      }
    </button>
    <button type="button" class="iconBtn more" aria-label="${esc(r.name)} のメニュー" aria-expanded="false">${icon('dots')}</button>
    <div class="menu" hidden>
      <button type="button" class="copy">${icon('link')}招待リンクをコピー</button>
      ${kind === 'public' || Meet.isOwner(r.id) ? `<button type="button" class="danger remove">${icon('trash')}部屋を削除</button>` : ''}
    </div>
  </li>`
}
function drawLists() {
  if ($('#lists .menu:not([hidden])')) return
  const q = $('#query').value.trim().toLowerCase()
  const match = (r) =>
    (r.name + ' ' + (r.description || '')).toLowerCase().includes(q)
  const listed = new Set(Meet.rooms.map((r) => r.id))
  const publics = Meet.rooms.filter(match)
  const recents = Meet.recent()
    .filter((r) => !listed.has(r.id))
    .filter(match)
  $('#lists').innerHTML =
    (recents.length
      ? `<h2>最近の会議</h2><ul>${recents.map((r) => roomRow(r, 'recent')).join('')}</ul>`
      : '') +
    `<h2>公開ルーム<span>${publics.length}</span></h2>` +
    (publics.length
      ? `<ul>${publics.map((r) => roomRow(r, 'public')).join('')}</ul>`
      : `<p class="none">${
          !Meet.loaded
            ? '読み込んでいます…'
            : q
              ? '一致する部屋はありません。'
              : '公開中の部屋はありません。'
        }</p>`)
}
function closeMenus() {
  $$('#lists .menu:not([hidden])').forEach((m) => {
    m.hidden = true
    m.previousElementSibling?.setAttribute('aria-expanded', 'false')
  })
}
$('#query').oninput = drawLists
$('#lists').onclick = (e) => {
  const row = e.target.closest('.row')
  const b = e.target.closest('button')
  if (!row || !b) return
  const code = row.dataset.id
  if (b.matches('.more')) {
    const menu = $('.menu', row)
    const open = menu.hidden
    closeMenus()
    menu.hidden = !open
    b.ariaExpanded = String(open)
    return e.stopPropagation()
  }
  if (b.matches('.copy')) return copyInvite(code)
  if (b.matches('.remove'))
    return confirmRemove(code, $('.rowText strong', row).textContent)
  location.hash = code // 部屋の切り替えは1クリック。いまの部屋からは自動で退出する。
}
$('#user').onclick = (e) => {
  const b = e.target.closest('button')
  if (b?.id === 'nameBtn') editName()
  if (b?.id === 'helpBtn') showShortcuts()
}
const codeInput = $('#code')
codeInput.oninput = () => {
  $('#codeForm').classList.toggle('ready', !!Meet.parseCode(codeInput.value))
  $('#codeHint').textContent = ''
}
$('#codeForm').onsubmit = (e) => {
  e.preventDefault()
  const code = Meet.parseCode(codeInput.value)
  if (!code) {
    $('#codeHint').textContent = 'コードは英数字8文字または12文字です。'
    return
  }
  codeInput.value = ''
  codeInput.oninput()
  codeInput.blur()
  location.hash = code
}
function createRoom() {
  dialog({
    title: '新しい会議',
    body: `
    <label for="roomName">部屋名</label>
    <input id="roomName" required maxlength="32" placeholder="例：チームミーティング" autocomplete="off">
    <label for="roomDesc">説明<span class="optional">任意</span></label>
    <input id="roomDesc" maxlength="80" placeholder="どんな部屋ですか？" autocomplete="off">
    <fieldset class="choices"><legend>アイコン</legend>${Object.entries(THEMES)
      .map(
        ([key, label], i) =>
          `<label class="choice art ${key}" title="${label}"><input type="radio" name="icon" value="${key}" aria-label="${label}"${i ? '' : ' checked'}>${art(key)}</label>`,
      )
      .join('')}</fieldset>
    <label class="check"><input type="checkbox" id="startNow" checked>作成後すぐに入室する</label>
    <p class="fine">${icon('lock')}非公開です。会議コードか招待URLを知っている人だけが参加できます。</p>`,
    submit: '作成する',
    async run() {
      const name = $('#roomName').value.trim()
      if (!name) throw Error('部屋名を入力してください。')
      const created = await Meet.createRoom({
        name,
        description: $('#roomDesc').value.trim(),
        icon: $('input[name=icon]:checked').value,
      })
      if ($('#startNow').checked) location.hash = created.id
      else {
        drawLists()
        return () => copyInvite(created.id)
      }
    },
  })
}
$('#create').onclick = createRoom

// ───────── 中央：ホーム ─────────
function drawHome() {
  app.dataset.in = '0'
  $('#chatPane').hidden = true
  $('#center').innerHTML = `
  <div class="home">
    <img src="/muse-normal.svg" alt="">
    <h1>部屋を選ぶか、新しい会議を始めましょう</h1>
    <p>左の一覧から入室できます。会議中も一覧は開いたままなので、部屋の移動は1クリックです。</p>
    <div class="homeActions">
      <button type="button" class="btn primary" id="homeCreate">${icon('plus')}新しい会議<kbd>N</kbd></button>
      <button type="button" class="btn" id="homeJoin">${icon('link')}コードで参加<kbd>J</kbd></button>
      <button type="button" class="btn" id="homeKeys">${icon('key')}ショートカット<kbd>?</kbd></button>
    </div>
  </div>`
}

// ───────── 中央：部屋 ─────────
let ui = {}
function openMeeting(room) {
  ui = {
    chat: wide.matches,
    pinned: '',
    lastRead: null,
    queue: [],
    tab: 'people',
    newFrom: null,
  }
  app.dataset.in = '1'
  const owner = Meet.isOwner(room.id)
  $('#center').innerHTML = `
  <header class="roomHead">
    <button type="button" id="leaveTop" class="btn leaveBtn mobileOnly">${icon('exit')}退出</button>
    <span class="art ${esc(room.icon)}">${art(esc(room.icon))}</span>
    <div class="roomTitle">
      <h1>${esc(room.name)}</h1>
      <p><span class="timer">${icon('clock')}<span id="clock">00:00</span></span><span id="headCount"></span>${room.description ? `<span class="desc">${esc(room.description)}</span>` : ''}</p>
    </div>
    <div class="roomTools">
      <button type="button" id="inviteBtn" class="btn" title="招待リンクをコピー（I）">${icon('link')}<span>招待</span><kbd>I</kbd></button>
      <button type="button" id="chatToggle" class="btn" aria-pressed="false" title="チャット（C）">${icon('chat')}<span>チャット</span><b class="badge" data-unread hidden></b></button>
      <button type="button" id="moreBtn" class="iconBtn" aria-label="その他の操作" aria-expanded="false">${icon('dots')}</button>
      <div id="moreMenu" class="menu" hidden>
        <p class="menuCode"><small>会議コード</small>${prettyCode(room.id)}</p>
        ${owner ? `<button type="button" id="deleteMeeting" class="danger">${icon('trash')}会議を削除</button>` : ''}
      </div>
    </div>
  </header>
  <div class="tabs mobileOnly" role="tablist">
    <button type="button" role="tab" data-tab="people" aria-selected="true">メンバー <b id="tabTotal"></b></button>
    <button type="button" role="tab" data-tab="chat" aria-selected="false">チャット <b class="badge" data-unread hidden></b></button>
  </div>
  <div class="roomBody">
    <p id="queue" class="queue" hidden></p>
    <div id="grid" class="grid"></div>
  </div>
  <footer class="roomBar">
    <div class="mobileOnly barMood">${moodSeg('bar')}</div>
    <button type="button" id="handBtn" class="btn" aria-pressed="false">${icon('hand')}<span>挙手</span><kbd>H</kbd></button>
    <div class="reactRow" role="group" aria-label="リアクションを送る">${REACTIONS.map((x) => `<button type="button" data-react="${x}" aria-label="${x} を送る">${x}</button>`).join('')}</div>
    <span class="device" title="音声通信・カメラ共有は未接続です">${icon('mute')}<span>音声・カメラは準備中</span><button type="button" id="camera" disabled hidden aria-label="カメラ共有は未接続です"></button></span>
    <button type="button" id="leave" class="btn leaveBtn">${icon('exit')}<span>退出</span></button>
  </footer>`
  $('#chatPane').innerHTML = `
    <div class="chatHead"><h2>チャット</h2><button type="button" id="chatClose" class="iconBtn" aria-label="チャットを閉じる">${icon('x')}</button></div>
    <div id="messages" role="log" aria-live="polite"></div>
    <form id="compose"><input aria-label="メッセージ" placeholder="メッセージを入力" maxlength="500" autocomplete="off" enterkeyhint="send"><button class="btn primary" aria-label="送信" disabled>${icon('send')}</button></form>
    <p class="composeHint"><kbd>Enter</kbd> で送信・<kbd>Esc</kbd> で入力をやめる</p>`
  const field = $('#compose input')
  field.oninput = () => ($('#compose button').disabled = !field.value.trim())
  $('#compose').onsubmit = async (e) => {
    e.preventDefault()
    const text = field.value.trim()
    if (!text) return
    field.value = ''
    field.oninput()
    if (!(await Meet.act('chat', { text })) && !field.value) {
      field.value = text
      field.oninput()
    }
    field.focus()
  }
  drawMoods()
  setChat(ui.chat)
  drawLists()
}
function setChat(open, focus = false) {
  ui.chat = open
  ui.tab = open ? 'chat' : 'people'
  $('#chatPane').hidden = !open
  app.dataset.chat = open ? '1' : '0'
  $('#chatToggle')?.setAttribute('aria-pressed', open)
  $$('[data-tab]').forEach((t) =>
    t.setAttribute('aria-selected', t.dataset.tab === ui.tab),
  )
  if (!open) return (ui.newFrom = null)
  if (Meet.session) {
    // 閉じている間に届いた分は「ここから新着」で区切り、どこから読むか迷わせない。
    const messages = Meet.session.messages
    const at = messages.findIndex((m) => m.id === ui.lastRead)
    const first = messages.slice(at + 1).find((m) => m.sender !== Meet.id)
    ui.newFrom = first && messages.indexOf(first) > 0 ? first.id : null
    drawChat()
  }
  markRead()
  placeChat()
  $('#messages').scrollTop = $('#messages').scrollHeight
  if (focus) $('#compose input').focus()
}
// スマートフォンでは、チャットをタブの下〜操作バーの上にはめ込む。
function placeChat() {
  const tabs = $('.tabs')
  const bar = $('.roomBar')
  if (!tabs || !bar) return
  app.style.setProperty('--chat-top', tabs.getBoundingClientRect().bottom + 'px')
  app.style.setProperty(
    '--chat-bottom',
    innerHeight - bar.getBoundingClientRect().top + 'px',
  )
}
addEventListener('resize', placeChat)
function drawPeople() {
  const members = Meet.session.members
  const me = Meet.self()
  const grid = $('#grid')
  if (!members.some((m) => m.id === ui.pinned)) ui.pinned = ''
  // 挙手の順番：サーバーは時刻を持たないので、この画面が見た順に並べる。
  ui.queue = ui.queue.filter((id) => members.some((m) => m.id === id && m.raised))
  members.forEach((m) => {
    if (m.raised && !ui.queue.includes(m.id)) ui.queue.push(m.id)
  })
  const existing = new Map(
    $$('.card', grid).map((el) => [el.dataset.member, el]),
  )
  members.forEach((m, index) => {
    const mood = moodOf(m)
    let el = existing.get(m.id)
    if (!el) {
      el = document.createElement('div')
      el.dataset.member = m.id
      el.innerHTML = `
        <video class="cameraSlot" muted playsinline hidden></video>
        <span class="face"></span>
        <span class="reaction" aria-hidden="true"></span>
        <span class="queueNo" hidden></span>
        <button type="button" class="pinBtn" data-pin="${m.id}">${icon('pin')}</button>
        <div class="cardMeta"><strong class="nm"></strong><span class="moodChip"><i></i><span></span></span></div>`
      grid.append(el)
    }
    existing.delete(m.id)
    el.style.order = m.id === ui.pinned ? -1 : index
    el.className =
      `card tone${tone(m.id)} mood-${mood}` +
      (m.id === Meet.id ? ' me' : '') +
      (m.raised ? ' raised' : '') +
      (m.id === ui.pinned ? ' pinned' : '')
    if (el.dataset.mood !== mood) {
      el.dataset.mood = mood
      $('.face', el).innerHTML = mascot(m.id, mood)
      $('.moodChip span', el).textContent = MOOD[mood].label
    }
    $('video', el).ariaLabel = m.name + ' のカメラ'
    $('.nm', el).textContent = m.name + (m.id === Meet.id ? '（自分）' : '')
    const no = ui.queue.indexOf(m.id)
    $('.queueNo', el).hidden = no < 0
    $('.queueNo', el).textContent = '✋ ' + (no + 1)
    if ((el.dataset.reaction || '') !== m.reaction) {
      el.dataset.reaction = m.reaction
      const r = $('.reaction', el)
      r.textContent = m.reaction
      r.classList.remove('go')
      if (m.reaction) {
        void r.offsetWidth
        r.classList.add('go')
      }
    }
    const pin = $('.pinBtn', el)
    pin.ariaLabel =
      m.id === ui.pinned ? m.name + ' の固定を解除' : m.name + ' を先頭に固定'
    pin.setAttribute('aria-pressed', m.id === ui.pinned)
  })
  existing.forEach((el) => el.remove())
  grid.classList.toggle('few', members.length <= 6) // 少人数のときはカードを大きくして余白を使う
  let invite = $('.inviteCard', grid)
  if (members.length === 1 && !invite) {
    invite = document.createElement('div')
    invite.className = 'inviteCard'
    invite.style.order = 99
    invite.innerHTML = `<strong>まだ誰もいません</strong><p>招待リンクを送りましょう。</p><button type="button" class="btn primary" id="gridInvite">${icon('link')}リンクをコピー<kbd>I</kbd></button>`
    grid.append(invite)
  } else if (members.length > 1 && invite) invite.remove()

  const queue = $('#queue')
  queue.hidden = !ui.queue.length
  if (ui.queue.length) {
    const mine = ui.queue.indexOf(Meet.id)
    queue.innerHTML =
      `<strong>✋ 挙手 ${ui.queue.length}</strong>` +
      ui.queue
        .map((id, i) => {
          const m = members.find((x) => x.id === id)
          return `<span class="${id === Meet.id ? 'self' : ''}"><b>${i + 1}</b>${esc(m.name)}</span>`
        })
        .join('') +
      (mine >= 0 ? `<em>あなたは ${mine + 1} 番目です</em>` : '')
  }
  $('#headCount').textContent = members.length + '人'
  $('#tabTotal').textContent = members.length
  $('#handBtn').setAttribute('aria-pressed', !!me?.raised)
  $('#handBtn span').textContent = me?.raised ? '手を下ろす' : '挙手'
  drawLists()
}
function markRead() {
  ui.lastRead = Meet.session?.messages.at(-1)?.id ?? null
  $$('[data-unread]').forEach((el) => (el.hidden = true))
}
function drawChat() {
  const messages = Meet.session.messages
  const log = $('#messages')
  const pinnedToEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 60
  const readAt = messages.findIndex((m) => m.id === ui.lastRead)
  let prev
  log.innerHTML = messages.length
    ? messages
        .map((msg) => {
          const joined =
            prev && prev.sender === msg.sender && msg.at - prev.at < 300000
          prev = msg
          const divider =
            msg.id === ui.newFrom
              ? '<p class="newLine"><span>ここから新着</span></p>'
              : ''
          return `${divider}<div class="msg${joined ? ' joined' : ''}${msg.sender === Meet.id ? ' mine' : ''}">${
            joined
              ? ''
              : `<span class="mini tone${tone(msg.sender)}">${mascot(msg.sender)}</span>`
          }<div>${
            joined
              ? ''
              : `<p><strong>${esc(msg.name)}</strong><time>${timeOf(msg.at)}</time></p>`
          }<span>${esc(msg.text)}</span></div></div>`
        })
        .join('')
    : '<p class="chatEmpty">まだメッセージはありません。<br>全員が退出するとチャットは消えます。</p>'
  if (pinnedToEnd || messages.at(-1)?.sender === Meet.id)
    log.scrollTop = log.scrollHeight
  if (ui.chat) return markRead()
  const count = messages
    .slice(readAt + 1)
    .filter((m) => m.sender !== Meet.id).length
  $$('[data-unread]').forEach((el) => {
    el.hidden = !count
    el.textContent = count > 9 ? '9+' : count
  })
}
function leaveMeeting() {
  const room = Meet.room
  Meet.leave(true)
  location.hash = ''
  if (room)
    toast(`「${room.name}」から退出しました`, {
      label: '再入室',
      run: () => (location.hash = room.id),
    })
}
function setMore(open) {
  if (!$('#moreMenu')) return
  $('#moreMenu').hidden = !open
  $('#moreBtn').setAttribute('aria-expanded', open)
}
document.addEventListener('click', (e) => {
  const b = e.target.closest('button')
  if (!e.target.closest('.more')) closeMenus()
  if (!e.target.closest('.roomTools')) setMore(false)
  if (!b) return
  if (b.dataset.mood && b.role === 'radio') return Meet.setMood(b.dataset.mood)
  if (b.id === 'homeCreate') return createRoom()
  if (b.id === 'homeJoin') return codeInput.focus()
  if (b.id === 'homeKeys') return showShortcuts()
  if (!Meet.code) return
  if (b.id === 'moreBtn') return setMore($('#moreMenu').hidden)
  if (b.id === 'handBtn')
    return Meet.act('hand', { raised: !Meet.self()?.raised })
  if (b.dataset.react) return Meet.act('react', { text: b.dataset.react })
  if (b.id === 'leave' || b.id === 'leaveTop') return leaveMeeting()
  if (b.id === 'inviteBtn' || b.id === 'gridInvite') return copyInvite(Meet.code)
  if (b.id === 'deleteMeeting')
    return setMore(false), confirmRemove(Meet.code, Meet.room.name)
  if (b.id === 'chatToggle') return setChat(!ui.chat, true)
  if (b.id === 'chatClose') return setChat(false)
  if (b.dataset.tab) return setChat(b.dataset.tab === 'chat')
  if (b.dataset.pin) {
    ui.pinned = ui.pinned === b.dataset.pin ? '' : b.dataset.pin
    drawPeople()
  }
})

// ショートカット：入力中は効かせない。修飾キーつきはブラウザに渡す。
document.addEventListener('keydown', (e) => {
  const typing = e.target.matches('input, textarea, select')
  if (e.key === 'Escape') {
    if (modal.open) return
    if (typing) return e.target.blur()
    closeMenus()
    return setMore(false)
  }
  if (typing || modal.open || e.metaKey || e.ctrlKey || e.altKey) return
  const key = e.key.toLowerCase()
  const run = {
    n: createRoom,
    j: () => codeInput.focus(),
    '/': () => $('#query').focus(),
    '?': showShortcuts,
  }[key]
  if (run) {
    e.preventDefault()
    return run()
  }
  if ('1234'.includes(key) && key)
    return Meet.setMood(MOODS[Number(key) - 1].key)
  if (!Meet.code) return
  if (key === 'h')
    return Meet.act('hand', { raised: !Meet.self()?.raised })
  if (key === 'i') return copyInvite(Meet.code)
  if (key === 'c') {
    e.preventDefault()
    setChat(true, true)
  }
})
setInterval(() => {
  const clock = $('#clock')
  if (clock && Meet.session) clock.textContent = elapsed(Meet.session.started)
}, 1000)

// ───────── 状態の反映と画面遷移 ─────────
Meet.on('rooms', drawLists)
Meet.on('recent', drawLists)
Meet.on('name', drawUser)
Meet.on('mood', drawMoods)
Meet.on('status', (off) => ($('#offline').hidden = !off))
Meet.on('error', (message) => toast(message))
Meet.on('joined', openMeeting)
let lastMembers = ''
let lastMessages = ''
Meet.on('session', (s) => {
  if (!$('#grid')) return
  $('#clock').textContent = elapsed(s.started)
  const members = JSON.stringify(s.members)
  const messages = JSON.stringify(s.messages)
  if (members !== lastMembers) drawPeople()
  if (messages !== lastMessages) drawChat()
  lastMembers = members
  lastMessages = messages
})
Meet.on('left', (reason) => {
  lastMembers = lastMessages = ''
  if (reason === 'missing') toast('会議は終了したか、削除されました。')
  if (location.hash) location.hash = ''
  else route()
})
async function enter(code) {
  try {
    await Meet.join(code)
  } catch (e) {
    location.hash = ''
    toast(
      e.status === 404
        ? '会議が見つかりません。コードまたは招待URLを確認してください。'
        : '入室できませんでした。通信状況を確認してください。',
    )
  }
}
function route() {
  const code = Meet.hashCode()
  if (modal.open) modal.close()
  if (Meet.code && Meet.code !== code) {
    Meet.leave(true)
    lastMembers = lastMessages = ''
  }
  if (!code) {
    drawHome()
    drawLists()
    return Meet.tick()
  }
  if (!CODE_PATTERN.test(code)) {
    location.hash = ''
    return toast('会議が見つかりません。コードまたは招待URLを確認してください。')
  }
  if (Meet.code !== code) {
    enter(code) // 入室前の確認は挟まない。名前と気分は左下でいつでも変えられる。
    Meet.tick() // 招待リンクから直接開いたときも、左の一覧をすぐ埋める。
  }
}
window.addEventListener('hashchange', route)
drawUser()
drawLists()
route()
