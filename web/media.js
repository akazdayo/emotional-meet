import { connect, TrackMux } from './moq.js'

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const canvas = () =>
  Object.assign(document.createElement('canvas'), { width: 480, height: 360 })

// One independently decodable JPEG or 2048 mono Float32 samples per group.
async function send(writer, bytes) {
  const [group, error] = await writer.openGroup()
  if (error) throw error
  const failed = await group.writeFrame(bytes)
  await group.close()
  if (failed) throw failed
}

export function startMedia(room, id, ticket, icon, notify) {
  const audio = new AudioContext({ sampleRate: 48000 })
  const listen = document.querySelector('#listen')
  listen.onclick = () => audio.resume()
  audio.onstatechange = () => {
    listen.hidden = audio.state !== 'suspended'
  }
  audio.onstatechange()
  const writers = new Set(),
    busy = new Set(),
    peers = new Map()
  const devices = {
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
    for (const writer of writers) {
      if (writer.trackName !== kind || busy.has(writer)) continue
      busy.add(writer)
      send(writer, bytes)
        .catch(() => {
          writers.delete(writer)
          return writer.close()
        })
        .finally(() => busy.delete(writer))
    }
  }

  function show(peer, kind, on) {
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
      const stream = await navigator.mediaDevices.getUserMedia({ [kind]: true })
      if (closed || !session) return stream.getTracks().forEach((t) => t.stop())
      d.stream = stream
      stream.getTracks()[0].onended = () => stop(kind)
      if (kind === 'audio') {
        await audio.audioWorklet.addModule('/mic.js')
        if (d.stream !== stream) return
        const node = new AudioWorkletNode(audio, 'microphone')
        const source = audio.createMediaStreamSource(stream)
        source.connect(node).connect(audio.destination)
        node.port.onmessage = (e) =>
          publish(kind, new Uint8Array(e.data.buffer))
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
        const frame = canvas()
        const timer = setInterval(() => {
          frame
            .getContext('2d')
            .drawImage(video, 0, 0, frame.width, frame.height)
          frame.toBlob(
            async (blob) => {
              if (!blob) return
              const bytes = new Uint8Array(await blob.arrayBuffer())
              if (stream === d.stream) publish(kind, bytes)
            },
            'image/jpeg',
            0.65,
          )
        }, 100)
        d.cleanup = () => {
          clearInterval(timer)
          video.srcObject = null
        }
      }
    } catch (error) {
      stop(kind)
      if (!closed) notify(d.label + 'を開始できません。' + error.message)
    } finally {
      d.pending = false
      button(kind)
    }
  }

  async function render(peer, kind, bytes) {
    if (closed || peer.left) return
    if (kind === 'video') {
      const image = await createImageBitmap(
        new Blob([bytes], { type: 'image/jpeg' }),
      )
      if (!peer.left) {
        peer.canvas.getContext('2d').drawImage(image, 0, 0, 480, 360)
        peer.stream ??= peer.canvas.captureStream(12)
      }
      image.close()
      if (peer.left) return
    } else if (audio.state === 'running') {
      if (bytes.length !== 8192) return
      const source = audio.createBufferSource()
      source.buffer = audio.createBuffer(1, 2048, 48000)
      source.buffer.copyToChannel(
        new Float32Array(bytes.buffer, bytes.byteOffset, 2048),
        0,
      )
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
    if (!peer[kind]) show(peer, kind, true)
    clearTimeout(peer[kind])
    peer[kind] = setTimeout(() => {
      peer[kind] = null
      show(peer, kind, false)
    }, 1000)
  }

  async function receive(peer, kind) {
    while (!peer.left) {
      let reader
      try {
        if (session) {
          const [track, error] = await session.subscribe('/' + peer.id, kind)
          if (error) throw error
          reader = track
          peer.readers.add(reader)
          while (!peer.left) {
            const [group, ended] = await reader.acceptGroup(
              reader.context.done(),
            )
            if (ended) break
            const failed = await group.readFrame((bytes) =>
              render(peer, kind, bytes),
            )
            if (failed) break
            await group.readFrame(() => {})
          }
        }
      } catch (error) {
        if (!peer.left) console.debug('MOQ subscription', error)
      } finally {
        peer.readers.delete(reader)
        await reader?.close()
      }
      await delay(1000)
    }
  }

  function remove(peer) {
    peer.left = true
    clearTimeout(peer.audio)
    clearTimeout(peer.video)
    peer.stream?.getTracks().forEach((t) => t.stop())
    peer.readers.forEach((r) => r.close())
    peers.delete(peer.id)
  }

  async function run() {
    while (!closed) {
      try {
        const { ticket: token } = await ticket()
        if (closed) return
        const mux = new TrackMux()
        const url = new URL('/moq/rooms/' + room + '/' + id, location.href)
        url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
        url.searchParams.set('ticket', token)
        const s = await connect(url.href, { mux, transport: 'websocket' })
        if (closed) return s.close()
        session = s
        await mux.publishFunc(s.closed, '/' + id, async (writer) => {
          writers.add(writer)
          await writer.context.done()
          writers.delete(writer)
        })
        button('audio')
        button('video')
        await s.closed
      } catch (error) {
        console.warn('MOQ connection', error)
        session?.close()
      }
      session = null
      if (closed) return
      stop('audio')
      stop('video')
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
          }
          peers.set(m.id, peer)
          if (m.id !== id) {
            receive(peer, 'audio')
            receive(peer, 'video')
          }
        }
        const peer = peers.get(m.id)
        for (const kind of Object.keys(devices))
          show(peer, kind, m.id === id ? !!devices[kind].stream : !!peer[kind])
      }
    },
    close() {
      closed = true
      peers.forEach(remove)
      stop('audio')
      stop('video')
      session?.close()
      audio.close()
    },
  }
}
