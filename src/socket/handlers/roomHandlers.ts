import { isDraining } from '../../lifecycle.js'
import { logger } from '../../lib/logger.js'
import { codeGuessLimiter } from '../../rooms/codeGuessLimiter.js'
import { roomStore } from '../../rooms/store.js'
import { endRoom, handleWindowOnJoin, openWindow } from '../../rooms/sessionManager.js'
import { SocketEvents } from '../../types/events.js'
import { runSocketOp } from '../guard.js'
import type { AppSocket, IoServer } from '../server.js'
import { joinKey, joinLimiter } from '../rateLimits.js'
import { isValidRoomId, isValidSessionEnd } from '../validate.js'

async function joinRoom(io: IoServer, socket: AppSocket, roomId: string): Promise<void> {
  // Gone while this join waited its turn: a seat taken now would have nobody to free it.
  if (!socket.connected) return

  // Out of guesses: answer as if the code were wrong, without looking. Saying "slow
  // down" instead would tell a guesser exactly when to switch address, and a real
  // member never gets here (see `codeGuessLimiter`).
  const guessKey = socket.data.ipKey ?? `socket:${socket.id}`
  if (!codeGuessLimiter.peek(guessKey)) {
    socket.emit(SocketEvents.roomNotFound)
    logger.warn('room.join.guess_limited', { socketId: socket.id })
    return
  }

  // One connection, one room. Disconnecting frees only the room in `socket.data.roomId`,
  // so any other seat this socket held would stay taken until the process restarts, and
  // one script could fill the booth that way. Left *before* joining, so that a store
  // failure in between costs a seat rather than stranding one.
  const previous = socket.data.roomId
  if (previous && previous !== roomId) {
    await socket.leave(previous)
    await leaveRoom(io, socket, previous)
    socket.data.roomId = undefined
  }

  const result = await roomStore.join(roomId, socket.id, socket.data.clientId ?? null)

  if (result.status === 'ended') {
    socket.emit(SocketEvents.roomEnded)
    logger.info('room.join.refused', { socketId: socket.id, roomId, reason: 'ended' })
    return
  }
  if (result.status === 'full') {
    socket.emit(SocketEvents.roomFull)
    logger.info('room.join.refused', { socketId: socket.id, roomId, reason: 'full' })
    return
  }
  if (result.status === 'not_found') {
    codeGuessLimiter.allow(guessKey)
    socket.emit(SocketEvents.roomNotFound)
    logger.info('room.join.refused', { socketId: socket.id, roomId, reason: 'not_found' })
    return
  }

  // Recorded as soon as the seat is ours, so a disconnect frees it even if a step below
  // fails.
  socket.data.roomId = roomId

  // This join took over the slot of one of this client's own earlier sockets (a
  // reconnect after a dropped connection, or a reload). Drop the superseded socket
  // so it can't linger in the room; the store already forgot it, so its disconnect
  // stays silent (see below) and the peer never sees a phantom leave.
  //
  // Addressed through the adapter rather than `io.sockets.sockets.get(id)`, which only
  // ever sees sockets on *this* node. During a deploy the superseded socket is very
  // often on the instance being replaced — precisely when this matters most — and a
  // local-only lookup would leave it connected and still in the room.
  if (result.replaced) {
    io.in(result.replaced).disconnectSockets(true)
    logger.info('room.rejoin', { socketId: socket.id, roomId, replaced: result.replaced })
  }

  // Left while the seat was being taken: the disconnect waiting its turn frees it.
  if (!socket.connected) return

  await socket.join(roomId)
  socket.emit(SocketEvents.roomJoined, {
    roomId,
    selfId: socket.id,
    members: result.members,
    capacity: (await roomStore.getCapacity(roomId)) ?? result.members.length,
  })
  // Also sent on a reconnect: the peer's record of us is keyed on the socket id,
  // so it has to learn the new one to see us as present again.
  socket.to(roomId).emit(SocketEvents.peerJoined, { peerId: socket.id })
  // And the authoritative list, to everyone including the joiner. `peer-joined` above
  // is a delta — fine for a toast, not enough to hold presence for three other people
  // or to say who `members[0]` is now.
  io.to(roomId).emit(SocketEvents.roomMembers, { members: result.members })
  // Resume the window for a returning member, or start it once both are present.
  await handleWindowOnJoin(io, socket, roomId, result.members.length)
  logger.info('room.join', { socketId: socket.id, roomId, members: result.members.length })
}

