import type { Server, Socket } from 'socket.io';
import type { Locale } from '../lib/locale.js';
import type { AvatarClientToServerEvents, AvatarServerToClientEvents } from '../modules/avatars/index.js';
import type { CallClientToServerEvents, CallServerToClientEvents } from '../modules/calls/index.js';
import type { GroupCallClientToServerEvents, GroupCallServerToClientEvents } from '../modules/group-calls/index.js';
import type { MessageClientToServerEvents, MessageServerToClientEvents } from '../modules/messages/index.js';
import type { PushClientToServerEvents, PushServerToClientEvents } from '../modules/push/index.js';
import type { TransparencyClientToServerEvents, TransparencyServerToClientEvents } from '../modules/transparency/index.js';
import type { RoomClientToServerEvents, RoomServerToClientEvents } from '../modules/rooms/index.js';
import type { AuthMethod, UserClientToServerEvents, UserServerToClientEvents } from '../modules/users/index.js';

export type ServerToClientEvents = UserServerToClientEvents &
  RoomServerToClientEvents &
  MessageServerToClientEvents &
  CallServerToClientEvents &
  GroupCallServerToClientEvents &
  PushServerToClientEvents &
  AvatarServerToClientEvents &
  TransparencyServerToClientEvents;

export type ClientToServerEvents = UserClientToServerEvents &
  RoomClientToServerEvents &
  MessageClientToServerEvents &
  CallClientToServerEvents &
  GroupCallClientToServerEvents &
  PushClientToServerEvents &
  AvatarClientToServerEvents &
  TransparencyClientToServerEvents;

export type InterServerEvents = Record<string, never>;

export interface SocketData {
  userId?: string;
  authMethod?: AuthMethod;
  sessionId?: string;
  locale?: Locale;
  timeZone?: string;
  hidden?: boolean;
  inattentive?: boolean;
  sessionRevoked?: boolean;
}

export type AppServer = Server<ClientToServerEvents, ServerToClientEvents, InterServerEvents, SocketData>;

export type AppSocket = Socket<ClientToServerEvents, ServerToClientEvents, InterServerEvents, SocketData>;
