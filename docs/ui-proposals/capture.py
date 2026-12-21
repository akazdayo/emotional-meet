#!/usr/bin/env python3
"""docs/ui-proposals/img の PNG / GIF を撮り直すスクリプト。

    python3 docs/ui-proposals/capture.py [all|current|a|b|c] [shots|gifs]

必要なもの: Go、Python の playwright、Google Chrome、ffmpeg、ImageMagick (magick)。pngquant があれば PNG を縮める。
サーバーは一時ディレクトリの DB で 127.0.0.1:3412 に立ち上げ、終了時に止める。
参加者は API 経由のボットで再現し、ID を固定して毎回同じ顔ぶれにする。
"""
import json, os, shutil, signal, subprocess, sys, tempfile, time, urllib.request
from playwright.sync_api import sync_playwright

REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
OUT = os.path.join(REPO, "docs", "ui-proposals", "img")
WORK = tempfile.mkdtemp(prefix="meet-capture-")
PORT = 3412
BASE = f"http://127.0.0.1:{PORT}"
ME = "0001" + "a" * 28
DESK = dict(w=1440, h=900, scale=1, touch=False)
MOB = dict(w=390, h=844, scale=2, touch=True)
server = None


# ───────── サーバーとボット ─────────
def start_server():
    global server
    stop_server()
    binary = os.path.join(WORK, "meet")
    if not os.path.exists(binary):
        subprocess.run(["go", "build", "-o", binary, "."], cwd=REPO, check=True)
    db = os.path.join(WORK, "db")
    shutil.rmtree(db, ignore_errors=True)
    os.makedirs(db)
    server = subprocess.Popen([binary], cwd=db, env={**os.environ, "MEET_ADDR": f"127.0.0.1:{PORT}"},
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    for _ in range(80):
        try:
            urllib.request.urlopen(BASE + "/api/rooms", timeout=1)
            return
        except Exception:
            time.sleep(0.1)
    raise RuntimeError("server did not start")


def stop_server():
    global server
    if server:
        server.send_signal(signal.SIGTERM)
        server.wait(timeout=5)
        server = None


def call(path, body=None, headers=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(BASE + "/api/rooms" + path, data=data, method="POST" if data else "GET",
                                 headers={"Content-Type": "application/json", **(headers or {})})
    with urllib.request.urlopen(req, timeout=5) as r:
        raw = r.read()
        return json.loads(raw) if raw else None


class Bot:
    def __init__(self, n, name):
        self.id = f"{n:04x}" + "b" * 28
        self.name = name
        self.key = "bot-" + self.id
        self.code = None

    def join(self, code):
        self.code = code
        call(f"/{code}/join", {"id": self.id, "name": self.name}, {"X-Meet-Key": self.key})
        return self

    def act(self, action, **kw):
        self.join(self.code)  # 在室を延長してから送る
        call(f"/{self.code}/session", {"id": self.id, "action": action, **kw}, {"X-Meet-Key": self.key})
        return self

    def mood(self, m): return self.act("mood", text=m)
    def hand(self, up=True): return self.act("hand", raised=up)
    def react(self, e): return self.act("react", text=e)
    def say(self, t): return self.act("chat", text=t)
    def leave(self): call(f"/{self.code}/leave", {"id": self.id}, {"X-Meet-Key": self.key})


CAST = [(0x0000, "みお"), (0x0002, "たくや"), (0x0003, "Hana"), (0x0004, "けんじ"), (0x0005, "ゆい"),
        (0x0006, "さくら"), (0x0007, "Leo"), (0x0008, "あかり"), (0x0009, "山田 太郎（デザインチーム・東京）"),
        (0x000a, "Mei"), (0x000b, "はると"), (0x000c, "リン")]


def cast(n, start=0):
    return [Bot(i, name) for i, name in CAST[start:start + n]]


def populate_lobby():
    """公開ルームに人を入れておく（一覧に「誰が・どんな気分でいるか」を出すため）。"""
    pub = call("")
    a, b, c = Bot(0x0101, "あおい"), Bot(0x0102, "Ren"), Bot(0x0103, "つむぎ")
    a.join(pub[0]["id"]).mood("happy")
    b.join(pub[0]["id"]).mood("happy")
    c.join(pub[1]["id"])
    return pub, [a, b, c]


def scene(code, n=5):
    """会議の定番の状態：気分がばらけ、1人が挙手、チャットが2件。"""
    bots = cast(n)
    for bot in bots:
        bot.join(code)
    bots[0].mood("happy")
    bots[1].hand()
    bots[2].mood("sad")
    if n > 4:
        bots[4].mood("happy")
    bots[0].say("おはようございます！")
    bots[3 if n > 3 else 0].say("資料を共有しますね。今日は3点だけ確認させてください")
    return bots


# ───────── ブラウザ ─────────
INIT = """
(() => {
  // 1回目＝参加者ID、2回目＝その鍵。どちらも固定して、撮り直しても同じ人として入れるようにする。
  const fixed = ['%s', '%s']; let used = 0
  const orig = crypto.getRandomValues.bind(crypto)
  crypto.getRandomValues = (a) => {
    if (used < 2 && a instanceof Uint8Array && a.length === 16) {
      const hex = fixed[used++]
      for (let i = 0; i < 16; i++) a[i] = parseInt(hex.substr(i * 2, 2), 16)
      return a
    }
    return orig(a)
  }
  %s
})()
"""


def page(browser, w, h, scale, touch, name="りく", scheme="light", scale_override=None, me=ME):
    ctx = browser.new_context(viewport={"width": w, "height": h}, device_scale_factor=scale_override or scale,
                              locale="ja-JP", has_touch=touch, is_mobile=touch, color_scheme=scheme,
                              permissions=["clipboard-read", "clipboard-write"])
    store = f"localStorage.setItem('meet-name', {json.dumps(name)});" if name else ""
    ctx.add_init_script(INIT % (me, me[::-1], store))
    pg = ctx.new_page()
    pg.on("pageerror", lambda e: print("  ! page error:", e))
    return pg


def sync(pg):
    """ポーリングを待たずに最新状態へ。"""
    pg.evaluate("typeof Meet !== 'undefined' ? Meet.tick() : refresh(true)")
    pg.wait_for_timeout(350)


def shot(pg, name, full=False):
    pg.mouse.move(3, 3)
    pg.wait_for_timeout(250)
    pg.screenshot(path=os.path.join(OUT, name + ".png"), full_page=full)
    print("  png", name)


# 視線・導線の注記。番号つきの枠を実画面の上に描いてから撮る。
MARK = """
({ items, path: drawPath }) => {
  document.getElementById('__marks')?.remove()
  const NS = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(NS, 'svg')
  svg.id = '__marks'
  svg.setAttribute('style', 'position:fixed;inset:0;width:100vw;height:100vh;z-index:2147483647;pointer-events:none')
  const pts = []
  for (const it of items) {
    const els = [...document.querySelectorAll(it.sel)].filter(e => e.getBoundingClientRect().width)
    if (!els.length) continue
    let x1 = 1e9, y1 = 1e9, x2 = -1e9, y2 = -1e9
    for (const e of els) { const r = e.getBoundingClientRect(); x1 = Math.min(x1, r.left); y1 = Math.min(y1, r.top); x2 = Math.max(x2, r.right); y2 = Math.max(y2, r.bottom) }
    const pad = it.pad ?? 6
    x1 -= pad; y1 -= pad; x2 += pad; y2 += pad
    x1 = Math.max(3, x1); y1 = Math.max(3, y1); x2 = Math.min(innerWidth - 3, x2); y2 = Math.min(innerHeight - 3, y2)
    const rect = document.createElementNS(NS, 'rect')
    rect.setAttribute('x', x1); rect.setAttribute('y', y1); rect.setAttribute('width', x2 - x1); rect.setAttribute('height', y2 - y1)
    rect.setAttribute('rx', 12); rect.setAttribute('fill', it.fill || 'none'); rect.setAttribute('stroke', it.color || '#ff2d78'); rect.setAttribute('stroke-width', 3)
    if (it.dash) rect.setAttribute('stroke-dasharray', '8 6')
    svg.append(rect)
    const edge = (v, max) => Math.max(19, Math.min(max - 19, v))
    const cx = edge(it.at === 'c' ? (x1 + x2) / 2 : x1 + 2, innerWidth), cy = edge(it.at === 'c' ? (y1 + y2) / 2 : y1 + 2, innerHeight)
    pts.push([cx, cy, it.n, it.color || '#ff2d78'])
  }
  if (drawPath && pts.length > 1) {
    const path = document.createElementNS(NS, 'path')
    path.setAttribute('d', pts.map((p, i) => (i ? 'L' : 'M') + p[0] + ' ' + p[1]).join(' '))
    path.setAttribute('fill', 'none'); path.setAttribute('stroke', '#ff2d78'); path.setAttribute('stroke-width', 2.5); path.setAttribute('stroke-dasharray', '2 7'); path.setAttribute('stroke-linecap', 'round')
    svg.prepend(path)
  }
  for (const [cx, cy, n, color] of pts) {
    const c = document.createElementNS(NS, 'circle')
    c.setAttribute('cx', cx); c.setAttribute('cy', cy); c.setAttribute('r', 15); c.setAttribute('fill', color); c.setAttribute('stroke', '#fff'); c.setAttribute('stroke-width', 3)
    const t = document.createElementNS(NS, 'text')
    t.setAttribute('x', cx); t.setAttribute('y', cy + 5.5); t.setAttribute('text-anchor', 'middle'); t.setAttribute('fill', '#fff')
    t.setAttribute('stroke', 'none'); t.setAttribute('style', 'font: 800 16px -apple-system, sans-serif'); t.textContent = n
    svg.append(c, t)
  }
  document.body.append(svg)
}
"""


def mark(pg, name, items, path=True):
    pg.mouse.move(3, 3)
    pg.wait_for_timeout(200)
    pg.evaluate(MARK, dict(items=[dict(sel=s, n=i + 1, **(opt or {})) for i, (s, opt) in enumerate(items)], path=path))
    pg.screenshot(path=os.path.join(OUT, name + ".png"))
    pg.evaluate("document.getElementById('__marks')?.remove()")
    print("  png", name)


# 親指の到達域（右手・片手持ち）の目安を重ねる。緑=楽に届く / 黄=伸ばせば届く / 赤=持ち替えが要る。
THUMB = """
() => {
  document.getElementById('__thumb')?.remove()
  const d = document.createElement('div')
  d.id = '__thumb'
  d.style.cssText = 'position:fixed;inset:0;z-index:2147483646;pointer-events:none;background:radial-gradient(circle at 96% 97%, rgba(0,190,110,.34) 0 330px, rgba(255,190,0,.30) 330px 560px, rgba(255,50,70,.30) 560px)'
  const seen = []
  for (const el of document.querySelectorAll('button, a[href], input, [role=radio]')) {
    const r = el.getBoundingClientRect(); const cs = getComputedStyle(el)
    if (!r.width || cs.visibility === 'hidden' || parseFloat(cs.opacity) < .1 || el.disabled || r.bottom < 0 || r.top > innerHeight) continue
    if (el.closest('dialog:not([open])')) continue
    const b = document.createElement('i')
    b.style.cssText = `position:fixed;left:${r.left}px;top:${r.top}px;width:${r.width}px;height:${r.height}px;border:1.5px solid #111;border-radius:8px;box-shadow:0 0 0 1.5px #fff inset`
    d.append(b)
  }
  document.body.append(d)
}
"""

TARGETS = """
(min) => {
  const out = { total: 0, small: [], smallest: 999 }
  for (const el of document.querySelectorAll('button, a[href], input:not([type=radio]):not([type=checkbox]), label.choice, label.moodOpt, label.check')) {
    const r = el.getBoundingClientRect(); const cs = getComputedStyle(el)
    if (!r.width || cs.visibility === 'hidden' || parseFloat(cs.opacity) < .1 || el.disabled || r.bottom < 0 || r.top > innerHeight) continue
    if (el.closest('dialog:not([open])')) continue
    let w = r.width, h = r.height
    const a = getComputedStyle(el, '::after')
    if (a.content !== 'none' && a.position === 'absolute') { w = Math.max(w, parseFloat(a.width) || 0); h = Math.max(h, parseFloat(a.height) || 0) }
    const wrap = el.tagName === 'INPUT' && el.closest('.field, .codeField, .search, #compose, label')
    if (wrap) h = Math.max(h, wrap.getBoundingClientRect().height)
    const size = Math.round(Math.min(w, h))
    out.total++; out.smallest = Math.min(out.smallest, size)
    if (size < min) out.small.push((el.id || el.className || el.tagName) + ' ' + Math.round(w) + 'x' + Math.round(h))
  }
  return out
}
"""
metrics = {}


def measure(pg, key):
    metrics[key] = pg.evaluate(TARGETS, 44)


# ───────── 案ごとの操作 ─────────
def do_create(pg, name="デザインレビュー", desc="金曜リリース分の画面を確認します"):
    pg.click("#create")
    pg.wait_for_timeout(350)
    pg.fill("#roomName", name)
    pg.fill("#roomDesc", desc)


def enter(pg, v, code):
    pg.goto(f"{BASE}/{v}/#{code}")
    pg.wait_for_timeout(700)
    if v == "a":
        pg.click("#greenJoin")
    pg.wait_for_timeout(900)


SEL = {
    "a": dict(mood="#moodPop [data-mood={m}]", react_open="#reactBtn", chat=".dock [data-panel=chat]",
              roster=".dock [data-panel=roster]", close="#panelClose", pin=".tile:not(.me) .pinBtn",
              people=".tile[data-member]", more="#moreBtn"),
    "b": dict(mood="#meetMoods [data-mood={m}]", react_open="#reactBtn", chat="[data-side=chat]",
              roster="[data-side=roster]", close="#sideClose", pin=".seat:not(.me) .avatar",
              people=".seat", more="#moreBtn"),
    "c": dict(mood="#user [data-mood={m}]", react_open=None, chat="#chatToggle", roster=None, close="#chatClose",
              pin=".card:not(.me) .pinBtn", people=".card", more="#moreBtn"),
}

FLOW = {  # 視線の順番（番号）と、その領域
    "a": dict(
        lobby=[(".brand", None), (".start h1, .start .lead", None), ("#create", None), ("#codeForm .codeField", None),
               ("#roomList .room:first-child", None)],
        meeting=[("#tiles", dict(pad=0)), ("#moodBtn, #reactBtn, #handBtn", None), ("#leave", dict(color="#ff9f0a")),
                 (".dockRight", None), (".dockLeft", dict(dash=True, color="#8e8e93")), (".roomInfo", dict(dash=True, color="#8e8e93"))]),
    "b": dict(
        lobby=[(".selfCard", None), (".checkinBody .moods", None), ("#roomList .card:first-child", None),
               (".actionBar", None)],
        meeting=[("#hearth", None), (".seat", dict(pad=30)), (".seat.me", dict(pad=26)), ("#meetMoods", None),
                 ("#acts", None), ("#leave", dict(color="#ff9f0a"))]),
    "c": dict(
        lobby=[(".starters", None), ("#lists", None), (".home", None), ("#user", None)],
        meeting=[("#lists .row.here", None), ("#queue", None), ("#grid", None), ("#chatPane #messages", None),
                 (".roomBar #handBtn, .roomBar .reactRow", None), ("#user", None), ("#leave", dict(color="#ff9f0a"))]),
}


def shots(browser, v):
    print(f"[{v}] shots")
    start_server()
    pub, _ = populate_lobby()
    S = SEL[v]

    # ── デスクトップ ──
    pg = page(browser, **DESK)
    pg.goto(f"{BASE}/{v}/")
    pg.wait_for_timeout(900)
    shot(pg, f"{v}-desk-lobby")
    mark(pg, f"{v}-desk-lobby-flow", FLOW[v]["lobby"])
    do_create(pg)
    shot(pg, f"{v}-desk-create")
    pg.click("#modalSubmit")
    pg.wait_for_timeout(1100)
    code = pg.url.split("#")[-1]
    shot(pg, f"{v}-desk-alone")
    bots = scene(code)
    sync(pg)
    bots[0].react("🎉")
    sync(pg)
    pg.wait_for_timeout(700)
    if v == "c":  # 既定で開いているチャットを閉じた状態（未読バッジ）も撮る
        shot(pg, f"{v}-desk-meeting")
        mark(pg, f"{v}-desk-meeting-flow", FLOW[v]["meeting"])
    else:
        shot(pg, f"{v}-desk-meeting")
        mark(pg, f"{v}-desk-meeting-flow", FLOW[v]["meeting"])
    # 気分を変える
    if v == "a":
        pg.click("#moodBtn")
        pg.wait_for_timeout(300)
        shot(pg, f"{v}-desk-mood")
        pg.click(S["mood"].format(m="happy"))
    else:
        pg.click(S["mood"].format(m="happy"))
        pg.wait_for_timeout(1500)
        shot(pg, f"{v}-desk-mood")
    # リアクション
    if S["react_open"]:
        pg.click(S["react_open"])
        pg.wait_for_timeout(300)
    pg.click("[data-react='👏']")
    pg.wait_for_timeout(700)
    shot(pg, f"{v}-desk-react")
    pg.keyboard.press("Escape")
    # チャット
    bots[4].say("先に2番からでもいいですか？")
    sync(pg)
    if v != "c":
        pg.click(S["chat"])
    pg.wait_for_timeout(400)
    pg.fill("#compose input", "大丈夫です、2番からいきましょう")
    shot(pg, f"{v}-desk-chat")
    pg.press("#compose input", "Enter")
    pg.wait_for_timeout(500)
    # 参加者 / ショートカット
    if v == "c":
        pg.keyboard.press("Escape")
        pg.keyboard.press("h")
        pg.keyboard.press("?")
        pg.wait_for_timeout(350)
        shot(pg, f"{v}-desk-keys")
        pg.keyboard.press("Escape")
        pg.keyboard.press("h")
    else:
        if v == "a":
            pg.click(".tabs [data-panel=roster]")
        else:
            pg.click(S["close"])
            pg.click(S["roster"])
        pg.wait_for_timeout(400)
        shot(pg, f"{v}-desk-roster")
        pg.click(S["close"])
    # 固定
    pg.hover(SEL[v]["people"] + ":not(.me)")
    pg.click(S["pin"], force=True)
    pg.wait_for_timeout(700)
    shot(pg, f"{v}-desk-pin")
    pg.keyboard.press("Escape") if v == "b" else pg.click(S["pin"].replace(":not(.me)", ".pinned"), force=True)
    # 削除の確認
    pg.click(S["more"])
    pg.wait_for_timeout(200)
    pg.click("#deleteMeeting")
    pg.wait_for_timeout(350)
    shot(pg, f"{v}-desk-delete")
    pg.keyboard.press("Escape")
    # 初回（名前が未設定）で招待リンクを開いたとき
    first = page(browser, **DESK, name=None, me="00f1" + "a" * 28)
    first.goto(f"{BASE}/{v}/#{code}")
    first.wait_for_timeout(1100)
    shot(first, f"{v}-desk-firstrun")
    first.evaluate("Meet.code && Meet.leave(true)")  # C は名前なしでも入室するので、席を残さない
    first.wait_for_timeout(300)
    first.context.close()
    if v == "c":
        dark = page(browser, **DESK, scheme="dark")
        dark.goto(f"{BASE}/{v}/#{code}")
        dark.wait_for_timeout(1200)
        bots[0].react("✨")
        sync(dark)
        shot(dark, f"{v}-desk-dark")
        dark.context.close()
    # 負荷：12人・長い名前・長い部屋名・長い発言
    long_room = call("", {"name": "2026年度 第3四半期 プロダクトデザイン定例レビュー拡大版", "icon": "laptop",
                          "description": "議題：オンボーディング改善、料金ページ刷新、アクセシビリティ監査の結果共有。途中参加・途中退出は自由です。"})
    crowd = cast(11)
    for i, bot in enumerate(crowd):
        bot.join(long_room["id"])
        bot.mood(["normal", "happy", "happy", "sad", "normal", "angry", "happy", "normal", "sad", "happy", "normal"][i])
    crowd[2].hand(); crowd[8].hand(); crowd[5].hand()
    crowd[8].say("すみません、先ほどの料金ページの件ですが、年額プランの割引率を表の一番上に出す案と、月額との差額を金額で見せる案のどちらが良いか、もう一度だけ整理させてください。個人的には差額を金額で見せるほうが伝わると思っています。")
    pg.goto(f"{BASE}/{v}/#{long_room['id']}")
    pg.wait_for_timeout(700)
    if v == "a":
        pg.click("#greenJoin")
    pg.wait_for_timeout(1200)
    crowd[1].react("👍"); crowd[6].react("😂")
    sync(pg)
    if v != "c":
        pg.click(S["chat"])
        pg.wait_for_timeout(400)
    shot(pg, f"{v}-desk-stress")
    pg.context.close()

    # ── スマートフォン ──
    pg = page(browser, **MOB)
    pg.goto(f"{BASE}/{v}/")
    pg.wait_for_timeout(900)
    shot(pg, f"{v}-mob-lobby")
    measure(pg, f"{v}-lobby")
    do_create(pg, "夜のもくもく会", "作業しながらゆるく話す会")
    shot(pg, f"{v}-mob-create")
    pg.keyboard.press("Escape")
    enter(pg, v, code)
    bots[0].react("🎉")
    sync(pg)
    pg.wait_for_timeout(600)
    shot(pg, f"{v}-mob-meeting")
    measure(pg, f"{v}-meeting")
    pg.evaluate(THUMB)
    pg.screenshot(path=os.path.join(OUT, f"{v}-mob-thumb.png"))
    print("  png", f"{v}-mob-thumb")
    pg.evaluate("document.getElementById('__thumb').remove()")
    mood_sel = {"a": "#moodPop [data-mood=happy]", "b": "#meetMoods [data-mood=happy]", "c": ".barMood [data-mood=happy]"}[v]
    if v == "a":
        pg.click("#moodBtn")
        pg.wait_for_timeout(300)
        shot(pg, f"{v}-mob-mood")
        pg.click(mood_sel)
    else:
        pg.click(mood_sel)
        pg.wait_for_timeout(1500)
        shot(pg, f"{v}-mob-mood")
    if S["react_open"]:
        pg.click(S["react_open"])
        pg.wait_for_timeout(300)
    pg.click("[data-react='👏']")
    pg.wait_for_timeout(600)
    shot(pg, f"{v}-mob-react")
    pg.keyboard.press("Escape")
    pg.wait_for_timeout(200)
    bots[1].say("次の議題に進みますね")
    sync(pg)
    pg.click({"a": S["chat"], "b": S["chat"], "c": "[data-tab=chat]"}[v])
    pg.wait_for_timeout(500)
    shot(pg, f"{v}-mob-chat")
    measure(pg, f"{v}-chat")
    if v == "c":
        pg.click("[data-tab=people]")
    else:
        pg.click(S["close"])
        pg.click(S["roster"])
        pg.wait_for_timeout(500)
        shot(pg, f"{v}-mob-roster")
        pg.click(S["close"])
    pg.click(S["pin"], force=True)
    pg.wait_for_timeout(700)
    shot(pg, f"{v}-mob-pin")
    pg.goto(f"{BASE}/{v}/#{long_room['id']}")
    pg.wait_for_timeout(700)
    if v == "a":
        pg.click("#greenJoin")
    pg.wait_for_timeout(1200)
    crowd[1].react("👍")
    sync(pg)
    shot(pg, f"{v}-mob-stress")
    pg.context.close()

    # 3枚ずつ横に並べる（PR 本文で読める大きさを保つ）
    def strip(name, parts):
        files = [os.path.join(OUT, f"{v}-mob-{p}.png") for p in parts]
        subprocess.run(["magick", *files, "-bordercolor", "#d8d6e0", "-border", "2", "-background", "#f2f1f6",
                        "-gravity", "center", "-extent", "%[fx:w+56]x%[fx:h+56]", "+append", "-resize", f"{600 * len(parts)}x",
                        os.path.join(OUT, f"{v}-mob-{name}.png")], check=True)
        print("  png", f"{v}-mob-{name}")
    strip("strip1", ["lobby", "create", "meeting"])
    strip("strip2", ["mood", "react", "chat"])
    strip("strip3", ["thumb", "pin", "stress"] if v == "c" else ["thumb", "roster", "pin", "stress"])
    for p in ["lobby", "create", "meeting", "mood", "react", "chat", "thumb", "roster", "pin", "stress"]:
        f = os.path.join(OUT, f"{v}-mob-{p}.png")
        if os.path.exists(f):
            os.remove(f)
    stop_server()


# ───────── GIF ─────────
CURSOR = """
(touch) => {
  const c = document.createElement('div')
  c.id = '__cur'
  c.style.cssText = 'position:fixed;left:0;top:0;z-index:2147483647;pointer-events:none;transition:none;will-change:transform'
  c.innerHTML = touch
    ? '<div style="width:40px;height:40px;margin:-20px 0 0 -20px;border-radius:50%;background:rgba(255,45,120,.32);border:2px solid #fff;box-shadow:0 0 0 2px rgba(255,45,120,.95),0 2px 8px rgba(0,0,0,.3)"></div>'
    : '<svg width="26" height="26" viewBox="0 0 24 24" style="filter:drop-shadow(0 2px 3px rgba(0,0,0,.45))"><path d="M4 2l15 9.5-6.6 1.3L16 20l-3 1.4-3.6-7.2L4 19z" fill="#111" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/></svg>'
  const ring = document.createElement('div')
  ring.id = '__ring'
  ring.style.cssText = 'position:absolute;left:-22px;top:-22px;width:44px;height:44px;border-radius:50%;border:3px solid #ff2d78;opacity:0'
  c.append(ring)
  const key = document.createElement('div')
  key.id = '__key'
  key.style.cssText = 'position:fixed;left:50%;bottom:76px;transform:translateX(-50%);z-index:2147483647;pointer-events:none;padding:8px 16px;border-radius:12px;background:rgba(17,17,17,.88);color:#fff;font:700 18px -apple-system,sans-serif;display:none'
  document.body.append(c, key)
}
"""


class Rec:
    def __init__(self, pg, name, touch=False, width=None):
        self.pg, self.name, self.touch, self.width = pg, name, touch, width
        self.dir = os.path.join(WORK, name)
        shutil.rmtree(self.dir, ignore_errors=True)
        os.makedirs(self.dir)
        self.n = 0
        self.x, self.y = pg.viewport_size["width"] * 0.6, pg.viewport_size["height"] * 0.55
        self.ensure()

    def ensure(self):
        if not self.pg.evaluate("!!document.getElementById('__cur')"):
            self.pg.evaluate(CURSOR, self.touch)
        self.place()

    def place(self):
        self.pg.evaluate("([x, y]) => { const c = document.getElementById('__cur'); if (c) c.style.transform = `translate(${x}px, ${y}px)` }", [self.x, self.y])

    def snap(self):
        self.pg.screenshot(path=os.path.join(self.dir, f"{self.n:04d}.jpg"), type="jpeg", quality=88)
        self.n += 1

    def hold(self, ms):
        for _ in range(max(1, round(ms / 100))):
            self.snap()

    def center(self, sel):
        box = self.pg.locator(sel).first.bounding_box()
        return box["x"] + box["width"] / 2, box["y"] + box["height"] / 2

    def move(self, sel, steps=7):
        self.ensure()
        tx, ty = self.center(sel) if isinstance(sel, str) else sel
        sx, sy = self.x, self.y
        for i in range(1, steps + 1):
            t = i / steps
            t = t * t * (3 - 2 * t)
            self.x, self.y = sx + (tx - sx) * t, sy + (ty - sy) * t
            self.place()
            if not self.touch:
                self.pg.mouse.move(self.x, self.y)
            self.snap()

    def click(self, sel, after=400, force=False):
        self.move(sel)
        self.pg.evaluate("() => { const r = document.getElementById('__ring'); r.animate([{opacity: 1, transform: 'scale(.4)'}, {opacity: 0, transform: 'scale(1.5)'}], {duration: 450, easing: 'ease-out'}) }")
        self.snap()
        self.pg.locator(sel).first.click(force=force)
        self.hold(after)

    def key(self, key, label=None, after=500):
        self.pg.evaluate("(t) => { const k = document.getElementById('__key'); k.textContent = t; k.style.display = 'block' }", "⌨ " + (label or key.upper()))
        self.snap()
        self.pg.keyboard.press(key)
        self.hold(after)
        self.pg.evaluate("document.getElementById('__key').style.display = 'none'")

    def type(self, sel, text):
        self.pg.locator(sel).first.focus()
        for i, ch in enumerate(text):
            self.pg.keyboard.insert_text(ch)
            if i % 2 == 1:
                self.snap()
        self.hold(200)

    def save(self):
        out = os.path.join(OUT, self.name + ".gif")
        scale = f"scale={self.width}:-1:flags=lanczos," if self.width else ""
        subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-framerate", "10", "-i", os.path.join(self.dir, "%04d.jpg"),
                        "-vf", f"{scale}split[a][b];[a]palettegen=max_colors=256:stats_mode=full[p];[b][p]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle",
                        "-loop", "0", out], check=True)
        print(f"  gif {self.name}  {self.n} frames  {os.path.getsize(out) / 1e6:.1f} MB")


