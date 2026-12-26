/**
 * Live W1 bridge WebSocket client. Tests may install a transport; production
 * connects to the registered wsUrl with the node token kept out of the URL.
 */

import { randomUUID } from 'node:crypto'
import { PLUGIN_VERSION } from './plugin-identity.ts'

export type BridgeWsHandle = {
  close(): void
  send?(payload: string): void
}

export type BridgeWsCloseInfo = {
  code: number
  reason: string
}

export type BridgeWsConnectInput = {
  wsUrl: string
  nodeId: string
  nodeToken: string
  onFrame(frame: unknown): Promise<void>
  onClose(info: BridgeWsCloseInfo): void
}

export type BridgeWsTransport = {
  connect(input: BridgeWsConnectInput): Promise<BridgeWsHandle>
}

function fail(message: string, code = 'unavailable'): never {
  throw Object.assign(new Error(message), { code })
}

function heartbeatFrame(): string {
  return JSON.stringify({
    v: 2,
    id: randomUUID(),
    ts: Date.now(),
    type: 'heartbeat',
    activeRuns: 0,
    onlineBots: [],
    pluginVersion: PLUGIN_VERSION
  })
}

async function connectLive(input: BridgeWsConnectInput): Promise<BridgeWsHandle> {
  let parsed: URL
  try {
    parsed = new URL(input.wsUrl)
  } catch {
    fail('wsUrl is not a URL', 'invalid_params')
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    fail('wsUrl must not include credentials, query, or fragment', 'invalid_params')
  }

  const socket = new WebSocket(parsed.toString(), {
    headers: {
      authorization: `Bearer ${input.nodeToken}`,
      'x-node-id': input.nodeId,
      'x-protocol-version': '2'
    }
  } as unknown as string[])

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      try {
        socket.close()
      } catch {
        // ignore
      }
      reject(Object.assign(new Error('云端连接超时'), { code: 'unavailable' }))
    }, 5000)
    socket.addEventListener('open', () => {
      clearTimeout(timer)
      resolve()
    })
    socket.addEventListener('error', () => {
      clearTimeout(timer)
      reject(Object.assign(new Error('云端连接失败'), { code: 'unavailable' }))
    })
  })

  // Cloud closes with 4429 when a client sends more than 2 frames in one second.
  const outbound: string[] = []
  const sentAt: number[] = []
  let pumpTimer: ReturnType<typeof setTimeout> | null = null

  function pump(): void {
    pumpTimer = null
    if (socket.readyState !== WebSocket.OPEN) return
    const now = Date.now()
    while (sentAt.length > 0 && (sentAt[0] ?? 0) + 1000 <= now) sentAt.shift()
    while (outbound.length > 0 && sentAt.length < 2) {
      const payload = outbound.shift()
      if (!payload) break
      socket.send(payload)
      sentAt.push(Date.now())
    }
    if (outbound.length > 0) {
      const wait = Math.max(20, 1000 - (Date.now() - (sentAt[0] ?? Date.now())) + 5)
      pumpTimer = setTimeout(pump, wait)
      pumpTimer.unref?.()
    }
  }

  function enqueue(payload: string): void {
    outbound.push(payload)
    pump()
  }

  const beat = setInterval(() => {
    if (socket.readyState === WebSocket.OPEN) enqueue(heartbeatFrame())
  }, 30_000)
  beat.unref?.()

  let closed = false
  const finish = (info: BridgeWsCloseInfo = { code: 1006, reason: '' }) => {
    if (closed) return
    closed = true
    clearInterval(beat)
    if (pumpTimer) clearTimeout(pumpTimer)
    outbound.length = 0
    input.onClose(info)
  }

  socket.addEventListener('message', (event) => {
    void (async () => {
      try {
        const raw = typeof event.data === 'string' ? event.data : String(event.data)
        await input.onFrame(JSON.parse(raw) as unknown)
      } catch {
        // Keep the socket open; a later revoke or disconnect still cleans up.
      }
    })()
  })
  socket.addEventListener('close', (event) => {
    finish({
      code: typeof event.code === 'number' ? event.code : 1006,
      reason: typeof event.reason === 'string' ? event.reason : ''
    })
  })

  return {
    send(payload: string) {
      enqueue(payload)
    },
    close() {
      clearInterval(beat)
      if (pumpTimer) clearTimeout(pumpTimer)
      outbound.length = 0
      try {
        socket.close()
      } catch {
        finish({ code: 1000, reason: '' })
      }
    }
  }
}

const liveTransport: BridgeWsTransport = { connect: connectLive }
let transport: BridgeWsTransport = liveTransport

export function setWsTransportForTest(next: BridgeWsTransport | null): void {
  transport = next ?? liveTransport
}

export async function connectBridgeWs(input: BridgeWsConnectInput): Promise<BridgeWsHandle> {
  return transport.connect(input)
}
