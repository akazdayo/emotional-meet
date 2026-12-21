'use strict'
// 案B「Circle」— 感情が主役。
// 映像のない音声会議に四角いタイルは要らない。参加者を輪に座らせ、中央に「いまの空気」を置く。
// 気分は一覧から選ばせず、4つの顔を常に下端へ出しておく（ワンタップ・親指の届く位置）。
$$('[data-icon]').forEach((el) => (el.innerHTML = icon(el.dataset.icon)))
const compact = matchMedia('(max-width: 760px)')
function show(name) {
  $('#lobby').hidden = name !== 'lobby'
  $('#meet').hidden = name !== 'meet'
  document.body.dataset.view = name
  window.scrollTo(0, 0)
}

// 部屋の空気：いちばん多い気分。同数なら「普通」以外を優先して、変化のほうを見せる。
const AIR = {
  normal: 'おだやか',
  happy: 'たのしい',
  angry: 'ぴりぴり',
  sad: 'しんみり',
}
function airOf(members) {
  const counts = { happy: 0, sad: 0, angry: 0, normal: 0 }
  members.forEach((m) => counts[moodOf(m)]++)
  const mood = Object.keys(counts).reduce((a, b) =>
    counts[b] > counts[a] ? b : a,
  )
  return { mood, counts }
}
function setAir(mood) {
  document.body.dataset.air = mood
}

// ───────── 通知とシート ─────────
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
  setTimeout(() => el.remove(), action ? 7000 : 3500)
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
// 名前は一度だけ聞く。then を渡すと、保存後にそのまま続きを実行する（入室の途中で聞いた場合）。
function askName(then) {
  dialog({
    title: then ? 'はじめまして！' : '表示名を変更',
    body: `${then ? '<p>輪に入る前に、呼び名を教えてください。</p>' : ''}<label for="nameIn">表示名</label><input id="nameIn" required maxlength="20" autocomplete="nickname" placeholder="名前を入力" value="${Meet.named ? esc(Meet.name) : ''}">`,
    submit: then ? 'この名前で入る' : '保存する',
    run() {
      Meet.setName($('#nameIn').value)
      return then
    },
  })
  $('#nameIn').select()
}

// ───────── ロビー ─────────
const moodButtons = () =>
  MOODS.map(
    (m) =>
      `<button type="button" role="radio" data-mood="${m.key}" aria-checked="false"><img src="/muse-${m.key}.svg" alt=""><span>${m.label}</span></button>`,
  ).join('')
function drawMoods() {
  $$('[data-mood][role=radio]').forEach((b) =>
    b.setAttribute('aria-checked', b.dataset.mood === Meet.mood),
  )
}
function drawMe() {
  $('#me .selfFace').className = 'selfFace tone' + tone(Meet.id) + ' mood-' + Meet.mood
  $('#me .selfFace').innerHTML = mascot(Meet.id, Meet.mood)
  $('#selfName').textContent = Meet.named ? Meet.name + ' さん' : '名前を決める'
  $('#me').ariaLabel = '表示名を変更（現在：' + Meet.name + '）'
  drawMoods()
  if (document.body.dataset.view !== 'meet') setAir(Meet.mood)
}
const miniAvatar = (m) =>
  `<span class="mini tone${tone(m.id)} mood-${moodOf(m)}" title="${esc(m.name)}・${MOOD[moodOf(m)].label}">${mascot(m.id, moodOf(m))}</span>`
