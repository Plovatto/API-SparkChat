import { Router } from 'express';
import { createCallRouter, type CallDeclineHandler } from '../modules/calls/call.routes.js';
import { createGifRouter, type GifProvider } from '../modules/gifs/index.js';
import { createAvatarRouter } from '../modules/avatars/index.js';
import { createGroupCallRouter, type GroupCallMediaRoutes } from '../modules/group-calls/index.js';
import { createLinkPreviewRouter, type LinkPreviewService } from '../modules/link-preview/index.js';
import { createMessageRouter } from '../modules/messages/index.js';
import { createUserRouter, type LoginRateLimiter, type SessionRevocationNotifier, type UserService } from '../modules/users/index.js';
import type { ObjectStorage } from '../storage/object-storage.js';
import type { StorageQuota } from '../storage/storage-quota.js';
import type { UploadRegistry } from '../storage/upload-registry.js';

export interface ApiRouterDeps {
  userService: UserService;
  loginRateLimiter: LoginRateLimiter;
  sessionRevocations: SessionRevocationNotifier;
  linkPreviewService: LinkPreviewService;
  objectStorage: ObjectStorage;
  storageQuota: StorageQuota;
  uploadRegistry: UploadRegistry;
  gifProvider?: GifProvider | null;
  callDecline?: CallDeclineHandler;
  groupCallMedia?: GroupCallMediaRoutes;
}

export function createApiRouter(deps: ApiRouterDeps): Router {
  const router = Router();

  router.use('/users', createUserRouter(deps.userService, deps.loginRateLimiter, deps.sessionRevocations));
  router.use('/messages', createMessageRouter(deps.userService, deps.objectStorage, deps.storageQuota, deps.uploadRegistry));
  router.use('/avatars', createAvatarRouter(deps.userService, deps.objectStorage, deps.storageQuota, deps.uploadRegistry));
  router.use('/link-preview', createLinkPreviewRouter(deps.userService, deps.linkPreviewService));
  router.use('/gifs', createGifRouter(deps.userService, deps.gifProvider ?? null));
  if (deps.callDecline) {
    router.use('/calls', createCallRouter(deps.callDecline));
  }
  if (deps.groupCallMedia) {
    router.use('/group-calls', createGroupCallRouter(deps.userService, deps.groupCallMedia));
  }

  return router;
}
