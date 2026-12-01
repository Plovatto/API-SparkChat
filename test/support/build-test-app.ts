import { createApp } from '@/app.js';
import type { GifProvider } from '@/modules/gifs/index.js';
import type { GroupCallMediaRoutes } from '@/modules/group-calls/index.js';
import { LinkPreviewRepository, LinkPreviewService, type LinkPreviewFetcher } from '@/modules/link-preview/index.js';
import {
  LoginRateLimiter,
  SessionRevocationNotifier,
  SessionSignatureVerifier,
  UserRepository,
  UserService,
  UserSessionRepository,
  type SessionSignatureMode,
} from '@/modules/users/index.js';
import { InMemoryObjectStorage, type ObjectStorage } from '@/storage/object-storage.js';
import { StorageQuota } from '@/storage/storage-quota.js';
import { StorageUsageRepository } from '@/storage/storage-usage.repository.js';
import { UploadRegistry } from '@/storage/upload-registry.js';
import { createTestDb } from './create-test-db.js';
import { TEST_RECOVERY_FILE_SECRET } from './test-constants.js';

const noopLinkPreviewFetcher: LinkPreviewFetcher = {
  fetchMetadata: () => Promise.resolve(null),
};

export async function buildTestApp(
  options: {
    linkPreviewFetcher?: LinkPreviewFetcher;
    objectStorage?: ObjectStorage;
    storageQuota?: StorageQuota;
    gifProvider?: GifProvider | null;
    signatureMode?: SessionSignatureMode;
    groupCallMedia?: (db: Awaited<ReturnType<typeof createTestDb>>) => GroupCallMediaRoutes;
  } = {},
) {
  const db = await createTestDb();
  const userRepository = new UserRepository(db);
  const userSessionRepository = new UserSessionRepository(db);
  const userService = new UserService(
    userRepository,
    userSessionRepository,
    TEST_RECOVERY_FILE_SECRET,
    new SessionSignatureVerifier(options.signatureMode ?? 'bound'),
  );
  const loginRateLimiter = new LoginRateLimiter();
  const sessionRevocations = new SessionRevocationNotifier();
  const linkPreviewRepository = new LinkPreviewRepository(db);
  const linkPreviewService = new LinkPreviewService(
    linkPreviewRepository,
    options.linkPreviewFetcher ?? noopLinkPreviewFetcher,
    TEST_RECOVERY_FILE_SECRET,
  );
  const objectStorage = options.objectStorage ?? new InMemoryObjectStorage();
  const storageUsageRepository = new StorageUsageRepository(db);
  const storageQuota = options.storageQuota ?? new StorageQuota(storageUsageRepository);
  const uploadRegistry = new UploadRegistry(db);
  const app = createApp({
    userService,
    loginRateLimiter,
    sessionRevocations,
    linkPreviewService,
    objectStorage,
    storageQuota,
    uploadRegistry,
    gifProvider: options.gifProvider ?? null,
    ...(options.groupCallMedia ? { groupCallMedia: options.groupCallMedia(db) } : {}),
  });

  return {
    app,
    userService,
    userRepository,
    userSessionRepository,
    loginRateLimiter,
    sessionRevocations,
    linkPreviewRepository,
    linkPreviewService,
    objectStorage,
    storageQuota,
    uploadRegistry,
  };
}