function stack(members, max = 5) {
  return (
    `<span class="stack">` +
    members.slice(0, max).map(miniAvatar).join('') +
    (members.length > max
      ? `<span class="mini rest">+${members.length - max}</span>`
      : '') +
    `</span>`
  )
}
function drawRooms() {
  if ($('#roomList .menu:not([hidden])')) return
  const q = $('#query').value.trim().toLowerCase()
  const matches = Meet.rooms.filter((r) =>
    (r.name + ' ' + r.description).toLowerCase().includes(q),
  )
  $('#count').textContent = matches.length
  $('#roomList').innerHTML =
    matches
      .map((r) => {
        const air = airOf(r.members).mood
        return `
    <article class="card${r.members.length ? ' air-' + air : ''}" data-id="${r.id}">
      <button type="button" class="cardMain" aria-label="${esc(r.name)} に入る（${r.members.length}人）">
        <span class="art ${esc(r.icon)}">${art(esc(r.icon))}</span>
        <span class="cardText"><strong>${esc(r.name)}</strong><span>${esc(r.description)}</span></span>
        <span class="cardFoot">${
          r.members.length
            ? stack(r.members) +
              `<span class="airTag"><i></i>${AIR[air]}・${r.members.length}人</span>`
            : '<span class="quiet">しずか・まだ誰もいません</span>'
        }<span class="enterPill">入る${icon('arrow')}</span></span>
      </button>
      <button type="button" class="iconBtn more" aria-label="${esc(r.name)} のメニュー" aria-expanded="false">${icon('dots')}</button>
      <div class="menu" hidden>
        <button type="button" class="copy">${icon('link')}招待リンクをコピー</button>
        <button type="button" class="danger remove">${icon('trash')}部屋を削除</button>
      </div>
    </article>`
      })
      .join('') ||
    `<p class="empty">${
      !Meet.loaded
        ? '読み込んでいます…'
        : q
          ? `「${esc($('#query').value.trim())}」に一致する部屋はありません。`
          : 'ひらいている部屋はありません。下の「会議を作成」から始められます。'
    }</p>`
}
function drawRecent() {
  const listed = new Set(Meet.rooms.map((r) => r.id))
  const items = Meet.recent()
    .filter((r) => !listed.has(r.id))
    .slice(0, 4)
  $('#recent').innerHTML = items.length
    ? `<div class="secHead"><h2>最近の会議</h2></div><div class="chips">${items
        .map(
          (r) =>
            `<button type="button" class="recentChip" data-code="${r.id}"><span class="art ${esc(r.icon)}">${art(esc(r.icon))}</span><span>${esc(r.name)}</span>${icon('arrow')}</button>`,
        )
        .join('')}</div>`
    : ''
}
$('#lobbyMoods').innerHTML = moodButtons()
$('#query').oninput = drawRooms
$('#me').onclick = () => askName()
function closeMenus() {
  $$('#roomList .menu:not([hidden])').forEach((m) => {
    m.hidden = true
    m.previousElementSibling?.setAttribute('aria-expanded', 'false')
  })
}
$('#roomList').onclick = (e) => {
  const card = e.target.closest('.card')
  const b = e.target.closest('button')
  if (!card || !b) return
  const code = card.dataset.id
  if (b.matches('.more')) {
    const menu = $('.menu', card)
    const open = menu.hidden
    closeMenus()
    menu.hidden = !open
    b.ariaExpanded = String(open)
    return e.stopPropagation()
  }
  if (b.matches('.copy')) return copyInvite(code)
  if (b.matches('.remove'))
    return confirmRemove(code, Meet.rooms.find((r) => r.id === code).name)
  location.hash = code
}
$('#recent').onclick = (e) => {
  const b = e.target.closest('[data-code]')
  if (b) location.hash = b.dataset.code
}
$('#create').onclick = () => {
  dialog({
    title: '会議を作成',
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
    <p class="fine">${icon('lock')}一覧には表示されません。会議コードか招待URLを知っている人だけが参加できます。</p>`,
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
      else return () => showInvite(created)
    },
  })
}
function showInvite(room) {
  dialog({
    title: '会議を作成しました',
    body: `
    <p>再入室には会議コードか招待URLが必要です。このブラウザでは「最近の会議」からも入れます。</p>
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
$('#join').onclick = () => {
  dialog({
    title: 'コードで参加',
    body: `<label for="codeIn">会議コードまたは招待URL</label><input id="codeIn" required maxlength="512" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="貼り付けてください">`,
    submit: '入室する',
    run() {
      const code = Meet.parseCode($('#codeIn').value)
      if (!code)
        throw Error(
          'コードは英数字8文字または12文字です。招待URLをそのまま貼り付けても参加できます。',
        )
      location.hash = code
    },
  })
}

// ───────── 会議 ─────────
let ui = {}
function openMeeting(room) {
  ui = { side: '', pinned: '', lastRead: null, spoken: null, reacting: 0 }
  const owner = Meet.isOwner(room.id)
  $('#meet').innerHTML = `
  <header class="meetTop">
    <button type="button" id="leave" class="leaveBtn">${icon('exit')}<span>退出</span></button>
    <div class="roomInfo">
      <span class="art ${esc(room.icon)}">${art(esc(room.icon))}</span>
      <div><h1>${esc(room.name)}</h1><p><span id="clock">00:00</span>・<span id="headCount"></span></p></div>
    </div>
    <div class="meetTopRight">
      <button type="button" id="inviteBtn" class="btn soft">${icon('link')}<span>招待</span></button>
      <button type="button" id="moreBtn" class="iconBtn" aria-label="その他の操作" aria-expanded="false">${icon('dots')}</button>
      <div id="moreMenu" class="menu" hidden>
        <button type="button" id="renameBtn">${icon('edit')}表示名を変更</button>
        ${owner ? `<button type="button" id="deleteMeeting" class="danger">${icon('trash')}会議を削除</button>` : ''}
        <p class="menuNote">${icon('mute')}音声・カメラは準備中です</p>
        <button type="button" id="camera" disabled hidden aria-label="カメラ共有は未接続です"></button>
      </div>
    </div>
  </header>
  <div class="floor">
    <div id="circle">
      <div id="hearth" class="hearth"></div>
    </div>
    <div id="scrim" hidden></div>
    <aside id="side" hidden>
      <span class="grab" aria-hidden="true"></span>
      <div class="sideHead"><h2 id="sideTitle"></h2><button type="button" id="sideClose" class="iconBtn" aria-label="閉じる">${icon('x')}</button></div>
      <div id="roster" class="sideBody"></div>
      <div id="chat" class="sideBody" hidden>
        <div id="messages" role="log" aria-live="polite"></div>
        <form id="compose"><input aria-label="メッセージ" placeholder="みんなにメッセージ" maxlength="500" autocomplete="off" enterkeyhint="send"><button class="btn primary" aria-label="送信" disabled>${icon('send')}</button></form>
      </div>
    </aside>
  </div>
  <footer class="island">
    <div class="moods" id="meetMoods" role="radiogroup" aria-label="いまの気分">${moodButtons()}</div>
    <div class="acts" id="acts">
      <button type="button" id="handBtn" class="act" aria-pressed="false">${icon('hand')}<span>挙手</span></button>
      <button type="button" id="reactBtn" class="act" aria-expanded="false">${icon('smile')}<span>リアクション</span></button>
      <button type="button" class="act" data-side="chat" aria-pressed="false">${icon('chat')}<span>チャット</span><b class="badge" id="unread" hidden></b></button>
      <button type="button" class="act" data-side="roster" aria-pressed="false">${icon('users')}<span>参加者</span><b class="count" id="total"></b></button>
    </div>
    <div class="reacts" id="reacts" role="group" aria-label="リアクションを送る" hidden>
      ${REACTIONS.map((x) => `<button type="button" data-react="${x}" aria-label="${x} を送る">${x}</button>`).join('')}
      <button type="button" id="reactClose" class="iconBtn" aria-label="リアクションを閉じる">${icon('x')}</button>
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
  new ResizeObserver(seat).observe($('#circle'))
  drawMoods()
  show('meet')
}
function setSide(next) {
  ui.side = next
  $('#side').hidden = $('#scrim').hidden = !next
  $('#chat').hidden = next !== 'chat'
  $('#roster').hidden = next !== 'roster'
  $('#sideTitle').textContent = next === 'chat' ? 'チャット' : '参加者'
  $$('[data-side]').forEach((el) =>
    el.setAttribute('aria-pressed', el.dataset.side === next),
  )
  if (next === 'chat') {
    markRead()
    $('#messages').scrollTop = $('#messages').scrollHeight
    if (!compact.matches) $('#compose input').focus()
  }
  seat()
}
// リアクションは操作列と同じ場所で開く。親指を動かさずに選べて、数秒でもとに戻る。
function setReacting(on) {
  clearTimeout(ui.reacting)
  $('#reacts').hidden = !on
  $('#acts').hidden = on
  $('#reactBtn').setAttribute('aria-expanded', on)
  if (on) {
    ui.reacting = setTimeout(() => setReacting(false), 5000)
    $('#reacts button').focus()
  }
}

// 輪の配置：自分はいつも手前（下）。足元の気分ボタンと自分のアバターが縦に並ぶ。
function seat() {
  const box = $('#circle')
  if (!box) return
  const seats = $$('.seat', box).sort(
    (a, b) => Number(a.dataset.order) - Number(b.dataset.order),
  )
  const n = seats.length
  const W = box.clientWidth
  const H = box.clientHeight
  const short = Math.min(W, H)
  const ratio = n <= 2 ? 0.27 : n <= 4 ? 0.23 : n <= 6 ? 0.2 : n <= 9 ? 0.165 : 0.13
  const s = Math.round(Math.max(48, Math.min(152, short * ratio)))
  const label = 30
  const ry = Math.max(40, H / 2 - s / 2 - label)
  const rx = Math.max(40, Math.min(W / 2 - s / 2 - 16, ry * 1.9))
  const cy = H / 2 - label / 2
  seats.forEach((el, i) => {
    const a = Math.PI / 2 + (2 * Math.PI * i) / Math.max(n, 1)
    const x = W / 2 + rx * Math.cos(a)
    const y = cy + ry * Math.sin(a)
    el.style.setProperty('--s', s + 'px')
    el.style.transform = `translate(${Math.round(x - s / 2)}px, ${Math.round(y - s / 2)}px)`
    // 吹き出しは輪の内側へ向ける（画面端で切れない）。
    el.classList.toggle('lower', y > cy + 1)
    el.classList.toggle('right', x > W / 2 + 1)
    el.classList.toggle('left', x < W / 2 - 1)
    // 真上の席は横へ出す（下に出すと中央の「空気」に重なる）。自分の席も CSS で同じ扱い。
    el.classList.toggle('north', Math.abs(x - W / 2) <= 1 && y < cy)
  })
  box.style.setProperty('--side-w', Math.max(110, W / 2 - s / 2 - 28) + 'px')
  const hearth = Math.round(
    Math.max(96, Math.min(280, 2 * Math.min(rx, ry) - s - 36)),
  )
  box.style.setProperty('--hearth', hearth + 'px')
  // 縦に使える高さ（真上の席の名札から自分の席まで）。注目中の顔の大きさを決める。
  box.style.setProperty('--hearth-h', Math.round(2 * ry - s - 2 * label - 4) + 'px')
  box.style.setProperty('--cy', cy + 'px')
}
function drawPeople() {
  const members = Meet.session.members
  const me = Meet.self()
  const box = $('#circle')
  if (!members.some((m) => m.id === ui.pinned)) ui.pinned = ''
  const existing = new Map(
    $$('.seat', box).map((el) => [el.dataset.member, el]),
  )
  // 自分を起点に、サーバーの並び順で時計回り。人が増減しても自分の位置は動かない。
  const mine = members.findIndex((m) => m.id === Meet.id)
  const ordered = members
    .slice(Math.max(mine, 0))
    .concat(members.slice(0, Math.max(mine, 0)))
  ordered.forEach((m, index) => {
    const mood = moodOf(m)
    let el = existing.get(m.id)
    if (!el) {
      el = document.createElement('div')
      el.dataset.member = m.id
      el.innerHTML = `
        <button type="button" class="avatar" data-pin="${m.id}">
          <video class="cameraSlot" muted playsinline hidden></video>
          <span class="face"></span>
        </button>
        <span class="hand" hidden>✋</span>
        <span class="reaction" aria-hidden="true"></span>
        <p class="bubble" hidden></p>
        <span class="name"></span>`
      box.append(el)
    }
    existing.delete(m.id)
    el.dataset.order = index
    el.className =
      `seat tone${tone(m.id)} mood-${mood}` +
      (m.id === Meet.id ? ' me' : '') +
      (m.raised ? ' raised' : '') +
      (m.id === ui.pinned ? ' pinned' : '')
    if (el.dataset.mood !== mood) {
      el.dataset.mood = mood
      $('.face', el).innerHTML = mascot(m.id, mood)
    }
    $('video', el).ariaLabel = m.name + ' のカメラ'
    $('.avatar', el).ariaLabel =
      `${m.name}（${MOOD[mood].label}${m.raised ? '・挙手中' : ''}）` +
      (m.id === ui.pinned ? 'の注目を解除' : 'に注目する')
    $('.avatar', el).setAttribute('aria-pressed', m.id === ui.pinned)
    $('.name', el).textContent = m.id === Meet.id ? m.name + '（自分）' : m.name
    $('.hand', el).hidden = !m.raised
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
  })
  existing.forEach((el) => el.remove())
  $('#total').textContent = members.length
  $('#headCount').textContent = members.length + '人'
  drawMoods()
  $('#handBtn').setAttribute('aria-pressed', !!me?.raised)
  $('#handBtn span').textContent = me?.raised ? '手を下ろす' : '挙手'
  drawHearth(members)
  drawRoster(members)
  seat()
}
// 中央の焚き火：部屋全体の「いまの空気」。誰か一人ではなく、場の状態を先に読めるようにする。
function drawHearth(members) {
  const hearth = $('#hearth')
  const { mood, counts } = airOf(members)
  setAir(mood)
  const pinned = members.find((m) => m.id === ui.pinned)
  if (pinned) {
    const pm = moodOf(pinned)
    hearth.className = 'hearth spot'
    hearth.innerHTML = `
      <span class="spotFace tone${tone(pinned.id)} mood-${pm}">${mascot(pinned.id, pm)}</span>
      <strong>${esc(pinned.name)}</strong>
      <span class="airTag mood-${pm}"><i></i>${MOOD[pm].label}${pinned.raised ? '・挙手中' : ''}</span>
      <button type="button" class="btn soft sm" id="unpin">注目を解除</button>`
    return
  }
  if (members.length < 2) {
    hearth.className = 'hearth alone'
    hearth.innerHTML = `
      <img src="/muse-happy.svg" alt="">
      <strong>まだ誰もいません</strong>
      <p>招待リンクを送って、輪に呼びましょう。</p>
      <button type="button" class="btn primary sm" id="hearthInvite">${icon('link')}招待リンクをコピー</button>`
    return
  }
  hearth.className = 'hearth air-' + mood
  hearth.innerHTML = `
    <img src="/muse-${mood}.svg" alt="">
    <small>いまの空気</small>
    <strong>${AIR[mood]}</strong>
    <span class="dist" aria-label="気分の内訳">${MOODS.filter((m) => counts[m.key])
      .map(
        (m) =>
          `<span class="mood-${m.key}" title="${m.label} ${counts[m.key]}人"><i></i>${m.label} ${counts[m.key]}</span>`,
      )
      .join('')}</span>`
}
function drawRoster(members) {
  const sorted = [...members].sort((a, b) => b.raised - a.raised)
  $('#roster').innerHTML = `
    <ul class="members">${sorted
      .map((m) => {
        const mood = moodOf(m)
        return `<li class="member">
          <span class="mini tone${tone(m.id)} mood-${mood}">${mascot(m.id, mood)}</span>
          <span class="memberName">${esc(m.name)}${m.id === Meet.id ? '<small>自分</small>' : ''}</span>
          ${m.reaction ? `<span>${esc(m.reaction)}</span>` : ''}
          ${m.raised ? '<span class="airTag up">✋ 挙手中</span>' : ''}
          <span class="airTag mood-${mood}"><i></i>${MOOD[mood].label}</span>
        </li>`
      })
      .join('')}</ul>
    <div class="inviteBox">
      <small>会議コード</small>
      <p class="codeOut">${prettyCode(Meet.code)}</p>
      <button type="button" class="btn primary" id="rosterInvite">${icon('link')}招待リンクをコピー</button>
    </div>`
}
const unreadOf = (messages) => {
  const at = messages.findIndex((m) => m.id === ui.lastRead)
  return messages.slice(at + 1).filter((m) => m.sender !== Meet.id).length
}
function markRead() {
  ui.lastRead = Meet.session?.messages.at(-1)?.id ?? null
  $('#unread').hidden = true
}
// 新しい発言は、話した人のアバターから吹き出しで出す。音声がなくても「誰が話したか」が場所で分かる。
function speak(msg) {
  const el = $(`.seat[data-member="${msg.sender}"]`)
  if (!el) return
  const bubble = $('.bubble', el)
  bubble.textContent = msg.text
  bubble.hidden = false
  clearTimeout(el.bubbleTimer)
  el.bubbleTimer = setTimeout(() => (bubble.hidden = true), 6000)
}
function drawChat() {
  const messages = Meet.session.messages
  const log = $('#messages')
  const pinnedToEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 60
  let prev
  log.innerHTML = messages.length
    ? messages
        .map((msg) => {
          const joined =
            prev && prev.sender === msg.sender && msg.at - prev.at < 300000
          prev = msg
          const mine = msg.sender === Meet.id
          return `<div class="message${mine ? ' mine' : ''}${joined ? ' joined' : ''}">${
            joined || mine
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
  const latest = messages.at(-1)
  if (ui.spoken === null) ui.spoken = latest?.id ?? ''
  else if (latest && latest.id !== ui.spoken) {
    const from = messages.findIndex((m) => m.id === ui.spoken)
    messages.slice(from + 1).forEach(speak)
    ui.spoken = latest.id
  }
  if (ui.side === 'chat') return markRead()
  const count = unreadOf(messages)
  $('#unread').hidden = !count
  $('#unread').textContent = count > 9 ? '9+' : count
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
  $('#moreMenu').hidden = !open
  $('#moreBtn').setAttribute('aria-expanded', open)
}
$('#meet').addEventListener('click', (e) => {
  const b = e.target.closest('button')
  if (!e.target.closest('.meetTopRight') && $('#moreMenu')) setMore(false)
  if (e.target.id === 'scrim') return setSide('')
  if (!b) return
  if (b.id === 'moreBtn') return setMore($('#moreMenu').hidden)
  if (b.id === 'handBtn')
    return Meet.act('hand', { raised: !Meet.self()?.raised })
  if (b.id === 'reactBtn') return setReacting(true)
  if (b.id === 'reactClose') return setReacting(false), $('#reactBtn').focus()
  if (b.dataset.react) {
    Meet.act('react', { text: b.dataset.react })
    return setReacting(true)
  }
  if (b.id === 'leave') return leaveMeeting()
  if (['inviteBtn', 'rosterInvite', 'hearthInvite'].includes(b.id))
    return copyInvite(Meet.code)
  if (b.id === 'renameBtn') return setMore(false), askName()
  if (b.id === 'deleteMeeting')
    return setMore(false), confirmRemove(Meet.code, Meet.room.name)
  if (b.id === 'sideClose') return setSide('')
  if (b.dataset.side)
    return setSide(ui.side === b.dataset.side ? '' : b.dataset.side)
  if (b.id === 'unpin' || b.dataset.pin) {
    ui.pinned = b.dataset.pin && ui.pinned !== b.dataset.pin ? b.dataset.pin : ''
    drawPeople()
  }
})
// 気分はロビーでも会議でも同じ部品・同じ並び。どこで押しても同じ結果になる。
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-mood][role=radio]')
  if (b) Meet.setMood(b.dataset.mood)
  if (!e.target.closest('.more')) closeMenus()
})
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || modal.open) return
  if (document.body.dataset.view !== 'meet') return closeMenus()
  if (!$('#moreMenu').hidden) setMore(false)
  else if (!$('#reacts').hidden) setReacting(false)
  else if (ui.pinned) {
    ui.pinned = ''
    drawPeople()
  } else if (ui.side) setSide('')
})
setInterval(() => {
  const clock = $('#clock')
  if (clock && Meet.session) clock.textContent = elapsed(Meet.session.started)
}, 1000)

// ───────── 状態の反映と画面遷移 ─────────
Meet.on('rooms', () => {
  drawRooms()
  drawRecent()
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
  if (!$('#circle')) return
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
    $('#meet').innerHTML = ''
    show('lobby')
    setAir(Meet.mood)
    return Meet.tick()
  }
  if (!CODE_PATTERN.test(code)) {
    location.hash = ''
    return toast('会議が見つかりません。コードまたは招待URLを確認してください。')
  }
  if (Meet.code === code) return show('meet')
  // 入室前の確認画面は挟まない。気分はロビーで選び済み、名前だけ初回に一度聞く。
  if (!Meet.named) {
    show('lobby')
    asking = true
    return askName(() => enter(code))
  }
  enter(code)
}
window.addEventListener('hashchange', route)
// 名前を聞くシートを閉じて入室をやめたら、URL もロビーに戻す。
let asking = false
modal.addEventListener('close', () => {
  if (!asking || modal.open) return // 直前のシート（コード入力）の close は無視する
  asking = false
  if (location.hash && !Meet.code && !Meet.named) location.hash = ''
})
drawMe()
drawRooms()
drawRecent()
route()
