import type { FileMessage, RoomState } from './types.ts'

export function offerState(file: FileMessage, room: RoomState) {
  if (file.restore) return 'awaiting-selection'
  if (file.ended) return file.ended
  if (!file.available) return 'expired'
  if (!room.members.includes(file.from)) return 'away'
  return 'offered'
}

export function downloadState(file: FileMessage, room: RoomState) {
  if (room.downloadPicking === file.id) return 'choosing'
  const active = room.download
  if (active?.id === file.id) {
    if (active.phase === 'finishing') return 'saving'
    if (active.phase === 'checksum') return 'waiting-checksum'
    if (room.rejoining || active.stalled === 'connection') return 'waiting-connection'
    if (active.stalled === 'sender' || active.phase === 'waiting') return 'waiting-sender'
    return 'receiving'
  }
  if (file.kept || file.verified) return 'complete'
  if (!file.available) return 'ended'
  if (file.resumeFrom) return 'resumable'
  return file.downloadOutcome ?? 'available'
}
