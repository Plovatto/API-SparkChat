import { sql } from 'drizzle-orm';
import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { endedWithUnrevokedCredentials, pendingSnooze, ringingInvite } from './partial-index-predicates.js';
import type { QuickReply, Recurrence } from '../modules/assistant/assistant.card.js';
import type { LinkPreviewCacheRecord } from '../modules/link-preview/link-preview.types.js';
import type { SystemEvent } from '../modules/messages/message.system-events.js';
import type {
  MessageFileMeta,
  MessageLinkPreview,
  MessageReplySnapshot,
  MessageStatus,
  MessageType,
} from '../modules/messages/message.types.js';
import type { RoomType } from '../modules/rooms/room.types.js';
import type { AuthMethod, AuthVersion, UserChatSettings, UserStatus } from '../modules/users/user.model.js';

export const users = sqliteTable('users', {
  id: text('id').primaryKey(),
  nickname: text('nickname').notNull(),
  nicknameNormalized: text('nickname_normalized').notNull().unique(),
  avatar: integer('avatar').notNull(),
  passwordHash: text('password_hash').notNull(),
  recoveryTokenHash: text('recovery_token_hash').notNull(),
  status: text('status').$type<UserStatus>().notNull().default('offline'),
  statusText: text('status_text'),
  createdAt: text('created_at').notNull(),
  lastSeen: text('last_seen').notNull(),
  themeBaseTheme: text('theme_base_theme'),
  themeColorTheme: text('theme_color_theme'),
  chatSettings: text('chat_settings', { mode: 'json' }).$type<UserChatSettings>(),
  e2ePublicKey: text('e2e_public_key'),
  e2eSigningPublicKey: text('e2e_signing_public_key'),
  e2eKeySignature: text('e2e_key_signature'),
  e2eEncryptedPrivateKeyByPassword: text('e2e_encrypted_private_key_by_password'),
  e2eEncryptedPrivateKeyByRecovery: text('e2e_encrypted_private_key_by_recovery'),
  authSalt: text('auth_salt'),
  authVersion: integer('auth_version').$type<AuthVersion>().notNull().default(1),
  encryptedAvatar: text('encrypted_avatar'),
  avatarUploadKey: text('avatar_upload_key'),
  profileKeyVersion: integer('profile_key_version').notNull().default(1),
  timeZone: text('time_zone'),
  statusTextExpiresAt: integer('status_text_expires_at'),
  statusTextPrevious: text('status_text_previous'),
  assistantNewsVersion: integer('assistant_news_version'),
},
(table) => [index('users_status_text_expires_idx').on(table.statusTextExpiresAt).where(sql`${table.statusTextExpiresAt} is not null`)],
);

export const sessions = sqliteTable(
  'sessions',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull().unique(),
    authMethod: text('auth_method').$type<AuthMethod>().notNull(),
    userAgent: text('user_agent').notNull(),
    createdAt: text('created_at').notNull(),
    lastUsedAt: text('last_used_at').notNull(),
    devicePublicKey: text('device_public_key'),
  },
  (table) => [index('sessions_user_id_idx').on(table.userId)],
);

export const rooms = sqliteTable('rooms', {
  id: text('id').primaryKey(),
  type: text('type').$type<RoomType>().notNull(),
  name: text('name'),
  roomCode: text('room_code').unique(),
  createdBy: text('created_by').references(() => users.id),
  createdAt: text('created_at').notNull(),
  currentEpoch: integer('current_epoch').notNull().default(0),
  currentKeyId: text('current_key_id'),
  rotationRequired: integer('rotation_required'),
  rotationRequiredAt: text('rotation_required_at'),
  inviteTokenHash: text('invite_token_hash'),
  encryptedInvite: text('encrypted_invite'),
  inviteKeyId: text('invite_key_id'),
  encryptedRoster: text('encrypted_roster'),
  rosterKeyId: text('roster_key_id'),
  encryptedName: text('encrypted_name'),
  nameKeyId: text('name_key_id'),
  encryptedAvatar: text('encrypted_avatar'),
  avatarKeyId: text('avatar_key_id'),
  avatarUploadKey: text('avatar_upload_key'),
});

