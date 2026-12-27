import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import {
  clearManagedSessions,
  disableManagedEntry,
  enableManagedDispatch,
  enableManagedEntryForTest,
  isManagedEntryEnabled,
  isManagedSession,
  managedBindingFor,
  managedLookup,
  managedSessionCount,
  registerManagedSession,
  unregisterManagedSession
} from './managed-sessions.ts'
import { decideToolBefore } from './capabilities.ts'

const SESSION = { terminalId: 'term-1', workspaceId: 'ws-1' }

describe('managed session map', () => {
  test('managed entry starts disabled', () => {
    disableManagedEntry()
    assert.equal(isManagedEntryEnabled(), false)
    assert.equal(managedSessionCount(), 0)
  })

  test('empty map treats every session as unmanaged', () => {
    disableManagedEntry()
    assert.equal(managedSessionCount(), 0)
    assert.equal(isManagedSession(SESSION), false)
    assert.deepEqual(decideToolBefore({ engine: 'claude', managed: isManagedSession(SESSION), tool: 'change_price' }), {
      pass: true
    })
  })

  test('registration while disabled fails closed and leaves the map empty', () => {
    disableManagedEntry()
    assert.throws(() => registerManagedSession(SESSION), /disabled/)
    assert.equal(managedSessionCount(), 0)
    assert.equal(isManagedSession(SESSION), false)
    assert.deepEqual(decideToolBefore({ engine: 'claude', managed: isManagedSession(SESSION), tool: 'publish_content' }), {
      pass: true
    })
  })

  test('simulated restart clears the in-memory map and treats sessions as unmanaged', () => {
    disableManagedEntry()
    enableManagedEntryForTest()
    registerManagedSession({ terminalId: 'term-employee', workspaceId: 'ws-store' })
    assert.equal(isManagedSession({ terminalId: 'term-employee', workspaceId: 'ws-store' }), true)
    clearManagedSessions()
    assert.equal(managedSessionCount(), 0)
    assert.equal(isManagedSession({ terminalId: 'term-employee', workspaceId: 'ws-store' }), false)
    assert.deepEqual(
      decideToolBefore({
        engine: 'claude',
        managed: isManagedSession({ terminalId: 'term-employee', workspaceId: 'ws-store' }),
        tool: 'change_price'
      }),
      { pass: true }
    )
    disableManagedEntry()
  })

  test('registered terminal is managed in O(1) lookup after the test-only path is enabled', () => {
    disableManagedEntry()
    enableManagedEntryForTest()
    registerManagedSession({ terminalId: 'term-employee', workspaceId: 'ws-store' })
    assert.equal(isManagedSession({ terminalId: 'term-employee', workspaceId: 'ws-store' }), true)
    assert.equal(isManagedSession({ terminalId: 'term-other', workspaceId: 'ws-store' }), true)
    assert.equal(isManagedSession({ terminalId: 'term-other', workspaceId: 'ws-other' }), false)
    disableManagedEntry()
    assert.equal(managedSessionCount(), 0)
    assert.equal(isManagedSession({ terminalId: 'term-employee', workspaceId: 'ws-store' }), false)
  })

  test('production workspace registration matches a hook that also carries terminalId', () => {
    disableManagedEntry()
    enableManagedDispatch()
    registerManagedSession(
      { workspaceId: 'task:44444444-4444-4444-8444-444444444444' },
      {
        taskId: '44444444-4444-4444-8444-444444444444',
        storeId: '11111111-1111-4111-8111-111111111111',
        nodeId: '123e4567-e89b-42d3-a456-426614174000',
        claimEpoch: 1
      }
    )
    const both = {
      terminalId: 'term-unregistered',
      workspaceId: 'task:44444444-4444-4444-8444-444444444444'
    }
    const lookup = managedLookup(both)
    assert.equal(lookup.terminalHit, false)
    assert.equal(lookup.workspaceHit, true)
    assert.equal(lookup.managed, true)
    assert.equal(managedBindingFor(both)?.taskId, '44444444-4444-4444-8444-444444444444')
    assert.equal(isManagedSession({ terminalId: 'term-unregistered', workspaceId: 'ws-unbound' }), false)
    assert.equal(managedBindingFor({ terminalId: 'term-unregistered', workspaceId: 'ws-unbound' }), null)
    disableManagedEntry()
  })

  test('unregister removes only the matching task and epoch', () => {
    disableManagedEntry()
    enableManagedDispatch()
    const first = {
      taskId: '44444444-4444-4444-8444-444444444444',
      storeId: '11111111-1111-4111-8111-111111111111',
      nodeId: '123e4567-e89b-42d3-a456-426614174000',
      claimEpoch: 1
    }
    const second = {
      taskId: '44444444-4444-4444-8444-444444444445',
      storeId: '11111111-1111-4111-8111-111111111111',
      nodeId: '123e4567-e89b-42d3-a456-426614174000',
      claimEpoch: 1
    }
    registerManagedSession({ workspaceId: `task:${first.taskId}` }, first)
    registerManagedSession({ workspaceId: `task:${second.taskId}` }, second)
    unregisterManagedSession({ workspaceId: `task:${first.taskId}` }, { ...first, claimEpoch: 9 })
    assert.equal(isManagedSession({ workspaceId: `task:${first.taskId}` }), true)
    unregisterManagedSession({ workspaceId: `task:${first.taskId}` }, first)
    assert.equal(isManagedSession({ workspaceId: `task:${first.taskId}` }), false)
    assert.equal(isManagedSession({ workspaceId: `task:${second.taskId}` }), true)
    disableManagedEntry()
  })
})
