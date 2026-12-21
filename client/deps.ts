import { Connection, Origin, Path, Time } from '@moq/net'

export async function connect(url: URL, id: string) {
  const outgoing = new Origin.Producer()
  const incoming = new Origin.Producer()
  const route = outgoing.route(Path.from(id))
  const tracks = new Map(['audio', 'video', 'screen'].map(name => [
    name, { track: route.broadcast.createTrack(name)!, sequence: 0 }
  ]))
  route.announce()
  const cleanup = () => {
    route.close()
    outgoing.close()
    incoming.close()
  }
  try {
    const session = await Connection.connect({
      url, publish: outgoing.consume(), consume: incoming,
      versions: ['moq-transport-18'], webtransport: { enabled: false },
      websocket: { enabled: true },
    })
    return {
      closed: session.closed.then(cleanup),
      close: () => session.close(),
      publish(name: string, payload: Uint8Array) {
        const writer = tracks.get(name)!
        writer.track.writeFrame({ payload, timestamp: Time.Timestamp.unscaled(writer.sequence++) })
      },
      request: (peer: string) => incoming.request(Path.from(peer)),
    }
  } catch (error) {
    cleanup()
    throw error
  }
}
