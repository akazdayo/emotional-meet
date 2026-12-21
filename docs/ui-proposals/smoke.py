#!/usr/bin/env python3
"""3 案の一連の操作を自動で通す動作確認。

    python3 docs/ui-proposals/smoke.py

作成、コード入力の誤り、初回の名前入力、入室、メニューの開閉、削除の確認とキャンセル、
挙手、気分、チャット送信、退出、再入室、削除、存在しない会議、一覧のメニューを確かめる。
必要なものは capture.py と同じ。失敗があれば終了コード 1 で終わる。
"""
import os, shutil, sys
from playwright.sync_api import sync_playwright

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import capture
from capture import BASE, ME, call

ok = True
def check(label, cond):
    global ok
    print(("  ok   " if cond else "  FAIL ") + label); ok = ok and bool(cond)
try:
  capture.start_server()
  with sync_playwright() as p:
      b = p.chromium.launch(channel="chrome", headless=True)
      for V in "abc":
          print(V)
          pg = capture.page(b, **capture.DESK, name=None); ctx = pg.context
          errs = []; pg.on("pageerror", lambda e: errs.append(str(e))); pg.on("console", lambda m: errs.append(m.text) if m.type == "error" else None)
          pg.goto(f"{BASE}/{V}/"); pg.wait_for_timeout(600)
          # create without entering -> invite info
          pg.click("#create"); pg.fill("#roomName", "スモーク"); pg.uncheck("#startNow"); pg.click("#modalSubmit"); pg.wait_for_timeout(600)
          check("create without entering stays in lobby", "#" not in pg.url or pg.url.endswith("#"))
          if pg.locator("dialog[open]").count(): pg.keyboard.press("Escape")
          recent = pg.evaluate("JSON.parse(localStorage.getItem('meet-recent'))[0].id")
          # invalid code
          if V == "b":
              pg.click("#join"); pg.fill("#codeIn", "abc"); pg.click("#modalSubmit"); pg.wait_for_timeout(200)
              check("invalid code shows inline error", "8文字" in pg.inner_text("#modalWarn")); pg.fill("#codeIn", f"{BASE}/{V}/#{recent}"); pg.click("#modalSubmit")
          else:
              pg.fill("#code", "abc"); pg.press("#code", "Enter"); pg.wait_for_timeout(200)
              check("invalid code shows inline error", "8文字" in pg.inner_text("#codeHint")); pg.fill("#code", f"{BASE}/{V}/#{recent}"); pg.press("#code", "Enter")
          pg.wait_for_timeout(900)
          # first-run name handling
          if V == "a":
              check("green room asks for name", pg.locator("#greenName").is_visible())
              pg.click("#greenJoin"); pg.wait_for_timeout(200); check("empty name blocked", "入力" in pg.inner_text("#greenWarn"))
              pg.fill("#greenName", "テスター"); pg.click("#greenJoin")
          elif V == "b":
              check("name sheet shown", pg.locator("#nameIn").is_visible()); pg.fill("#nameIn", "テスター"); pg.click("#modalSubmit")
          pg.wait_for_timeout(1200)
          check("joined", pg.evaluate("Meet.code") == recent)
          if V == "c":
              check("name nudge visible", pg.locator(".nameNudge").is_visible())
              pg.click("#nameBtn"); pg.keyboard.type("テスター"); pg.keyboard.press("Enter"); pg.wait_for_timeout(1500)
          pg.evaluate("Meet.tick()"); pg.wait_for_timeout(500)
          check("name reached server", pg.evaluate("Meet.self()?.name") == "テスター")
          # more menu + rename + delete confirm cancel
          pg.click("#moreBtn"); pg.wait_for_timeout(200)
          check("more menu opens", pg.locator("#moreMenu").is_visible())
          check("owner sees delete", pg.locator("#deleteMeeting").is_visible())
          pg.click("#moreBtn"); pg.wait_for_timeout(200); check("more menu closes on second click", not pg.locator("#moreMenu").is_visible())
          pg.click("#moreBtn"); pg.click("#deleteMeeting"); pg.wait_for_timeout(300)
          check("danger dialog focuses cancel", pg.evaluate("document.activeElement.id") == "modalCancel")
          pg.keyboard.press("Enter"); pg.wait_for_timeout(300); check("enter on danger dialog cancels", pg.evaluate("Meet.code") == recent and not pg.locator("dialog[open]").count())
          # hand / mood / react / chat round trip
          pg.click("#handBtn"); pg.wait_for_timeout(500); check("hand raised", pg.evaluate("Meet.self().raised") is True)
          pg.evaluate("Meet.setMood('sad')"); pg.wait_for_timeout(500); check("mood on server", call(f"/{recent}/session", {"id": ME}, headers={"X-Meet-Key": pg.evaluate("Meet.key")})["members"][0]["mood"] == "sad")
          if V != "c": pg.click({"a": ".dock [data-panel=chat]", "b": "[data-side=chat]"}[V])
          pg.fill("#compose input", "こんにちは"); pg.press("#compose input", "Enter"); pg.wait_for_timeout(600)
          check("chat sent", pg.locator("#messages").inner_text().count("こんにちは") == 1)
          # leave + rejoin via toast
          pg.keyboard.press("Escape"); pg.click("#leave"); pg.wait_for_timeout(500)
          check("left", pg.evaluate("Meet.code") == "" and call("")[0] is not None)
          pg.click(".toast button"); pg.wait_for_timeout(1300)
          check("rejoin from toast (no second pre-join)", pg.evaluate("Meet.code") == recent)
          # delete for real
          pg.click("#moreBtn"); pg.click("#deleteMeeting"); pg.click("#modalSubmit"); pg.wait_for_timeout(900)
          check("deleted -> back to lobby", pg.evaluate("Meet.code") == "" and "#" + recent not in pg.url)
          check("recent forgotten", pg.evaluate("localStorage.getItem('meet-recent')") == "[]")
          # missing room
          pg.goto(f"{BASE}/{V}/#AAAAAAAAAAAA"); pg.wait_for_timeout(600)
          if V == "a": pg.click("#greenJoin")
          pg.wait_for_timeout(900); check("missing room -> lobby + toast", pg.locator(".toast").count() >= 1 and pg.evaluate("Meet.code") == "")
          # public room delete menu
          pg.goto(f"{BASE}/{V}/"); pg.wait_for_timeout(700)
          first = {"a": "#roomList .room", "b": "#roomList .card", "c": "#lists .row"}[V]
          pg.hover(first); pg.click(first + " .more"); pg.wait_for_timeout(200)
          check("list menu opens", pg.locator(first + " .menu").first.is_visible())
          pg.keyboard.press("Escape") if V != "c" else pg.mouse.click(700, 500); pg.wait_for_timeout(200)
          check("list menu closes", not pg.locator(first + " .menu").first.is_visible())
          check("no console errors", not [e for e in errs if "404" not in e]); print("   ", [e for e in errs if "404" not in e][:3])
          ctx.close()
      b.close()
finally:
  capture.stop_server()
  shutil.rmtree(capture.WORK, ignore_errors=True)
print("ALL OK" if ok else "FAILURES")
sys.exit(0 if ok else 1)