export const roomParticipants = sqliteTable(
  'room_participants',
  {
    roomId: text('room_id')
      .notNull()
      .references(() => rooms.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    isVisible: integer('is_visible', { mode: 'boolean' }).notNull().default(true),
    isAdmin: integer('is_admin', { mode: 'boolean' }).notNull().default(false),
    blockedAt: text('blocked_at'),
    blockedByUserId: text('blocked_by_user_id'),
    deletedAt: text('deleted_at'),
    reactivatedAt: text('reactivated_at'),
    joinedAt: text('joined_at'),
    inviteProof: text('invite_proof'),
    profileKeyEnvelope: text('profile_key_envelope'),
    profileKeyKeyId: text('profile_key_key_id'),
  },
  (table) => [
    primaryKey({ columns: [table.roomId, table.userId] }),
    index('room_participants_user_id_idx').on(table.userId),
  ],
);

export const roomBans = sqliteTable(
  'room_bans',
  {
    roomId: text('room_id')
      .notNull()
      .references(() => rooms.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    bannedBy: text('banned_by'),
    bannedAt: text('banned_at').notNull(),
  },
  (table) => [primaryKey({ columns: [table.roomId, table.userId] })],
);

export const roomKeys = sqliteTable(
  'room_keys',
  {
    roomId: text('room_id')
      .notNull()
      .references(() => rooms.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    keyId: text('key_id').notNull(),
    epoch: integer('epoch').notNull(),
    sealedKey: text('sealed_key').notNull(),
    senderId: text('sender_id').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.roomId, table.userId, table.keyId] }),
    index('room_keys_user_id_idx').on(table.userId),
  ],
);

