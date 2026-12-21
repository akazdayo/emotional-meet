import { connect } from './moq.js'

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const canvas = () =>
  Object.assign(document.createElement('canvas'), { width: 480, height: 360 })

export function startMedia(room, id, ticket, icon, notify) {
  const audio = new AudioContext({ sampleRate: 48000 })
  const listen = document.querySelector('#listen')
  listen.onclick = () => audio.resume()
  audio.onstatechange = () => {
    listen.hidden = audio.state !== 'suspended'
  }
  audio.onstatechange()
  const peers = new Map()
  const shares = document.querySelector(".shares")
  const devices = {
    screen: {
      button: document.querySelector('#screen'),
      label: '画面共有',
      icons: ['screen', 'screen'],
    },
    audio: {
      button: document.querySelector('#mic'),
      label: 'マイク',
      icons: ['mute', 'mic'],
    },
    video: {
      button: document.querySelector('#camera'),
      label: 'カメラ',
      icons: ['cameraOff', 'camera'],
    },
  }
  let closed = false,
    session

  function publish(kind, bytes) {
    session?.publish(kind, bytes)
  }

  function show(peer, kind, on) {
    if (kind === 'screen') {
      if (!on) peer.share.remove()
      else if (!peer.share.isConnected) shares.append(peer.share)
      return
    }
    const index = kind === 'audio' ? 0 : 1
    const path = devices[kind].icons[Number(on)]
    for (const parent of [
      peer.tile.querySelector('.caption'),
      document.querySelector('[data-peer="' + peer.id + '"]'),
    ]) {
      const svg = parent?.querySelectorAll(':scope > svg')[index]
      if (svg) svg.outerHTML = icon(path)
    }
    if (kind === 'video') {
      const video = peer.tile.querySelector('video')
      video.hidden = !on
      const stream = peer.id === id ? devices.video.stream : peer.stream
      if (on && video.srcObject !== stream) {
        video.srcObject = stream
        video.play().catch(() => {})
      }
      if (!on) video.srcObject = null
    }
  }

  function button(kind) {
    const d = devices[kind],
      on = !!d.stream
    d.button.disabled = !session || !!d.pending
    d.button.setAttribute('aria-pressed', String(on))
    d.button.title = d.label + (on ? 'をオフにする' : 'をオンにする')
    d.button.innerHTML =
      icon(d.icons[Number(on)]) +
      '<span>' +
      d.label +
      (on ? ' ON' : ' OFF') +
      '</span>'
    if (peers.has(id)) show(peers.get(id), kind, on)
  }

  function stop(kind) {
    const d = devices[kind]
    d.stream?.getTracks().forEach((track) => track.stop())
    d.cleanup?.()
    d.cleanup = d.stream = null
    button(kind)
  }

  async function capture(kind) {
    const d = devices[kind]
    if (d.stream) return stop(kind)
    d.pending = true
    button(kind)
    try {
      if (!navigator.mediaDevices)
        throw Error('HTTPS または localhost が必要です')
      audio.resume().catch(() => {})
      const current = session
      if (kind === 'screen' && !navigator.mediaDevices.getDisplayMedia)
        throw Error('このブラウザでは画面共有を利用できません')
      const stream = kind === 'screen'
        ? await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { max: 6 } }, audio: false })
        : await navigator.mediaDevices.getUserMedia({ [kind]: true })
      if (closed || session !== current) return stream.getTracks().forEach((t) => t.stop())
      d.stream = stream
      stream.getTracks()[0].onended = () => stop(kind)
      if (kind === 'audio') {
        await audio.audioWorklet.addModule('/mic.js')
        if (d.stream !== stream) return
        const node = new AudioWorkletNode(audio, 'microphone')
        const source = audio.createMediaStreamSource(stream)
        source.connect(node).connect(audio.destination)
        node.port.onmessage = (e) => {
          publish(kind, new Uint8Array(e.data.buffer))
          window.dispatchEvent(
            new CustomEvent('emeet:moq-audio', {
              detail: { peerId: id, samples: e.data, sampleRate: audio.sampleRate },
            }),
          )
        }
        d.cleanup = () => {
          node.port.close()
          source.disconnect()
          node.disconnect()
        }
      } else {
        const video = Object.assign(document.createElement('video'), {
          muted: true,
          playsInline: true,
          srcObject: stream,
        })
        await video.play()
        if (d.stream !== stream) return
        const sharing = kind === 'screen'
        const frame = sharing ? peers.get(id).display : canvas()
        let encoding = false
        const timer = setInterval(() => {
          if (encoding || !video.videoWidth || !video.videoHeight) return
          if (sharing) {
            const scale = Math.min(1, 1600 / video.videoWidth, 900 / video.videoHeight)
            const width = Math.max(1, Math.round(video.videoWidth * scale))
            const height = Math.max(1, Math.round(video.videoHeight * scale))
            if (frame.width !== width) frame.width = width
            if (frame.height !== height) frame.height = height
          }
          encoding = true
          frame
            .getContext('2d')
            .drawImage(video, 0, 0, frame.width, frame.height)
          frame.toBlob(
            async (blob) => {
              encoding = false
              if (!blob) return
              const bytes = new Uint8Array(await blob.arrayBuffer())
              if (stream === d.stream) publish(kind, bytes)
            },
            'image/jpeg',
            sharing ? 0.8 : 0.65,
          )
        }, sharing ? 180 : 100)
        d.cleanup = () => {
          clearInterval(timer)
          video.srcObject = null
        }
      }
    } catch (error) {
      stop(kind)
      if (kind === 'screen' && error.name === 'NotAllowedError') return
      if (!closed) notify(d.label + 'を開始できません。' + error.message)
    } finally {
      d.pending = false
      button(kind)
    }
  }

  async function render(peer, kind, bytes) {
    if (closed || peer.left) return
    if (kind !== 'audio') {
      const image = await createImageBitmap(
        new Blob([bytes], { type: 'image/jpeg' }),
      )
      if (!peer.left && kind === 'screen') {
        if (peer.display.width !== image.width) peer.display.width = image.width
        if (peer.display.height !== image.height) peer.display.height = image.height
        peer.display.getContext('2d').drawImage(image, 0, 0)
      } else if (!peer.left) {
        peer.canvas.getContext('2d').drawImage(image, 0, 0, 480, 360)
        peer.stream ??= peer.canvas.captureStream(12)
      }
      image.close()
      if (peer.left) return
    } else {
      if (bytes.length !== 8192) return
      const pcm48k = new Float32Array(bytes.slice().buffer)
      window.dispatchEvent(
        new CustomEvent('emeet:moq-audio', {
          detail: { peerId: peer.id, samples: pcm48k, sampleRate: 48000 },
        }),
      )
      if (audio.state === 'running') {
        const source = audio.createBufferSource()
        source.buffer = audio.createBuffer(1, 2048, 48000)
        source.buffer.copyToChannel(pcm48k, 0)
        source.connect(audio.destination)
        if (
          !peer.next ||
          peer.next < audio.currentTime ||
          peer.next > audio.currentTime + 0.3
        )
          peer.next = audio.currentTime + 0.06
        source.start(peer.next)
        peer.next += source.buffer.duration
      }
    }
    if (!peer[kind]) show(peer, kind, true)
    clearTimeout(peer[kind])
    peer[kind] = setTimeout(() => {
      peer[kind] = null
      show(peer, kind, false)
    }, 1000)
  }

  async function receive(peer, kind) {
    while (!peer.left) {
      let reader, request
      try {
        if (session) {
          request = session.request(peer.id)
          peer.readers.add(request)
          const broadcast = await request.broadcast()
          if (peer.left) return
          reader = broadcast.track(kind).subscribe().ordered()
          peer.readers.add(reader)
          while (!peer.left) {
            const frame = await reader.readFrame()
            if (!frame) break
            await render(peer, kind, frame.payload)
          }
        }
      } catch (error) {
        if (!peer.left) console.debug('MOQ subscription', error)
      } finally {
        peer.readers.delete(reader)
        reader?.close()
        peer.readers.delete(request)
        request?.close()
      }
      await delay(1000)
    }
  }

  function remove(peer) {
    peer.left = true
    clearTimeout(peer.audio)
    clearTimeout(peer.video)
    clearTimeout(peer.screen)
    peer.share.remove()
    peer.stream?.getTracks().forEach((t) => t.stop())
    peer.readers.forEach((r) => r.close())
    peers.delete(peer.id)
  }

  async function run() {
    while (!closed) {
      try {
        const { ticket: token } = await ticket()
        if (closed) return
        const url = new URL('/moq/rooms/' + room + '/' + id, location.href)
        url.searchParams.set('ticket', token)
        const s = await connect(url, id)
        if (closed) return s.close()
        session = s
        for (const kind of Object.keys(devices)) button(kind)
        await s.closed
      } catch (error) {
        console.warn('MOQ connection', error)
        session?.close()
      }
      session = null
      if (closed) return
      stop('audio')
      stop('video')
      stop('screen')
      notify('音声・映像を再接続しています。接続後に機器をオンにしてください。')
      await delay(3000)
    }
  }

  for (const kind of Object.keys(devices)) {
    button(kind)
    devices[kind].button.onclick = () => capture(kind)
  }
  run()
  return {
    sync(members) {
      for (const peer of peers.values())
        if (!members.some((m) => m.id === peer.id)) remove(peer)
      for (const m of members) {
        if (!peers.has(m.id)) {
          const peer = {
            id: m.id,
            tile: document.querySelector('[data-member="' + m.id + '"]'),
            readers: new Set(),
            canvas: canvas(),
            display: canvas(),
            share: document.createElement('figure'),
            caption: document.createElement('figcaption'),
          }
          peer.share.append(peer.display, peer.caption)
          peer.display.onclick = () => peer.display.requestFullscreen?.().catch(() => {})
          peers.set(m.id, peer)
          if (m.id !== id) {
            receive(peer, 'audio')
            receive(peer, 'video')
            receive(peer, 'screen')
          }
        }
        const peer = peers.get(m.id)
        peer.caption.textContent = m.name + " の共有画面"
        for (const kind of Object.keys(devices))
          show(peer, kind, m.id === id ? !!devices[kind].stream : !!peer[kind])
      }
    },
    close() {
      closed = true
      peers.forEach(remove)
      stop('audio')
      stop('video')
      stop('screen')
      session?.close()
      audio.close()
    },
  }
}
