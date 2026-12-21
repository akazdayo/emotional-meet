'use strict'
// 案A「Stage」— 慣習に沿った没入型。
// 既存の会議ツールで身についた操作（下に操作、右にパネル、中央に人）をそのまま使えるようにし、
// そのうえで「気分」を操作バーの先頭に置いて、この製品らしさを一番押しやすい場所に出す。
$$('[data-icon]').forEach((el) => (el.innerHTML = icon(el.dataset.icon)))
const compact = matchMedia('(max-width: 760px)')
const views = ['lobby', 'green', 'meet']
function show(name) {
  views.forEach((v) => ($('#' + v).hidden = v !== name))
  document.body.dataset.view = name
  window.scrollTo(0, 0)
}

// ───────── 通知とダイアログ ─────────
function toast(message, action, ms = 4000) {
  const el = document.createElement('div')
  el.className = 'toast' + (action?.kind ? ' ' + action.kind : '')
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
  setTimeout(() => el.remove(), action ? 7000 : ms)
}
const modal = $('#modal')
function dialog({ title, body, submit, run, danger = false, cancel = true }) {
  $('#modalTitle').textContent = title
  $('#modalBody').innerHTML = body
  $('#modalWarn').textContent = ''
  $('#modalSubmit').textContent = submit
  $('#modalSubmit').classList.toggle('danger', danger)
  $('#modalCancel').hidden = !cancel
  modal.showModal()
  // 取り消せない操作は「キャンセル」に初期フォーカスを置き、Enter の連打で実行されないようにする。
  ;(danger ? $('#modalCancel') : $('#modalBody input, #modalSubmit')).focus()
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
function rename() {
  dialog({
    title: '表示名を変更',
    body: `<label for="nameIn">表示名</label><input id="nameIn" required maxlength="20" autocomplete="nickname" value="${esc(Meet.name)}">`,
    submit: '保存する',
    run() {
      Meet.setName($('#nameIn').value)
    },
  })
  $('#nameIn').select()
}

// ───────── ロビー ─────────
const miniAvatar = (m) =>
  `<span class="mini tone${tone(m.id)}" title="${esc(m.name)}・${MOOD[moodOf(m)].label}">${mascot(m.id, moodOf(m))}</span>`
function stack(members, max = 4) {
  return (
    `<span class="stack">` +
    members.slice(0, max).map(miniAvatar).join('') +
    (members.length > max
      ? `<span class="mini rest">+${members.length - max}</span>`
      : '') +
    `</span>`
  )
}
function drawMe() {
  $('#me .avatar').className = 'avatar tone' + tone(Meet.id)
  $('#me .avatar').innerHTML = mascot(Meet.id, Meet.mood)
  $('#me .meName').textContent = Meet.name
  $('#me').ariaLabel = Meet.name + ' の表示名を変更'
}
function drawRecent() {
  const listed = new Set(Meet.rooms.map((r) => r.id))
  const items = Meet.recent()
    .filter((r) => !listed.has(r.id))
    .slice(0, 3)
  $('#recent').innerHTML = items.length
    ? `<h2>最近の会議</h2><ul>${items
        .map(
          (r) =>
            `<li><button type="button" class="recentItem" data-code="${r.id}"><span class="art ${esc(r.icon)}">${art(esc(r.icon))}</span><span class="recentName">${esc(r.name)}</span><span class="recentGo">再入室${icon('arrow')}</span></button></li>`,
        )
        .join('')}</ul>`
    : ''
}
function drawRooms() {
  if ($('#roomList .menu:not([hidden])')) return // メニューを開いている間は描き直さない
  const q = $('#query').value.trim().toLowerCase()
  const matches = Meet.rooms.filter((r) =>
    (r.name + ' ' + r.description).toLowerCase().includes(q),
  )
  $('#count').textContent = matches.length
  $('#roomList').innerHTML =
    matches
      .map(
        (r) => `
    <li class="room" data-id="${r.id}">
      <span class="art ${esc(r.icon)}">${art(esc(r.icon))}</span>
      <div class="roomText"><h3>${esc(r.name)}</h3><p>${esc(r.description)}</p></div>
      <div class="who">${
        r.members.length
          ? stack(r.members) + `<span>${r.members.length}人が参加中</span>`
          : '<span class="nobody">まだ誰もいません</span>'
      }</div>
      <button type="button" class="btn tonal enter">入室${icon('arrow')}</button>
      <button type="button" class="iconBtn more" aria-label="${esc(r.name)} のメニュー" aria-expanded="false">${icon('dots')}</button>
      <div class="menu" hidden>
        <button type="button" class="copy">${icon('link')}招待リンクをコピー</button>
        <button type="button" class="danger remove">${icon('trash')}部屋を削除</button>
      </div>
    </li>`,
      )
      .join('') ||
    `<li class="empty">${
      !Meet.loaded
        ? '読み込んでいます…'
        : q
          ? `「${esc($('#query').value.trim())}」に一致する部屋はありません。`
          : '公開中の部屋はありません。「会議を作成」から始められます。'
    }</li>`
}
$('#query').oninput = drawRooms
$('#me').onclick = rename
$('#roomList').onclick = (e) => {
  const row = e.target.closest('.room')
  if (!row) return
  const code = row.dataset.id
  const room = Meet.rooms.find((r) => r.id === code)
  const b = e.target.closest('button')
  if (b?.matches('.more')) {
    const menu = $('.menu', row)
    const open = menu.hidden
    closeMenus()
    menu.hidden = !open
    b.ariaExpanded = String(open)
    e.stopPropagation()
    return
  }
  if (b?.matches('.copy')) return copyInvite(code)
  if (b?.matches('.remove')) return confirmRemove(code, room.name)
  // 行のどこを押しても入室できる（大きな的）。ボタンは「押せる」ことを示す目印。
  if (!e.target.closest('.menu')) location.hash = code
}
function closeMenus() {
  $$('#roomList .menu:not([hidden])').forEach((m) => {
    m.hidden = true
    m.previousElementSibling?.setAttribute('aria-expanded', 'false')
  })
}
$('#recent').onclick = (e) => {
  const b = e.target.closest('[data-code]')
  if (b) location.hash = b.dataset.code
}

// コード入力：モーダルを開かず、その場で貼り付けて Enter。
const codeInput = $('#code')
codeInput.oninput = () => {
  const ok = !!Meet.parseCode(codeInput.value)
  $('#codeForm button').disabled = !ok
  $('#codeForm').classList.toggle('ready', ok)
  $('#codeHint').textContent = ''
}
$('#codeForm').onsubmit = (e) => {
  e.preventDefault()
  const code = Meet.parseCode(codeInput.value)
  if (!code) {
    $('#codeHint').textContent =
      'コードは英数字8文字または12文字です。招待URLをそのまま貼り付けても参加できます。'
    return
  }
  codeInput.value = ''
  codeInput.oninput()
  location.hash = code
}
codeInput.onkeydown = (e) => {
  if (e.key === 'Enter' && !Meet.parseCode(codeInput.value)) {
    e.preventDefault()
    $('#codeForm').onsubmit(e)
  }
}

let skipGreen = ''
$('#create').onclick = () => {
  dialog({
    title: 'プライベート会議を作成',
    body: `
    <p class="note">公開一覧には表示されません。会議コードか招待URLを知っている人だけが参加できます。</p>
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
    <label class="check"><input type="checkbox" id="startNow" checked>作成後すぐに入室する</label>`,
    submit: '作成する',
    async run() {
      const name = $('#roomName').value.trim()
      if (!name) throw Error('部屋名を入力してください。')
      const created = await Meet.createRoom({
        name,
        description: $('#roomDesc').value.trim(),
        icon: $('input[name=icon]:checked').value,
      })
      if ($('#startNow').checked) {
        skipGreen = created.id // 作成者は今フォームを書き終えたばかり。入室前の確認を重ねない。
        location.hash = created.id
      } else return () => showInvite(created)
    },
  })
}
function showInvite(room) {
  dialog({
    title: '会議を作成しました',
    body: `
    <p class="note">再入室には会議コードか招待URLが必要です。このブラウザでは「最近の会議」からも入れます。</p>
    <label for="inviteCode">会議コード</label><input id="inviteCode" class="codeOut" readonly value="${prettyCode(room.id)}">
    <label for="inviteURL">招待URL</label><input id="inviteURL" readonly value="${esc(Meet.invitation(room.id))}">`,
    submit: '招待URLをコピー',
    cancel: false,
    async run() {
      if (await Meet.copy(Meet.invitation(room.id)))
        return () => toast('招待リンクをコピーしました')
      $('#inviteURL').select()
      throw Error('選択したURLをコピーしてください。')
    },
  })
  $$('#modalBody input').forEach((el) => (el.onclick = () => el.select()))
}

// ───────── 入室前（グリーンルーム） ─────────
let greenCode = ''
function knownRoom(code) {
  return (
    Meet.rooms.find((r) => r.id === code) ||
    Meet.recent().find((r) => r.id === code)
  )
}
function showGreen(code) {
  greenCode = code
  $('#green').innerHTML = `
  <header class="top">
    <button type="button" class="btn ghost" id="greenBack">${icon('back')}ロビーに戻る</button>
  </header>
  <main class="greenCard">
    <div class="preview">
      <div class="tile me tone${tone(Meet.id)}" id="previewTile">
        <div class="face"></div>
        <div class="caption"><img class="moodFace" alt=""><span class="nm"></span></div>
      </div>
      <p>ほかの参加者にはこう見えます</p>
    </div>
    <form id="greenForm" novalidate>
      <p class="eyebrow">参加の準備</p>
      <h1 id="greenTitle"></h1>
      <p id="greenSub" class="lead"></p>
      <label for="greenName">表示名</label>
      <input id="greenName" required maxlength="20" autocomplete="nickname" placeholder="名前を入力">
      <fieldset class="moodPick"><legend>いまの気分</legend>${MOODS.map(
        (m) =>
          `<label class="moodOpt" data-mood="${m.key}"><input type="radio" name="mood" value="${m.key}"><img src="/muse-${m.key}.svg" alt=""><span>${m.label}</span></label>`,
      ).join('')}</fieldset>
      <p id="greenWarn" role="alert"></p>
      <button class="btn primary lg" id="greenJoin">参加する${icon('arrow')}</button>
      <p class="deviceNote">${icon('mute')}音声・カメラは準備中です。チャット・気分・リアクションで参加できます。</p>
    </form>
  </main>`
  $('#greenName').value = Meet.named ? Meet.name : ''
  $(`#greenForm input[value=${Meet.mood}]`).checked = true
  drawGreenInfo()
  drawPreview()
  $('#greenName').oninput = drawPreview
  $('#greenForm').onchange = (e) => {
    if (e.target.name === 'mood') {
      Meet.setMood(e.target.value)
      drawPreview()
    }
  }
  $('#greenBack').onclick = () => (location.hash = '')
  $('#greenForm').onsubmit = async (e) => {
    e.preventDefault()
    try {
      Meet.setName($('#greenName').value)
    } catch (err) {
      $('#greenWarn').textContent = '表示名を入力してください。'
      return $('#greenName').focus()
    }
    $('#greenJoin').disabled = true
    await enter(code)
    if ($('#greenJoin')) $('#greenJoin').disabled = false
  }
  show('green')
  // 名前が決まっていれば「参加する」へ、まだなら名前欄へ。次に押すものへ直接フォーカスを運ぶ。
  ;(Meet.named ? $('#greenJoin') : $('#greenName')).focus()
}
function drawGreenInfo() {
  if (!$('#greenTitle')) return
  const room = knownRoom(greenCode)
  $('#greenTitle').textContent = room ? room.name : '会議に参加'
  const count = room?.members?.length
  $('#greenSub').innerHTML =
    (room?.members
      ? count
        ? stack(room.members) + `<span>${count}人が参加中</span>`
        : '<span>まだ誰もいません。最初の参加者になります。</span>'
      : '') +
    `<span class="codeChip static">${icon('lock')}${prettyCode(greenCode)}</span>`
}
function drawPreview() {
  const tile = $('#previewTile')
  if (!tile) return
  tile.className = `tile me tone${tone(Meet.id)} mood-${Meet.mood}`
  $('.face', tile).innerHTML = mascot(Meet.id, Meet.mood)
  $('.moodFace', tile).src = `/muse-${Meet.mood}.svg`
  $('.nm', tile).textContent = ($('#greenName').value.trim() || '名前') + '（自分）'
}
async function enter(code) {
  try {
    await Meet.join(code)
  } catch (e) {
    if (e.status === 404) return missing()
    toast('入室できませんでした。通信状況を確認してください。')
  }
}
function missing() {
  location.hash = ''
  toast('会議が見つかりません。コードまたは招待URLを確認してください。')
}

// ───────── 会議 ─────────
let ui = {}
function openMeeting(room) {
  ui = { panel: '', pinned: '', lastRead: null, announced: null, pop: '' }
  const owner = Meet.isOwner(room.id)
  $('#meet').dataset.id = room.id
  $('#meet').innerHTML = `
  <header class="meetTop">
    <div class="roomInfo">
      <span class="art ${esc(room.icon)}">${art(esc(room.icon))}</span>
      <div class="roomMeta">
        <h1>${esc(room.name)}</h1>
        <p><span id="clock" aria-label="経過時間">00:00</span>
          <button type="button" id="copyCode" class="codeChip" aria-label="招待リンクをコピー（会議コード ${prettyCode(room.id)}）">${prettyCode(room.id)}${icon('copy')}</button></p>
      </div>
    </div>
    <div class="meetTopRight">
      <button type="button" id="leaveTop" class="btn leaveBtn">${icon('exit')}退出</button>
      <button type="button" id="moreBtn" class="iconBtn" aria-label="その他の操作" aria-expanded="false">${icon('dots')}</button>
      <div id="moreMenu" class="menu" hidden>
        <button type="button" id="renameBtn">${icon('edit')}表示名を変更</button>
        ${owner ? `<button type="button" id="deleteMeeting" class="danger">${icon('trash')}会議を削除</button>` : ''}
      </div>
    </div>
  </header>
  <div class="stageWrap">
    <div id="tiles" class="tiles"></div>
    <div id="scrim" hidden></div>
    <aside id="panel" hidden aria-label="参加者とチャット">
      <div class="panelHead">
        <div class="tabs" role="tablist">
          <button type="button" role="tab" data-panel="roster">参加者 <b class="tabCount" id="tabTotal"></b></button>
          <button type="button" role="tab" data-panel="chat">チャット <b class="badge" data-unread hidden></b></button>
        </div>
        <button type="button" id="panelClose" class="iconBtn" aria-label="パネルを閉じる">${icon('x')}</button>
      </div>
      <div id="roster" class="panelBody"></div>
      <div id="chat" class="panelBody" hidden>
        <div id="messages" role="log" aria-live="polite"></div>
        <form id="compose"><input aria-label="メッセージ" placeholder="全員にメッセージ" maxlength="500" autocomplete="off" enterkeyhint="send"><button class="btn primary" aria-label="送信" disabled>${icon('send')}</button></form>
      </div>
    </aside>
  </div>
  <footer class="dock">
    <div class="dockLeft" title="音声通信・カメラ共有は未接続です">
      <button type="button" disabled aria-label="音声通信は未接続です">${icon('mute')}</button>
      <button type="button" id="camera" disabled aria-label="カメラ共有は未接続です">${icon('cameraOff')}</button>
      <span>音声・カメラは準備中</span>
    </div>
    <div class="dockMid">
      <div class="popWrap">
        <button type="button" id="moodBtn" class="ctl" aria-haspopup="true" aria-expanded="false"><img id="moodFace" src="/muse-normal.svg" alt=""><span>気分・<b id="moodLabel">普通</b></span></button>
        <div id="moodPop" class="pop" role="group" aria-label="気分を選ぶ" hidden>${MOODS.map(
          (m) =>
            `<button type="button" data-mood="${m.key}" aria-pressed="false"><img src="/muse-${m.key}.svg" alt=""><span>${m.label}</span></button>`,
        ).join('')}</div>
      </div>
      <div class="popWrap">
        <button type="button" id="reactBtn" class="ctl" aria-haspopup="true" aria-expanded="false">${icon('smile')}<span>リアクション</span></button>
        <div id="reactPop" class="pop emoji" role="group" aria-label="リアクションを送る" hidden>${REACTIONS.map((x) => `<button type="button" data-react="${x}" aria-label="${x} を送る">${x}</button>`).join('')}</div>
      </div>
      <button type="button" id="handBtn" class="ctl" aria-pressed="false">${icon('hand')}<span>挙手</span></button>
      <span class="divider" aria-hidden="true"></span>
      <button type="button" id="leave" class="ctl leaveBtn">${icon('exit')}<span>退出</span></button>
    </div>
    <div class="dockRight">
      <button type="button" id="inviteBtn" class="ctl quiet">${icon('link')}<span>招待</span></button>
      <button type="button" class="ctl quiet" data-panel="roster" aria-pressed="false">${icon('users')}<span>参加者</span><b class="count" id="total"></b></button>
      <button type="button" class="ctl quiet" data-panel="chat" aria-pressed="false">${icon('chat')}<span>チャット</span><b class="badge" data-unread hidden></b></button>
    </div>
  </footer>`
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
  new ResizeObserver(layout).observe($('#tiles'))
  show('meet')
}
function setPanel(next) {
  ui.panel = next
  document.body.dataset.panel = next || ''
  // チャットを開いたら、その予告だった通知は役目を終える。
  if (next === 'chat') $$('.chatToast').forEach((el) => el.remove())
  $('#panel').hidden = $('#scrim').hidden = !next
  $('#chat').hidden = next !== 'chat'
  $('#roster').hidden = next !== 'roster'
  $$('[data-panel]').forEach((el) => {
    const on = el.dataset.panel === next
    el.setAttribute(el.role === 'tab' ? 'aria-selected' : 'aria-pressed', on)
  })
  if (next === 'chat') {
    markRead()
    $('#messages').scrollTop = $('#messages').scrollHeight
    if (!compact.matches) $('#compose input').focus()
  }
  layout()
}
function setPop(name) {
  ui.pop = ui.pop === name ? '' : name
  for (const key of ['mood', 'react']) {
    $('#' + key + 'Pop').hidden = ui.pop !== key
    $('#' + key + 'Btn').setAttribute('aria-expanded', ui.pop === key)
  }
  $('#moreMenu').hidden = ui.pop !== 'more'
  $('#moreBtn').setAttribute('aria-expanded', ui.pop === 'more')
  if (ui.pop === 'mood') $(`#moodPop [aria-pressed=true]`)?.focus()
}

// タイルは「全員が欠けずに一番大きく映る」列数を毎回計算する。スクロールで誰かを隠さない。
function layout() {
  const box = $('#tiles')
  if (!box) return
  if (ui.pinned) {
    box.style.setProperty('--others', Math.max(1, box.children.length - 1))
    box.style.setProperty('--stage-h', box.clientHeight + 'px')
    return
  }
  const n = box.children.length
  const gap = 12
  const W = box.clientWidth
  const H = box.clientHeight
  let best = { score: 0, cols: 1, rows: n }
  for (let cols = 1; cols <= n; cols++) {
    const rows = Math.ceil(n / cols)
    const w = (W - gap * (cols - 1)) / cols
    const h = (H - gap * (rows - 1)) / rows
    const score = Math.min(w, h * 1.5)
    if (score > best.score) best = { score, cols, rows }
  }
  box.style.setProperty('--cols', best.cols)
  box.style.setProperty('--rows', best.rows)
}
function drawPeople() {
  const members = Meet.session.members
  const me = Meet.self()
  const box = $('#tiles')
  if (!members.some((m) => m.id === ui.pinned)) ui.pinned = ''
  box.classList.toggle('spot', !!ui.pinned)
  const existing = new Map(
    $$('.tile[data-member]', box).map((el) => [el.dataset.member, el]),
  )
  members.forEach((m, index) => {
    const mood = moodOf(m)
    let tile = existing.get(m.id)
    if (!tile) {
      tile = document.createElement('div')
      tile.dataset.member = m.id
      // カメラ枠は現行と同じ契約（.cameraSlot を表示するとアバターが隠れる）を保つ。
      tile.innerHTML = `
        <video class="cameraSlot" muted playsinline hidden></video>
        <div class="face"></div>
        <div class="reaction" aria-hidden="true"></div>
        <span class="handBadge" hidden>✋<span>挙手中</span></span>
        <button type="button" class="pinBtn" data-pin="${m.id}">${icon('pin')}</button>
        <div class="caption"><img class="moodFace" alt=""><span class="nm"></span><span class="moodText"></span></div>`
      box.append(tile)
    }
    existing.delete(m.id)
    tile.style.order = index
    tile.className =
      `tile tone${tone(m.id)} mood-${mood}` +
      (m.id === Meet.id ? ' me' : '') +
      (m.raised ? ' raised' : '') +
      (m.id === ui.pinned ? ' pinned' : '')
    if (tile.dataset.mood !== mood) {
      tile.dataset.mood = mood
      $('.face', tile).innerHTML = mascot(m.id, mood)
      $('.moodFace', tile).src = `/muse-${mood}.svg`
      $('.moodFace', tile).alt = MOOD[mood].label
      $('.moodText', tile).textContent = mood === 'normal' ? '' : MOOD[mood].label
    }
    $('video', tile).ariaLabel = m.name + ' のカメラ'
    $('.nm', tile).textContent = m.name + (m.id === Meet.id ? '（自分）' : '')
    $('.handBadge', tile).hidden = !m.raised
    if ((tile.dataset.reaction || '') !== m.reaction) {
      tile.dataset.reaction = m.reaction
      const r = $('.reaction', tile)
      r.textContent = m.reaction
      r.classList.remove('go')
      if (m.reaction) {
        void r.offsetWidth
        r.classList.add('go')
      }
    }
    const pin = $('.pinBtn', tile)
    pin.ariaLabel =
      m.id === ui.pinned ? m.name + ' の固定を解除' : m.name + ' を画面に固定'
    pin.setAttribute('aria-pressed', m.id === ui.pinned)
  })
  existing.forEach((tile) => tile.remove())
  // ひとりの間は、空いた席に「次にすること」を置く。
  let invite = $('.inviteTile', box)
  if (members.length === 1 && !invite) {
    invite = document.createElement('div')
    invite.className = 'tile inviteTile'
    invite.style.order = 99
    invite.innerHTML = `<img src="/muse-happy.svg" alt=""><strong>まだ誰もいません</strong><p>招待リンクを送って、仲間を呼びましょう。</p><button type="button" class="btn primary" id="inviteTileBtn">${icon('link')}招待リンクをコピー</button>`
    box.append(invite)
  } else if (members.length > 1 && invite) invite.remove()

  $('#total').textContent = $('#tabTotal').textContent = members.length
  const mood = me ? moodOf(me) : Meet.mood
  $('#moodFace').src = `/muse-${mood}.svg`
  $('#moodLabel').textContent = MOOD[mood].label
  $('#moodBtn').dataset.mood = mood
  $$('#moodPop button').forEach((b) =>
    b.setAttribute('aria-pressed', b.dataset.mood === mood),
  )
  $('#handBtn').setAttribute('aria-pressed', !!me?.raised)
  $('#handBtn span').textContent = me?.raised ? '手を下ろす' : '挙手'
  drawRoster(members)
  layout()
}
function drawRoster(members) {
  // 挙手している人を上に集める。進行役が「次に誰を指すか」を一覧の先頭で判断できる。
  const sorted = [...members].sort((a, b) => b.raised - a.raised)
  $('#roster').innerHTML =
    `<ul class="members">${sorted
      .map((m) => {
        const mood = moodOf(m)
        return `<li class="member${m.raised ? ' raised' : ''}">
          <span class="mini tone${tone(m.id)}">${mascot(m.id, mood)}</span>
          <span class="memberName">${esc(m.name)}${m.id === Meet.id ? '<small>自分</small>' : ''}</span>
          ${m.reaction ? `<span class="memberReaction">${esc(m.reaction)}</span>` : ''}
          ${m.raised ? '<span class="chip hand">✋ 挙手中</span>' : ''}
          <span class="chip mood-${mood}"><img src="/muse-${mood}.svg" alt="">${MOOD[mood].label}</span>
        </li>`
      })
      .join('')}</ul>
    <div class="inviteBox">
      <h3>仲間を招待</h3>
      <p class="codeOut">${prettyCode(Meet.code)}</p>
      <button type="button" class="btn tonal" id="rosterInvite">${icon('link')}招待リンクをコピー</button>
      <p class="deviceNote">${icon('mute')}音声・カメラは準備中です。</p>
    </div>`
}
const unreadOf = (messages) => {
  const at = messages.findIndex((m) => m.id === ui.lastRead)
  return messages.slice(at + 1).filter((m) => m.sender !== Meet.id).length
}
function markRead() {
  ui.lastRead = Meet.session?.messages.at(-1)?.id ?? null
  $$('[data-unread]').forEach((el) => (el.hidden = true))
}
function drawChat() {
  const messages = Meet.session.messages
  const log = $('#messages')
  const pinnedToEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 60
  let prev
  log.innerHTML = messages.length
    ? messages
        .map((msg) => {
          // 同じ人の連続した発言は名前を繰り返さない（読む量を減らす）。
          const joined =
            prev && prev.sender === msg.sender && msg.at - prev.at < 300000
          prev = msg
          return `<div class="message${msg.sender === Meet.id ? ' mine' : ''}${joined ? ' joined' : ''}">${
            joined
              ? ''
              : `<p><strong>${esc(msg.name)}</strong><time>${timeOf(msg.at)}</time></p>`
          }<span>${esc(msg.text)}</span></div>`
        })
        .join('')
    : '<p class="chatEmpty">まだメッセージはありません。<br>全員が退出するとチャットは消えます。</p>'
  if (pinnedToEnd || messages.at(-1)?.sender === Meet.id)
    log.scrollTop = log.scrollHeight
  const latest = messages.at(-1)
  if (ui.panel === 'chat') return markRead()
  const count = unreadOf(messages)
  $$('[data-unread]').forEach((el) => {
    el.hidden = !count
    el.textContent = count > 9 ? '9+' : count
  })
  // パネルを閉じていても、新着は内容つきで知らせる。開くかどうかを読んでから決められる。
  if (ui.announced === null) ui.announced = latest?.id ?? ''
  else if (latest && latest.id !== ui.announced) {
    ui.announced = latest.id
    if (latest.sender !== Meet.id)
      toast(`${latest.name}：${latest.text}`, {
        label: '開く',
        kind: 'chatToast',
        run: () => setPanel('chat'),
      })
  }
}
function leaveMeeting() {
  const room = Meet.room
  Meet.leave(true)
  location.hash = ''
  // 確認ダイアログで止めず、すぐ退出させて「戻れる」ようにする（誤操作は取り消しで救う）。
  if (room)
    toast(`「${room.name}」から退出しました`, {
      label: '再入室',
      run() {
        skipGreen = room.id
        location.hash = room.id
      },
    })
}
$('#meet').addEventListener('click', (e) => {
  const b = e.target.closest('button')
  if (!e.target.closest('.popWrap, .meetTopRight')) ui.pop && setPop(ui.pop)
  if (e.target.id === 'scrim') return setPanel('')
  if (!b) return
  if (b.id === 'moodBtn') return setPop('mood')
  if (b.id === 'reactBtn') return setPop('react')
  if (b.id === 'moreBtn') return setPop('more')
  if (b.dataset.mood) {
    Meet.setMood(b.dataset.mood)
    setPop('mood')
    return $('#moodBtn').focus()
  }
  if (b.dataset.react) return Meet.act('react', { text: b.dataset.react }) // 続けて送れるよう開いたまま
  if (b.id === 'handBtn')
    return Meet.act('hand', { raised: !Meet.self()?.raised })
  if (b.id === 'leave' || b.id === 'leaveTop') return leaveMeeting()
  if (['inviteBtn', 'copyCode', 'rosterInvite', 'inviteTileBtn'].includes(b.id))
    return copyInvite(Meet.code)
  if (b.id === 'renameBtn') return setPop('more'), rename()
  if (b.id === 'deleteMeeting')
    return setPop('more'), confirmRemove(Meet.code, Meet.room.name)
  if (b.id === 'panelClose') return setPanel('')
  if (b.dataset.panel)
    return setPanel(
      b.closest('.dock') && ui.panel === b.dataset.panel ? '' : b.dataset.panel,
    )
  if (b.dataset.pin) {
    ui.pinned = ui.pinned === b.dataset.pin ? '' : b.dataset.pin
    drawPeople()
  }
})
document.addEventListener('click', (e) => {
  if (!e.target.closest('.more')) closeMenus()
})
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || modal.open) return
  if (document.body.dataset.view !== 'meet') return closeMenus()
  if (ui.pop) setPop(ui.pop)
  else if (ui.panel) setPanel('')
})
setInterval(() => {
  const clock = $('#clock')
  if (clock && Meet.session) clock.textContent = elapsed(Meet.session.started)
}, 1000)

// ───────── 状態の反映と画面遷移 ─────────
Meet.on('rooms', () => {
  drawRooms()
  drawRecent()
  drawGreenInfo()
})
Meet.on('recent', drawRecent)
Meet.on('name', drawMe)
Meet.on('mood', drawMe)
Meet.on('status', (off) => ($('#offline').hidden = !off))
Meet.on('error', (message) => toast(message))
Meet.on('joined', openMeeting)
let lastMembers = ''
let lastMessages = ''
Meet.on('session', (s) => {
  if (!$('#tiles')) return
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
function route() {
  const code = Meet.hashCode()
  if (modal.open) modal.close()
  if (Meet.code && Meet.code !== code) {
    Meet.leave(true)
    lastMembers = lastMessages = ''
  }
  if (!code) {
    $('#meet').innerHTML = ''
    show('lobby')
    return Meet.tick()
  }
  if (!CODE_PATTERN.test(code)) return missing()
  if (Meet.code === code) return show('meet')
  if (skipGreen === code) {
    skipGreen = ''
    return enter(code)
  }
  showGreen(code)
}
window.addEventListener('hashchange', route)
drawMe()
drawRooms()
drawRecent()
route()