export const roomKeyReports = sqliteTable(
  'room_key_reports',
  {
    roomId: text('room_id')
      .notNull()
      .references(() => rooms.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    keyId: text('key_id').notNull(),
    senderId: text('sender_id').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (table) => [primaryKey({ columns: [table.roomId, table.userId, table.keyId, table.senderId] })],
);

export const roomRosters = sqliteTable(
  'room_rosters',
  {
    roomId: text('room_id')
      .notNull()
      .references(() => rooms.id, { onDelete: 'cascade' }),
    keyId: text('key_id').notNull(),
    encryptedRoster: text('encrypted_roster').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (table) => [primaryKey({ columns: [table.roomId, table.keyId] })],
);

export const messages = sqliteTable(
  'messages',
  {
    id: text('id').primaryKey(),
    roomId: text('room_id').notNull(),
    senderId: text('sender_id').notNull(),
    content: text('content').notNull(),
    type: text('type').$type<MessageType>().notNull(),
    duration: integer('duration'),
    timestamp: text('timestamp').notNull(),
    deletedForEveryone: integer('deleted_for_everyone', { mode: 'boolean' }).notNull().default(false),
    status: text('status').$type<MessageStatus>().notNull().default('sent'),
    deliveredTo: text('delivered_to', { mode: 'json' }).$type<string[]>().notNull(),
    readBy: text('read_by', { mode: 'json' }).$type<string[]>().notNull(),
    playedBy: text('played_by', { mode: 'json' }).$type<string[]>().notNull(),
    replyToSnapshot: text('reply_to_snapshot', { mode: 'json' }).$type<MessageReplySnapshot>(),
    mentionedUserIds: text('mentioned_user_ids', { mode: 'json' }).$type<string[]>(),
    fileMeta: text('file_meta', { mode: 'json' }).$type<MessageFileMeta>(),
    caption: text('caption'),
    linkPreview: text('link_preview', { mode: 'json' }).$type<MessageLinkPreview>(),
    systemEvent: text('system_event', { mode: 'json' }).$type<SystemEvent>(),
    assistantCard: text('assistant_card'),
    quickReply: text('quick_reply', { mode: 'json' }).$type<QuickReply>(),
  },
  (table) => [index('messages_room_id_timestamp_idx').on(table.roomId, table.timestamp)],
);

export const assistantCardResolutions = sqliteTable('assistant_card_resolutions', {
  cardMessageId: text('card_message_id').primaryKey(),
  userId: text('user_id').notNull(),
  choice: text('choice').notNull(),
  resolvedAt: text('resolved_at').notNull(),
});

export const messageHidden = sqliteTable(
  'message_hidden',
  {
    userId: text('user_id').notNull(),
    messageId: text('message_id')
      .notNull()
      .references(() => messages.id, { onDelete: 'cascade' }),
    hiddenAt: text('hidden_at').notNull(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.messageId] }), index('message_hidden_message_id_idx').on(table.messageId)],
);

export const messageReactions = sqliteTable(
  'message_reactions',
  {
    messageId: text('message_id')
      .notNull()
      .references(() => messages.id, { onDelete: 'cascade' }),
    userId: text('user_id').notNull(),
    emoji: text('emoji').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [primaryKey({ columns: [table.messageId, table.userId] })],
);

export const uploads = sqliteTable(
  'uploads',
  {
    key: text('key').primaryKey(),
    uploaderId: text('uploader_id').notNull(),
    size: integer('size').notNull(),
    createdAt: text('created_at').notNull(),
    messageId: text('message_id'),
    expiresAt: text('expires_at'),
    avatarOwner: text('avatar_owner'),
  },
  (table) => [
    index('uploads_uploader_id_idx').on(table.uploaderId),
    index('uploads_message_id_created_at_idx').on(table.messageId, table.createdAt),
    index('uploads_expires_at_idx').on(table.expiresAt),
    index('uploads_avatar_owner_idx').on(table.avatarOwner),
  ],
);

export const storageUsage = sqliteTable('storage_usage', {
  id: text('id').primaryKey(),
  bytesUsed: integer('bytes_used').notNull().default(0),
});

export const linkPreviews = sqliteTable('link_previews', {
  cacheKey: text('url').primaryKey(),
  status: text('status').$type<LinkPreviewCacheRecord['status']>().notNull(),
  title: text('title'),
  description: text('description'),
  imageUrl: text('image_url'),
  siteName: text('site_name'),
  fetchedAt: text('fetched_at').notNull(),
});

export const calls = sqliteTable(
  'calls',
  {
    id: text('id').primaryKey(),
    roomId: text('room_id').notNull(),
    callerId: text('caller_id').notNull(),
    calleeId: text('callee_id').notNull(),
    kind: text('kind').notNull(),
    state: text('state').notNull(),
    createdAt: text('created_at').notNull(),
    answeredAt: text('answered_at'),
    endedAt: text('ended_at'),
    endReason: text('end_reason'),
    lastHeartbeatAt: text('last_heartbeat_at'),
    acceptedDeviceId: text('accepted_device_id'),
    relayUsed: integer('relay_used').notNull().default(0),
    turnUsername: text('turn_username'),
    calleeTurnUsername: text('callee_turn_username'),
    turnRevokedAt: text('turn_revoked_at'),
    callerRelayMs: integer('caller_relay_ms').notNull().default(0),
    calleeRelayMs: integer('callee_relay_ms').notNull().default(0),
    callerRelaySince: text('caller_relay_since'),
    calleeRelaySince: text('callee_relay_since'),
  },
  (table) => [
    index('calls_state_idx').on(table.state),
    index('calls_caller_id_idx').on(table.callerId),
    index('calls_callee_id_idx').on(table.calleeId),
    index('calls_unrevoked_credentials_idx').on(table.endedAt).where(endedWithUnrevokedCredentials(table)),
  ],
);

export const callUsage = sqliteTable('call_usage', {
  month: text('month').primaryKey(),
  estimatedBytes: integer('estimated_bytes').notNull().default(0),
});

export const realtimeCommitments = sqliteTable(
  'realtime_commitments',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull(),
    bytes: integer('bytes').notNull(),
    expiresAt: integer('expires_at').notNull(),
    kind: text('kind').notNull().default('turn'),
  },
  (table) => [index('realtime_commitments_expires_at_idx').on(table.expiresAt)],
);

export const groupCalls = sqliteTable(
  'group_calls',
  {
    id: text('id').primaryKey(),
    origin: text('origin').notNull(),
    roomId: text('room_id'),
    sourceCallId: text('source_call_id'),
    kind: text('kind').notNull(),
    state: text('state').notNull(),
    topology: text('topology').notNull(),
    epoch: integer('epoch').notNull().default(0),
    createdBy: text('created_by').notNull(),
    createdAt: text('created_at').notNull(),
    endedAt: text('ended_at'),
    endReason: text('end_reason'),
  },
  (table) => [
    uniqueIndex('group_calls_room_live_idx')
      .on(table.roomId)
      .where(sql`${table.state} != 'ended' AND ${table.roomId} IS NOT NULL`),
    uniqueIndex('group_calls_source_live_idx')
      .on(table.sourceCallId)
      .where(sql`${table.state} != 'ended' AND ${table.sourceCallId} IS NOT NULL`),
    index('group_calls_state_idx').on(table.state),
  ],
);

export const groupCallParticipants = sqliteTable(
  'group_call_participants',
  {
    id: text('id').primaryKey(),
    callId: text('call_id').notNull(),
    userId: text('user_id').notNull(),
    deviceToken: text('device_token').notNull(),
    authSessionId: text('auth_session_id').notNull(),
    joinedAt: text('joined_at').notNull(),
    leftAt: text('left_at'),
    leaveReason: text('leave_reason'),
    lastHeartbeatAt: text('last_heartbeat_at').notNull(),
    leaseExpiresAt: integer('lease_expires_at'),
    leaseAudio: integer('lease_audio').notNull().default(0),
    leaseVideo: integer('lease_video').notNull().default(0),
    leaseCoveredUntil: integer('lease_covered_until'),
    turnUsername: text('turn_username'),
    turnRevokedAt: text('turn_revoked_at'),
    relayMs: integer('relay_ms').notNull().default(0),
    relaySince: text('relay_since'),
  },
  (table) => [
    uniqueIndex('group_call_participants_user_live_idx')
      .on(table.userId)
      .where(sql`${table.leftAt} IS NULL`),
    index('group_call_participants_call_id_idx').on(table.callId),
    index('group_call_participants_user_joined_idx').on(table.userId, table.joinedAt),
    index('group_call_participants_departed_credentials_idx')
      .on(table.leftAt)
      .where(sql`${table.leftAt} is not null and ${table.turnUsername} is not null`),
  ],
);

export const groupCallInvites = sqliteTable(
  'group_call_invites',
  {
    id: text('id').primaryKey(),
    callId: text('call_id').notNull(),
    inviterId: text('inviter_id').notNull(),
    inviteeId: text('invitee_id').notNull(),
    createdAt: text('created_at').notNull(),
    expiresAt: text('expires_at').notNull(),
    state: text('state').notNull(),
  },
  (table) => [
    uniqueIndex('group_call_invites_call_invitee_ringing_idx')
      .on(table.callId, table.inviteeId)
      .where(sql`${table.state} = 'ringing'`),
    index('group_call_invites_invitee_id_idx').on(table.inviteeId),
    index('group_call_invites_ringing_expiry_idx').on(table.expiresAt).where(ringingInvite(table)),
  ],
);

export const groupCallSfuSessions = sqliteTable(
  'group_call_sfu_sessions',
  {
    id: text('id').primaryKey(),
    callId: text('call_id').notNull(),
    participantId: text('participant_id').notNull(),
    userId: text('user_id').notNull(),
    createdAt: integer('created_at').notNull(),
    closeRequestedAt: integer('close_requested_at'),
    closedAt: integer('closed_at'),
    overrunUntil: integer('overrun_until'),
  },
  (table) => [
    index('group_call_sfu_sessions_call_id_idx').on(table.callId),
    index('group_call_sfu_sessions_participant_id_idx').on(table.participantId),
    index('group_call_sfu_sessions_user_id_idx').on(table.userId),
    index('group_call_sfu_sessions_open_idx')
      .on(table.createdAt)
      .where(sql`${table.closedAt} IS NULL`),
    index('group_call_sfu_sessions_close_requested_idx')
      .on(table.closeRequestedAt)
      .where(sql`${table.closedAt} IS NULL`),
  ],
);

export const groupCallTracks = sqliteTable(
  'group_call_tracks',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id').notNull(),
    callId: text('call_id').notNull(),
    direction: text('direction').notNull(),
    kind: text('kind').notNull(),
    mid: text('mid').notNull(),
    trackName: text('track_name').notNull(),
    sourceTrackId: text('source_track_id'),
    rid: text('rid'),
    createdAt: integer('created_at').notNull(),
    closeRequestedAt: integer('close_requested_at'),
    closedAt: integer('closed_at'),
  },
  (table) => [
    uniqueIndex('group_call_tracks_session_mid_open_idx')
      .on(table.sessionId, table.mid)
      .where(sql`${table.closedAt} IS NULL`),
    index('group_call_tracks_source_track_id_idx').on(table.sourceTrackId),
    index('group_call_tracks_open_idx')
      .on(table.createdAt, table.mid)
      .where(sql`${table.closedAt} IS NULL`),
    index('group_call_tracks_close_requested_idx')
      .on(table.closeRequestedAt)
      .where(sql`${table.closedAt} IS NULL`),
  ],
);

