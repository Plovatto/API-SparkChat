import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Server } from 'socket.io';
import { io as connectClient, type Socket as ClientSocket } from 'socket.io-client';
import type { ScheduleTimer } from '@/lib/keyed-timers.js';
import { getSodium } from '@/modules/ai/ai.crypto.js';
import { buildAssistantIdentity } from '@/modules/ai/ai.identity.js';
import { AiRouter } from '@/modules/ai/ai.provider.js';
import { AiService } from '@/modules/ai/ai.service.js';
import { AiUsageLimiter, AiUsageRepository } from '@/modules/ai/ai.usage-limiter.js';
import { CallBudget, CallRateLimiter, CallRepository, CallService, type GroupCallBridge, type TurnProvider } from '@/modules/calls/index.js';
import { createGroupCallBridge, GroupCallRepository, GroupCallService } from '@/modules/group-calls/index.js';
import { RealtimeCommitmentRepository, RealtimeQuota } from '@/modules/realtime-quota/index.js';
import { PushRateLimiter, PushRepository, PushService, type PushSender } from '@/modules/push/index.js';
import { MessageRateLimiter, RecordingService, RoomPresenceService, TypingService } from '@/modules/messages/index.js';
import { RoomActionRateLimiter } from '@/modules/rooms/index.js';
import { LoginRateLimiter, SessionRevocationNotifier } from '@/modules/users/index.js';
import type { AppServer } from '@/sockets/events.js';
import { hasAttentiveUserSocket } from '@/sockets/user-sockets.js';
import { registerSocketHandlers } from '@/sockets/index.js';
import { SOCKET_MAX_HTTP_BUFFER_SIZE, SOCKET_PER_MESSAGE_DEFLATE } from '@/sockets/socket-options.js';
import type { SocketConnectionLimits } from '@/sockets/connection-limits.js';
import type { SocketEventBudgets } from '@/sockets/socket-rate-limit.js';
import { buildRoomService } from './build-room-service.js';
import { FakeSfu } from './fake-sfu.js';
import { RecordingGroupCallMedia, RecordingSfuLeases } from './recording-group-call-media.js';
import { buildTransparency } from './build-transparency.js';
import { establishFakeGeneration, newKeyId, TEST_KEY_ID } from './room-keys.js';
import { TEST_V2_SIGNUP } from './test-constants.js';

export const TEST_PUSH_PUBLIC_KEY = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 7)]).toString('base64url');

export const TEST_PASSWORD = 'correct-horse-battery-staple-0123456789abcd';

export type TestClient = ClientSocket;

export interface SocketHarnessOptions {
  messageRateLimiter?: MessageRateLimiter;
  roomRateLimiter?: RoomActionRateLimiter;
  connectionStateRecovery?: boolean;
  socketEventBudgets?: SocketEventBudgets;
  socketConnectionLimits?: SocketConnectionLimits;
  loginRateLimiter?: LoginRateLimiter;
  calls?: {
    turnProvider?: TurnProvider;
    now?: () => number;
    enabled?: boolean;
    measuredBytes?: () => number;
    schedule?: ScheduleTimer;
    groups?: (db: Awaited<ReturnType<typeof buildRoomService>>['db']) => GroupCallBridge;
  };
  groups?: { enabled: boolean; withoutMedia?: boolean };
  push?: { sender?: PushSender; publicKey?: string; limiter?: PushRateLimiter };
  transparency?: boolean;
  scheduledMessages?: NonNullable<Parameters<typeof registerSocketHandlers>[1]['scheduledMessages']>;
}