async function leaveRoom(io: IoServer, socket: AppSocket, roomId: string): Promise<void> {
  // `null` means this socket was no longer a member — its slot was already taken
  // over by the same client reconnecting. Announcing a leave here would tell the
  // peer their friend left moments after they came back.
  const remaining = await roomStore.leave(roomId, socket.id)
  if (remaining === null) {
    logger.info('room.leave.superseded', { socketId: socket.id, roomId })
    return
  }
  socket.to(roomId).emit(SocketEvents.peerLeft, { peerId: socket.id })
  // `io.to` rather than `socket.to`: this socket has already left the Socket.io room
  // by the time `disconnect` fires, so the two reach the same people — but only one
  // of them says so.
  io.to(roomId).emit(SocketEvents.roomMembers, { members: remaining.members })
  logger.info('room.leave', { socketId: socket.id, roomId })
}

/**
 * Room lifecycle for one socket: join (ended → full → add), presence broadcasts,
 * the session window, and disconnect cleanup. The FE derives host = first member.
 */
export function registerRoomHandlers(io: IoServer, socket: AppSocket): void {
  // Taking and freeing seats, one at a time and in the order asked. Both wait on the
  // store, so side by side two joins would each miss the other's seat, and a disconnect
  // would find no room to leave while a join was still on its way to one.
  let lastSeatChange: Promise<void> = Promise.resolve()
  const inTurn = (op: () => Promise<void>): Promise<void> => {
    const run = lastSeatChange.then(op)
    lastSeatChange = run.catch(() => undefined) // reported by `runSocketOp`
    return run
  }

  socket.on(SocketEvents.roomJoin, (roomId) => {
    if (!isValidRoomId(roomId)) {
      logger.warn('room.join.invalid', { socketId: socket.id })
      return
    }
    if (!joinLimiter.allow(joinKey(socket))) {
      logger.warn('room.join.ratelimited', { socketId: socket.id })
      return
    }

    runSocketOp(SocketEvents.roomJoin, socket, () => inTurn(() => joinRoom(io, socket, roomId)))
  })

  // Host opens the session window. The room lifecycle lives here rather than in
  // `syncHandlers` (which owns the capture events) because this decides when the
  // room's clock starts, not what happens inside it.
  socket.on(SocketEvents.sessionOpen, () => {
    const roomId = socket.data.roomId
    if (typeof roomId !== 'string' || roomId.length === 0) return
    runSocketOp(SocketEvents.sessionOpen, socket, async () => {
      const refused = await openWindow(io, socket, roomId)
      if (refused) logger.warn('session.open.refused', { socketId: socket.id, roomId, refused })
    })
  })

  // Explicit early end (rarely needed now the server owns the window) — kept for
  // contract parity. `roomId` falls back to the socket's current room.
  socket.on(SocketEvents.sessionEnd, (roomId) => {
    if (!isValidSessionEnd(roomId)) return
    const room = roomId ?? socket.data.roomId
    if (typeof room !== 'string' || room.length === 0) return
    // The room code arrives from the client, so it must be checked against the room
    // this socket actually joined. Without this, any connected client could retire
    // someone else's session just by naming its code.
    if (room !== socket.data.roomId) {
      logger.warn('session.end.forbidden', { socketId: socket.id, roomId: room })
      return
    }
    runSocketOp(SocketEvents.sessionEnd, socket, () => endRoom(socket, room))
  })

  socket.on('disconnect', () => {
    // A drain is not a leave. This process is closing its sockets because it is being
    // replaced, and every one of these clients is about to reconnect to the new
    // instance and reclaim its seat. Running `leave` here would drop them from the room
    // and tell their friend they left, a second before they reappear — so the seats
    // stay, and the sweeper frees the ones nobody comes back for.
    if (isDraining()) {
      const { roomId } = socket.data
      if (roomId) logger.info('room.leave.draining', { socketId: socket.id, roomId })
      return
    }
    runSocketOp('disconnect', socket, () =>
      inTurn(async () => {
        // Read in turn, not up front: a join still in flight sets it.
        const roomId = socket.data.roomId
        if (roomId) await leaveRoom(io, socket, roomId)
      }),
    )
  })
}