export const pushSubscriptions = sqliteTable(
  'push_subscriptions',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    endpoint: text('endpoint').notNull().unique(),
    p256dh: text('p256dh').notNull(),
    auth: text('auth').notNull(),
    userAgent: text('user_agent'),
    createdAt: text('created_at').notNull(),
    lastUsedAt: text('last_used_at').notNull(),
  },
  (table) => [index('push_subscriptions_user_id_idx').on(table.userId), index('push_subscriptions_session_id_idx').on(table.sessionId)],
);

export const transparencyLeaves = sqliteTable(
  'transparency_leaves',
  {
    position: integer('position').primaryKey(),
    leafId: text('leaf_id').notNull(),
    version: integer('version').notNull(),
    identityKey: text('identity_key').notNull(),
    signingKey: text('signing_key').notNull(),
    leafHash: text('leaf_hash').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (table) => [uniqueIndex('transparency_leaves_leaf_version_idx').on(table.leafId, table.version)],
);

export const transparencyNodes = sqliteTable(
  'transparency_nodes',
  {
    level: integer('level').notNull(),
    position: integer('position').notNull(),
    hash: text('hash').notNull(),
  },
  (table) => [primaryKey({ columns: [table.level, table.position] })],
);

export const transparencyMeta = sqliteTable('transparency_meta', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
});

