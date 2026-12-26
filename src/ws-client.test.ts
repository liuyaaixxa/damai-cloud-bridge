import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { connectBridgeWs, setWsTransportForTest } from './ws-client.ts'

describe('bridge websocket client', () => {
  test('fixture transport stays labeled as fixture and never puts the token in the URL', async () => {
    let seenUrl = ''
    setWsTransportForTest({
      async connect(input) {
        seenUrl = input.wsUrl
        assert.equal(input.wsUrl.includes('dmb_'), false)
        assert.equal(input.nodeToken.startsWith('dmb_'), true)
        return { close() {} }
      }
    })
    const handle = await connectBridgeWs({
      wsUrl: 'https://cloud.example.test/api/bridge/ws'.replace('https:', 'wss:'),
      nodeId: '11111111-1111-4111-8111-111111111111',
      nodeToken: 'dmb_' + 'a'.repeat(43),
      async onFrame() {},
      onClose() {}
    })
    assert.equal(seenUrl, 'wss://cloud.example.test/api/bridge/ws')
    handle.close()
    setWsTransportForTest(null)
  })
})
