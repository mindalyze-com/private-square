export type Bytes = Uint8Array<ArrayBuffer>
export type TransportName = 'raw' | 'png'

export interface FileDetails {
  name: string
  size: number
  /** Follows the offer once the sender has read the whole file. */
  sha256?: string
  /** Sealed in the offer of an image, so the conversation can show it at once. */
  image?: ImageDetails
}

export interface ImageDetails {
  /** The original's type, one of the image types every current browser shows. */
  type: string
  width: number
  height: number
  /** A WebP or JPEG data URL of at most 12 KiB. */
  preview: string
}

interface EventIdentity {
  id: string
  from: string
}

export interface WireEvent extends EventIdentity {
  kind: 'text' | 'file' | 'digest' | 'withdraw' | 'receipt' | 'profile'
  body: string
}

interface DisplayEvent extends EventIdentity {
  received: number
  own: boolean
}

export interface TextMessage extends DisplayEvent {
  kind: 'text'
  value: { text: string }
  /** Shown at once and confirmed when the relay echoes it. */
  pending?: boolean
  /** The relay did not accept it; the person can retry or discard it. */
  failed?: boolean
  retryable?: boolean
}

export interface FileMessage extends DisplayEvent {
  kind: 'file'
  value: FileDetails
  available: boolean
  verified?: boolean
  downloadOutcome?: 'canceled' | 'failed'
  ended?: 'stopped' | 'expired'
  /** Bytes a download kept from before a page reload; it continues from there. */
  resumeFrom?: number
  /** A file this tab shared before a reload: it can be offered again, or must be shared again. */
  restore?: 'handle' | 'lost'
  /** An object URL of the whole image: the shared file itself, or a verified download. */
  view?: string
  /** This tab still holds its verified download, which saves and opens without the sender. */
  kept?: boolean
}

export type ReceiptState = 'started' | 'confirmed' | 'failed' | 'canceled' | 'interrupted'

export interface FileAudience {
  members: string[]
  receipts: Map<string, { attempt: number; state: ReceiptState }>
  operation?: string
  sharing?: boolean
}

export type RoomEvent = TextMessage | FileMessage

export interface ChunkDemand {
  file: string
  index: number
  /** Identifies one request for the chunk; a repeated request gets a new serial. */
  serial?: number
}

export interface PollBatch {
  cursor: number
  /** Total texts through this cursor when the relay supports text replay. */
  textCount?: number
  messagesRemaining?: number
  /** Present when the room's presence changed since the last batch. */
  members?: string[]
  profiles?: { from: string; body: string }[]
  presence: number
  work: number
  gap: boolean
  events: WireEvent[]
  demands: ChunkDemand[]
}

export interface DownloadProgress {
  id: string
  received: number
  speed: number
  phase: 'receiving' | 'waiting' | 'checksum' | 'finishing'
  /** Why chunks are not arriving: the sender is away, or the connection to the relay failed. */
  stalled: '' | 'sender' | 'connection'
}

/** A download the relay fetches for this tab alone. It is never part of the conversation. */
export interface RemoteFetchProgress {
  host: string
  name: string
  received: number
  /** The length the website announced; the end record confirms the length received. */
  size: number | null
  phase: 'connecting' | 'receiving' | 'finishing'
}

/** How this browser reaches the relay. Automatic prefers a WebSocket and falls back to HTTP. */
export type ConnectionMode = 'auto' | 'websocket' | 'raw' | 'png'
export type RoomView = 'settings' | 'people' | 'connection' | 'invite' | 'people-invite'

export interface RoomPolicy {
  demoMode: boolean
  maxRoomMembers: number
  showRoomCapacity?: boolean
  roomLifetimeMinutes?: number
  maxRoomMessages?: number
  maxMessageBytes: number
  maxCreatedRooms: number
  maxCreatedRoomsPerHour?: number
  maxRooms: number
  fileSharing: boolean
  remoteFetch: boolean
}

export interface RoomState {
  id: string
  title: string
  theme?: string
  member: string
  transport: TransportName
  /** The chosen connection mode and the channel in use now. */
  mode: ConnectionMode
  channel: 'WebSocket' | 'Raw HTTP' | 'PNG images' | null
  suggestAutomatic: boolean
  members: string[]
  names: Map<string, string>
  profiles: boolean
  notices: { id: string; text: string; received: number }[]
  events: RoomEvent[]
  connection: 'Connected' | 'Reconnecting' | 'Session ended'
  ended: boolean
  expired: boolean
  policy?: RoomPolicy
  messagesRemaining?: number
  minutesRemaining?: number
  upgradeRequired: boolean
  textLimit: number
  maxFileSize?: number
  warning: string
  upload: string
  hashing: string
  download: DownloadProgress | null
  downloadPicking: string
  sendingChunks: boolean
  fileAudience: boolean
  receipts: boolean
  audiences: Map<string, FileAudience>
  outstandingOffers: Set<string>
  rejoining: boolean
  temporaryId: string
  /** The relay lets this membership start remote downloads. */
  remoteFetch: boolean
  fetch: RemoteFetchProgress | null
  /** Entering created the room: nobody else was in it. */
  created: boolean
  /** A rejoin found the room ended, as after a relay restart, and opened it again. */
  reopened: boolean
}