export async function startSocketHarness(options: SocketHarnessOptions = {}) {
  const services = await buildRoomService();
  const sodium = await getSodium();
  const keyPair = sodium.crypto_box_keypair();
  const aiService = new AiService(
    await buildAssistantIdentity('assistant-not-in-tests', keyPair.privateKey),
    services.roomKeyRepository,
    services.messageService,
    new TypingService(),
    new RoomPresenceService(),
    new AiRouter([{ generate: () => Promise.resolve({ text: 'ok', calls: [] }) }]),
    new AiUsageLimiter(new AiUsageRepository(services.db)),
    services.objectStorage,
    services.userService,
  );

  const httpServer = createServer();
  const io: AppServer = new Server(
    httpServer,
    {
      maxHttpBufferSize: SOCKET_MAX_HTTP_BUFFER_SIZE,
      perMessageDeflate: SOCKET_PER_MESSAGE_DEFLATE,
      ...(options.connectionStateRecovery ? { connectionStateRecovery: { maxDisconnectionDuration: 60_000, skipMiddlewares: true } } : {}),
    },
  );
  const typingService = new TypingService();
  const recordingService = new RecordingService();
  const presenceService = new RoomPresenceService();
  const sessionRevocations = new SessionRevocationNotifier();
  const clock = options.calls?.now ?? Date.now;
  const callRepository = new CallRepository(services.db);
  const realtimeQuota = new RealtimeQuota(new RealtimeCommitmentRepository(services.db), {
    now: clock,
    meter: { measuredBytes: () => Promise.resolve(options.calls?.measuredBytes?.() ?? 0) },
  });
  const callBudget = new CallBudget(realtimeQuota, clock);
  const pushRepository = new PushRepository(services.db);
  const pushService = new PushService({
    publicKey: options.push?.sender ? (options.push.publicKey ?? TEST_PUSH_PUBLIC_KEY) : null,
    sender: options.push?.sender ?? null,
    repository: pushRepository,
    limiter: options.push?.limiter ?? new PushRateLimiter(clock),
    hasVisibleClient: (userId) => hasAttentiveUserSocket(io, userId),
    now: clock,
  });
  const callRateLimiter = new CallRateLimiter(clock);
  const groupCallRepository = new GroupCallRepository(services.db);
  const groupsEnabled = options.groups?.enabled ?? false;
  const groupSfu = new FakeSfu();
  const groupMedia = options.groups?.withoutMedia
    ? null
    : new RecordingGroupCallMedia(groupCallRepository, groupSfu, new RecordingSfuLeases(realtimeQuota, callBudget, groupCallRepository, clock), callBudget, { now: clock });
  const groupBridge = options.calls?.groups ? options.calls.groups(services.db) : createGroupCallBridge(groupCallRepository, groupsEnabled);
  const callService = new CallService(
    io,
    callRepository,
    services.roomService,
    services.messageService,
    callBudget,
    callRateLimiter,
    options.calls?.turnProvider ?? null,
    {
      now: clock,
      push: pushService,
      ...(options.calls?.enabled === undefined ? {} : { enabled: options.calls.enabled }),
      groups: groupBridge,
      ...(options.calls?.schedule ? { schedule: options.calls.schedule } : {}),
    },
  );
  const groupCallService = new GroupCallService(
    io,
    groupCallRepository,
    services.roomService,
    services.userService,
    callService,
    callBudget,
    groupMedia,
    callRateLimiter,
    options.calls?.turnProvider ?? null,
    { enabled: groupsEnabled, now: clock, push: pushService, ...(options.calls?.schedule ? { schedule: options.calls.schedule } : {}) },
  );
  if (!options.calls?.groups) {
    groupBridge.onCallEnded = (call) => groupCallService.onCallEnded(call);
  }
  const transparency = options.transparency ? buildTransparency(services.db, services.userRepository, services.userService) : null;
  registerSocketHandlers(io, {
    userService: services.userService,
    roomService: services.roomService,
    messageService: services.messageService,
    typingService,
    recordingService,
    presenceService,
    loginRateLimiter: options.loginRateLimiter ?? new LoginRateLimiter(),
    sessionRevocations,
    messageRateLimiter: options.messageRateLimiter ?? new MessageRateLimiter(),
    roomRateLimiter: options.roomRateLimiter ?? new RoomActionRateLimiter(),
    roomKeyRepository: services.roomKeyRepository,
    aiService,
    ...(options.scheduledMessages ? { scheduledMessages: options.scheduledMessages } : {}),
    callService,
    groupCallService,
    pushService,
    avatarService: services.avatarService,
    transparencyService: transparency?.service ?? null,
    ...(options.socketEventBudgets ? { socketEventBudgets: options.socketEventBudgets } : {}),
    ...(options.socketConnectionLimits ? { socketConnectionLimits: options.socketConnectionLimits } : {}),
  });

  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const { port } = httpServer.address() as AddressInfo;
  const clients: TestClient[] = [];

  async function connect(auth: Record<string, unknown> = {}): Promise<TestClient> {
    const client = connectClient(`http://127.0.0.1:${port}`, { transports: ['websocket'], forceNew: true, reconnection: false, auth });
    clients.push(client);
    await new Promise<void>((resolve, reject) => {
      client.once('connect', () => resolve());
      client.once('connect_error', reject);
    });
    return client;
  }

  async function createAccount(nickname: string) {
    const { user, sessionToken, sessionId } = await services.userService.registerAccount({ nickname, avatar: 0, password: TEST_PASSWORD, ...TEST_V2_SIGNUP });
    return { user, sessionToken, sessionId };
  }

  async function resume(client: TestClient, userId: string, sessionToken: string): Promise<void> {
    const resumed = waitForEvent(client, 'user:resumed');
    client.emit('user:join', { mode: 'resume', userId, sessionToken });
    await resumed;
  }

  async function connectAs(account: { user: { id: string }; sessionToken: string }, auth: Record<string, unknown> = {}): Promise<TestClient> {
    const client = await connect(auth);
    await resume(client, account.user.id, account.sessionToken);
    return client;
  }

  async function establishRoomKey(roomId: string): Promise<string> {
    const room = await services.roomService.getRoomById(roomId);
    if (!room?.participants[0]) {
      throw new Error('room without participants');
    }
    const epoch = (room.currentEpoch ?? 0) + 1;
    const keyId = epoch === 1 ? TEST_KEY_ID : newKeyId();
    return establishFakeGeneration(services.roomKeyRepository, roomId, room.participants[0], room.participants, keyId, epoch);
  }

  async function close(): Promise<void> {
    for (const client of clients) {
      client.disconnect();
    }
    await new Promise<void>((resolve) => {
      void io.close(() => resolve());
    });
  }

  return { ...services, transparency, io, port, callService, callRepository, groupCallService, groupCallRepository, groupMedia, groupSfu, realtimeQuota, pushService, pushRepository, callBudget, sessionRevocations, typingService, recordingService, presenceService, connect, connectAs, createAccount, resume, establishRoomKey, close };
}

export function waitForEvent<T = unknown>(
  client: TestClient,
  event: string,
  predicate: (payload: T) => boolean = () => true,
  timeoutMs = 3000,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      client.off(event, listener);
      reject(new Error(`timed out waiting for ${event}`));
    }, timeoutMs);
    const listener = (payload: T) => {
      if (!predicate(payload)) {
        return;
      }
      clearTimeout(timer);
      client.off(event, listener);
      resolve(payload);
    };
    client.on(event, listener);
  });
}

export function collectEvents<T = unknown>(client: TestClient, event: string): T[] {
  const received: T[] = [];
  client.on(event, (payload: T) => received.push(payload));
  return received;
}

export function waitForDisconnect(client: TestClient, timeoutMs = 3000): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    if (client.disconnected) {
      resolve('already disconnected');
      return;
    }
    const timer = setTimeout(() => reject(new Error('timed out waiting for disconnect')), timeoutMs);
    client.once('disconnect', (reason) => {
      clearTimeout(timer);
      resolve(reason);
    });
  });
}

export async function roundTrip(client: TestClient): Promise<void> {
  const done = waitForEvent(client, 'e2e:my-keys');
  client.emit('e2e:get-my-keys');
  await done;
}

export function settle(ms = 100): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