def gifs(browser, v):
    print(f"[{v}] gifs")
    S = SEL[v]
    mood = S["mood"]

    # 1) ロビーから入室まで
    start_server()
    pub, lobby_bots = populate_lobby()
    pg = page(browser, **DESK)
    pg.goto(f"{BASE}/{v}/")
    pg.wait_for_timeout(900)
    r = Rec(pg, f"{v}-flow", width=960)
    r.hold(900)
    if v == "a":
        r.click("#roomList .room:first-child .enter", after=700)
        r.ensure(); r.hold(500)
        r.click(".moodOpt[data-mood=happy]", after=700)
        r.click("#greenJoin", after=1500)
        r.ensure(); r.hold(1300)
    elif v == "b":
        r.click("#lobbyMoods [data-mood=happy]", after=1500)
        r.click("#roomList .card:first-child .cardMain", after=1500)
        r.ensure(); r.hold(1500)
    else:
        r.key("2", "2 ＝ 気分：楽しい", after=700)
        r.click("#lists .row[data-id='%s'] .rowMain" % pub[0]["id"], after=1500)
        r.ensure(); r.hold(700)
        r.click("#lists .row[data-id='%s'] .rowMain" % pub[1]["id"], after=1500)
        r.ensure(); r.hold(900)
    r.save()
    pg.context.close()

    # 2) 会議中の操作
    room = call("", {"name": "デザインレビュー", "description": "金曜リリース分の画面を確認します", "icon": "coffee"})
    bots = cast(5)
    for bot in bots:
        bot.join(room["id"])
    bots[0].mood("happy"); bots[2].mood("sad")
    bots[0].say("おはようございます！")
    pg = page(browser, **DESK)
    enter(pg, v, room["id"])
    sync(pg)
    r = Rec(pg, f"{v}-meeting", width=960)
    r.hold(800)
    # 気分
    if v == "a":
        r.click("#moodBtn", after=500)
        r.click(mood.format(m="happy"), after=900)
    elif v == "b":
        r.click(mood.format(m="happy"), after=1600)
    else:
        r.key("2", "2 ＝ 気分：楽しい", after=900)
    # だれかが挙手
    bots[1].hand(); sync(pg); r.hold(700)
    # リアクション
    if v == "c":
        r.click(".reactRow [data-react='👏']", after=900)
    else:
        r.click(S["react_open"], after=400)
        r.click("[data-react='👏']", after=900)
        if v == "a":
            pg.keyboard.press("Escape")
    # チャットが届く
    bots[3].say("先に2番からでもいいですか？"); sync(pg); r.hold(1300)
    if v == "a":
        r.click(".toast button", after=700)
    elif v == "b":
        if not pg.locator("#acts").is_visible():
            r.hold(600)
            pg.keyboard.press("Escape")
        r.click(S["chat"], after=700)
    else:
        r.key("c", "C ＝ チャットへ", after=500)
    r.type("#compose input", "大丈夫です、2番から！")
    pg.keyboard.press("Enter"); r.hold(900)
    # 挙手
    if v == "c":
        pg.keyboard.press("Escape")
        r.key("h", "H ＝ 挙手", after=1300)
    else:
        r.click("#handBtn", after=1300)
    r.save()
    pg.context.close()
    for bot in bots:
        bot.leave()

    # 3) スマートフォン・片手
    bots = cast(4)
    for bot in bots:
        bot.join(room["id"])
    bots[0].mood("happy"); bots[2].mood("sad"); bots[1].hand()
    pg = page(browser, **{**MOB, "scale": 1})
    pg.goto(f"{BASE}/{v}/")
    pg.wait_for_timeout(900)
    r = Rec(pg, f"{v}-mobile", touch=True)
    r.hold(700)
    recent = {"a": "#recent .recentItem", "b": "#recent .recentChip", "c": "#lists .row .rowMain"}[v]
    pg.evaluate("""(room) => localStorage.setItem('meet-recent', JSON.stringify([{ ...room, at: Date.now() }]))""", room)
    pg.reload(); pg.wait_for_timeout(800); r.ensure(); r.hold(500)
    pg.locator(recent).first.scroll_into_view_if_needed()
    r.click(recent, after=900)
    r.ensure()
    if v == "a":
        r.click("#greenJoin", after=1200)
        r.ensure()
    sync(pg); r.hold(800)
    msel = {"a": mood.format(m="happy"), "b": mood.format(m="happy"), "c": ".barMood [data-mood=happy]"}[v]
    if v == "a":
        r.click("#moodBtn", after=500)
    r.click(msel, after=1300)
    if v == "c":
        r.click(".reactRow [data-react='🎉']", after=900)
    else:
        r.click(S["react_open"], after=400)
        r.click("[data-react='🎉']", after=900)
        pg.keyboard.press("Escape")
    bots[0].say("いいですね！"); sync(pg); r.hold(1200)
    r.click({"a": S["chat"], "b": S["chat"], "c": "[data-tab=chat]"}[v], after=800)
    r.type("#compose input", "ありがとう！")
    pg.keyboard.press("Enter"); r.hold(1000)
    r.save()
    pg.context.close()
    stop_server()