export const aiDailyUsage = sqliteTable(
  'ai_daily_usage',
  {
    userId: text('user_id').notNull(),
    usageDate: text('usage_date').notNull(),
    count: integer('count').notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.userId, table.usageDate] }), index('ai_daily_usage_date_idx').on(table.usageDate)],
);

export const assistantNotes = sqliteTable(
  'assistant_notes',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull(),
    contentSealed: text('content_sealed').notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (table) => [index('assistant_notes_user_idx').on(table.userId)],
);

export const reminders = sqliteTable(
  'reminders',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull(),
    textSealed: text('text_sealed').notNull(),
    nextFireAt: integer('next_fire_at').notNull(),
    timeZone: text('time_zone').notNull(),
    locale: text('locale').notNull().default('pt'),
    recurrence: text('recurrence', { mode: 'json' }).$type<Recurrence | null>(),
    anchor: text('anchor', { mode: 'json' }).$type<{ day: number; hour: number; minute: number } | null>(),
    status: text('status').notNull().default('active'),
    lastFiredAt: integer('last_fired_at'),
    snoozeAt: integer('snooze_at'),
    createdAt: integer('created_at').notNull(),
  },
  (table) => [
    index('reminders_status_next_fire_idx').on(table.status, table.nextFireAt),
    index('reminders_snooze_idx').on(table.snoozeAt).where(pendingSnooze(table)),
    index('reminders_user_idx').on(table.userId),
  ],
);

export const scheduledMessages = sqliteTable(
  'scheduled_messages',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull(),
    roomId: text('room_id').notNull(),
    messageId: text('message_id').notNull().unique(),
    cardId: text('card_id').notNull().unique(),
    previewSealed: text('preview_sealed').notNull(),
    payload: text('payload', { mode: 'json' }).notNull().$type<{ content: string; type: 'text'; keyId: string }>(),
    locale: text('locale').notNull().default('pt'),
    timeZone: text('time_zone').notNull(),
    sendAt: integer('send_at').notNull(),
    status: text('status').notNull().default('pending'),
    failureReason: text('failure_reason'),
    claimedAt: integer('claimed_at'),
    createdAt: integer('created_at').notNull(),
  },
  (table) => [index('scheduled_messages_status_send_idx').on(table.status, table.sendAt), index('scheduled_messages_user_idx').on(table.userId)],
);