# ───────── 現行画面（比較の基準） ─────────
def current(browser):
    print("[current] shots")
    start_server()
    populate_lobby()
    pg = page(browser, **DESK)
    pg.goto(BASE + "/")
    pg.wait_for_timeout(900)
    shot(pg, "current-desk-lobby")
    pg.click("#create")
    pg.wait_for_timeout(300)
    pg.fill("#value", "デザインレビュー")
    pg.fill("#desc", "金曜リリース分の画面を確認します")
    pg.click("#submit")
    pg.wait_for_timeout(1100)
    code = pg.url.split("#")[-1]
    bots = scene(code)
    sync(pg)
    bots[0].react("🎉")
    sync(pg)
    shot(pg, "current-desk-meeting")
    pg.click("#museToggle")
    pg.wait_for_timeout(300)
    mark(pg, "current-desk-problems", [
        ("#museMenu", dict(at="c")), (".dock button:disabled", None), (".dock .back, #react", dict(pad=4)),
        ("#roster .copy, #deleteMeeting", None), (".meetingHead .copy", None), (".person:nth-child(4) .caption svg", dict(pad=5)),
    ], path=False)
    pg.keyboard.press("Escape")
    pg.context.close()
    pg = page(browser, **MOB)
    pg.goto(f"{BASE}/#{code}")
    pg.wait_for_timeout(1300)
    sync(pg)
    mark(pg, "current-mob-problems", [(".meetingHead, .muse", dict(pad=0)), (".person:nth-of-type(4)", dict(pad=0)), (".dock", dict(pad=0))], path=False)
    measure(pg, "current-meeting")
    pg.context.close()
    stop_server()


if __name__ == "__main__":
    which = sys.argv[1] if len(sys.argv) > 1 else "all"
    what = sys.argv[2] if len(sys.argv) > 2 else "both"
    os.makedirs(OUT, exist_ok=True)
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(channel="chrome", headless=True)
            if which in ("all", "current"):
                current(browser)
            for v in "abc":
                if which in ("all", v):
                    if what in ("both", "shots"):
                        shots(browser, v)
                    if what in ("both", "gifs"):
                        gifs(browser, v)
            browser.close()
        if shutil.which("pngquant"):  # 見た目を保ったまま 1/3 ほどに縮める
            pngs = [os.path.join(OUT, f) for f in os.listdir(OUT) if f.endswith(".png")]
            subprocess.run(["pngquant", "--quality", "85-99", "--skip-if-larger", "--strip", "--ext", ".png", "--force", *pngs])
        if metrics:
            path = os.path.join(OUT, "..", "targets.json")
            old = json.load(open(path)) if os.path.exists(path) else {}
            old.update(metrics)
            json.dump(old, open(path, "w"), ensure_ascii=False, indent=1, sort_keys=True)
    finally:
        stop_server()
        shutil.rmtree(WORK, ignore_errors=True)
