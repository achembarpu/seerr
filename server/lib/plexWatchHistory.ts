import type { PlexPlayback } from '@server/api/plexapi';
import PlexAPI from '@server/api/plexapi';
import { MediaServerType } from '@server/constants/server';
import { getRepository } from '@server/datasource';
import Media from '@server/entity/Media';
import type { WatchedTitle } from '@server/entity/PlexWatchHistory';
import { PlexWatchHistory } from '@server/entity/PlexWatchHistory';
import { User } from '@server/entity/User';
import type { PlexWatchHistoryStatus } from '@server/interfaces/api/userSettingsInterfaces';
import { getSettings } from '@server/lib/settings';
import { recommendationKey } from '@server/lib/smartSearch/recommendations';
import logger from '@server/logger';
import { randomUUID } from 'node:crypto';
import { In } from 'typeorm';

const hour = 60 * 60 * 1000;
const retentionSeconds = (90 * 24 * hour) / 1000;
const overlapSeconds = 5 * 60;
const pageSize = 100;

type PlayedItem = { type: WatchedTitle['type']; key: string; viewedAt: number };

function recentTitles(titles: WatchedTitle[], now = Date.now()) {
  return titles.filter(
    ({ viewedAt }) => viewedAt >= now / 1000 - retentionSeconds
  );
}

function mergeTitles(
  old: WatchedTitle[],
  incoming: WatchedTitle[],
  now: number
) {
  const titles = new Map<string, WatchedTitle>();
  for (const item of recentTitles([...old, ...incoming], now)) {
    const key = recommendationKey(item.type, item.id);
    const previous = titles.get(key);
    if (!previous || item.viewedAt > previous.viewedAt) titles.set(key, item);
  }
  return [...titles.values()].sort((a, b) => b.viewedAt - a.viewedAt);
}

function playedItem(play: PlexPlayback): PlayedItem | undefined {
  const showKey =
    play.grandparentRatingKey ??
    /^\/library\/metadata\/(\d+)(?:\/children)?$/.exec(
      play.grandparentKey ?? ''
    )?.[1];
  const type =
    play.type === 'movie'
      ? 'movie'
      : play.type === 'episode'
        ? 'tv'
        : undefined;
  const key = type === 'movie' ? String(play.ratingKey) : String(showKey);
  if (type && /^\d+$/.test(key)) return { type, key, viewedAt: play.viewedAt };
}

async function readPlays(
  plex: PlexAPI,
  accountId: number,
  libraries: ReadonlySet<string>,
  since: number,
  now: number,
  signal: AbortSignal
): Promise<PlayedItem[]> {
  const plays = new Map<string, PlayedItem>();
  let offset = 0;
  while (true) {
    signal.throwIfAborted();
    const page = await plex.getPlaybackHistory(
      accountId,
      since,
      offset,
      pageSize,
      signal
    );
    const metadata = page.Metadata ?? [];
    if (
      !Array.isArray(metadata) ||
      page.size !== metadata.length ||
      metadata.length > pageSize ||
      (page.offset !== undefined && page.offset !== offset)
    )
      throw new Error('Plex returned an invalid playback history page');
    for (const play of metadata) {
      // Owner tokens can see the entire server. Reject an unscoped response.
      if (Number(play.accountID) !== accountId)
        throw new Error(
          'Plex returned playback history for a different account'
        );
      if (
        !Number.isFinite(play.viewedAt) ||
        play.viewedAt < since ||
        play.viewedAt > now ||
        !libraries.has(String(play.librarySectionID))
      )
        continue;
      const item = playedItem(play);
      if (item) {
        const key = recommendationKey(item.type, item.key);
        if ((plays.get(key)?.viewedAt ?? 0) < item.viewedAt)
          plays.set(key, item);
      }
    }
    offset += metadata.length;
    if (
      !metadata.length ||
      (page.totalSize === undefined
        ? metadata.length < pageSize
        : offset >= page.totalSize)
    )
      break;
  }
  return [...plays.values()];
}

async function resolveTitles(
  plex: PlexAPI,
  items: PlayedItem[],
  signal: AbortSignal
) {
  const media = getRepository(Media);
  const mapped = new Map<string, string>();
  for (let offset = 0; offset < items.length; offset += pageSize) {
    signal.throwIfAborted();
    const keys = In(
      items.slice(offset, offset + pageSize).map(({ key }) => key)
    );
    const rows = await media.find({
      where: [{ ratingKey: keys }, { ratingKey4k: keys }],
      select: {
        ratingKey: true,
        ratingKey4k: true,
        mediaType: true,
        tmdbId: true,
      },
      loadEagerRelations: false,
    });
    for (const { ratingKey, ratingKey4k, mediaType, tmdbId } of rows) {
      if (tmdbId <= 0 || (mediaType !== 'movie' && mediaType !== 'tv'))
        continue;
      for (const key of [ratingKey, ratingKey4k])
        if (key) mapped.set(recommendationKey(mediaType, key), String(tmdbId));
    }
  }
  const missing = items.filter(
    ({ type, key }) => !mapped.has(recommendationKey(type, key))
  );
  for (let offset = 0; offset < missing.length; offset += 4) {
    signal.throwIfAborted();
    await Promise.all(
      missing.slice(offset, offset + 4).map(async ({ type, key }) => {
        try {
          const item = await plex.getMetadata(key, {
            includeGuids: true,
            signal,
          });
          if (
            !item ||
            (type === 'movie' ? item.type !== 'movie' : item.type !== 'show')
          )
            return;
          const id = [item.guid, ...(item.Guid ?? []).map(({ id }) => id)]
            .map(
              (guid) =>
                /^(?:tmdb|com\.plexapp\.agents\.themoviedb):\/\/(\d+)(?:\?|$)/.exec(
                  guid ?? ''
                )?.[1]
            )
            .find((id) => id && Number(id) > 0);
          if (id) mapped.set(recommendationKey(type, key), id);
        } catch (error) {
          if (error?.response?.status !== 404) throw error;
        }
      })
    );
  }
  return items.flatMap(({ type, key, viewedAt }): WatchedTitle[] => {
    const id = mapped.get(recommendationKey(type, key));
    return id ? [{ type, id, viewedAt }] : [];
  });
}

export class PlexWatchHistorySync {
  private readonly indexingRevoked = new Set<(userId: number) => void>();
  private readonly indexingEnabled = new Set<(userId: number) => void>();
  private readonly revokingIndexing = new Set<number>();
  private readonly active = new Map<
    number,
    { controller: AbortController; done: Promise<void> }
  >();
  private timer?: NodeJS.Timeout;
  private paused = false;

  private async user(userId: number) {
    return getRepository(User).findOne({
      where: { id: userId },
      select: { id: true, plexId: true, plexUsername: true, plexToken: true },
      loadEagerRelations: false,
    });
  }

  private linked(user: Pick<User, 'plexId' | 'plexUsername'> | null) {
    const settings = getSettings();
    const serverId = settings.plex.machineId;
    return settings.main.mediaServerType === MediaServerType.PLEX &&
      user?.plexId &&
      user.plexUsername &&
      serverId
      ? { plexId: user.plexId, serverId }
      : undefined;
  }

  private matches(
    profile: PlexWatchHistory,
    identity: ReturnType<PlexWatchHistorySync['linked']>
  ) {
    return (
      profile.plexId === identity?.plexId &&
      profile.serverId === identity.serverId
    );
  }

  async status(userId: number): Promise<PlexWatchHistoryStatus> {
    const user = await this.user(userId);
    const identity = this.linked(user);
    const profile =
      identity && (await getRepository(PlexWatchHistory).findOneBy({ userId }));
    const available = !!(identity && user?.plexToken);
    if (!profile || !this.matches(profile, identity))
      return {
        available,
        enabled: false,
        indexWithTmdb: false,
        state: 'off',
        count: 0,
      };
    return {
      available,
      enabled: true,
      indexWithTmdb: profile.indexWithTmdb,
      state: this.active.has(userId)
        ? 'syncing'
        : profile.failed
          ? 'error'
          : profile.lastSyncAt
            ? 'ready'
            : 'pending',
      lastSyncAt: profile.lastSyncAt ?? undefined,
      count: recentTitles(profile.titles).length,
    };
  }

  async enable(userId: number) {
    const user = await this.user(userId);
    const identity = this.linked(user);
    if (!identity || !user?.plexToken) return false;
    const repository = getRepository(PlexWatchHistory);
    const existing = await repository.findOneBy({ userId });
    if (!existing || !this.matches(existing, identity)) {
      if (existing) await this.disable(userId);
      await repository
        .createQueryBuilder()
        .insert()
        .values({
          userId,
          ...identity,
          revision: randomUUID(),
          lastSyncAt: null,
          failed: false,
          titles: [],
        })
        .orIgnore()
        .execute();
    }
    void this.sync(userId).catch(() => this.logFailure(userId));
    return true;
  }

  async disable(userId: number) {
    this.revokingIndexing.add(userId);
    try {
      this.revokeIndexing(userId);
      this.active.get(userId)?.controller.abort();
      await getRepository(PlexWatchHistory).delete({ userId });
    } finally {
      this.revokingIndexing.delete(userId);
    }
  }

  onIndexingRevoked(listener: (userId: number) => void): () => void {
    this.indexingRevoked.add(listener);
    return () => this.indexingRevoked.delete(listener);
  }

  onIndexingEnabled(listener: (userId: number) => void): () => void {
    this.indexingEnabled.add(listener);
    return () => this.indexingEnabled.delete(listener);
  }

  private revokeIndexing(userId: number): void {
    for (const listener of this.indexingRevoked) {
      try {
        listener(userId);
      } catch {
        logger.warn('Could not cancel watch history indexing', {
          label: 'Plex Watch History',
        });
      }
    }
  }

  private scheduleIndexing(userId: number): void {
    for (const listener of this.indexingEnabled) {
      try {
        listener(userId);
      } catch {
        logger.warn('Could not schedule watch history indexing', {
          label: 'Plex Watch History',
        });
      }
    }
  }

  async setIndexWithTmdb(userId: number, enabled: boolean): Promise<boolean> {
    const user = await this.user(userId);
    const identity = this.linked(user);
    const repository = getRepository(PlexWatchHistory);
    const profile = identity && (await repository.findOneBy({ userId }));
    if (!profile || !this.matches(profile, identity)) return false;
    if (!enabled) this.revokingIndexing.add(userId);
    try {
      if (!enabled) this.revokeIndexing(userId);
      const result = await repository.update(
        { userId, revision: profile.revision },
        { indexWithTmdb: enabled }
      );
      if (enabled && result.affected) this.scheduleIndexing(userId);
      return !!result.affected;
    } finally {
      if (!enabled) this.revokingIndexing.delete(userId);
    }
  }

  async indexingUsers(): Promise<number[]> {
    const profiles = await getRepository(PlexWatchHistory).find({
      where: { indexWithTmdb: true },
      select: { userId: true },
    });
    return profiles
      .map(({ userId }) => userId)
      .filter((userId) => !this.revokingIndexing.has(userId));
  }

  async indexableTitles(userId: number): Promise<WatchedTitle[]> {
    if (this.revokingIndexing.has(userId)) return [];
    const user = await this.user(userId);
    const identity = this.linked(user);
    const profile =
      identity && (await getRepository(PlexWatchHistory).findOneBy({ userId }));
    return !this.revokingIndexing.has(userId) &&
      profile?.indexWithTmdb &&
      this.matches(profile, identity)
      ? recentTitles(profile.titles)
      : [];
  }

  async titles(user: Pick<User, 'id' | 'plexId' | 'plexUsername'>) {
    const identity = this.linked(user);
    if (!identity) return [];
    const profile = await getRepository(PlexWatchHistory).findOneBy({
      userId: user.id,
    });
    return profile && this.matches(profile, identity)
      ? recentTitles(profile.titles)
      : [];
  }

  private logFailure(userId?: number) {
    logger.warn('Plex watch history sync failed', {
      label: 'Plex Watch History',
      userId,
    });
  }

  sync(userId: number): Promise<void> {
    const active = this.active.get(userId);
    if (active?.controller.signal.aborted)
      return active.done.catch(() => undefined).then(() => this.sync(userId));
    if (active) return active.done;
    if (this.paused) return Promise.resolve();
    const controller = new AbortController();
    const done = this.refresh(userId, controller.signal).finally(() =>
      this.active.delete(userId)
    );
    this.active.set(userId, { controller, done });
    return done;
  }

  private async refresh(userId: number, controller: AbortSignal) {
    const repository = getRepository(PlexWatchHistory);
    const profile = await repository.findOneBy({ userId });
    if (!profile) return;
    const user = await this.user(userId);
    const guard = { userId, revision: profile.revision };
    if (!this.matches(profile, this.linked(user))) {
      this.revokeIndexing(userId);
      await repository.delete(guard);
      return;
    }
    const started = Date.now();
    const now = Math.floor(started / 1000);
    const since = Math.max(
      now - retentionSeconds,
      profile.lastSyncAt
        ? Math.floor(Date.parse(profile.lastSyncAt) / 1000) - overlapSeconds
        : 0
    );
    controller.throwIfAborted();
    const worker = new AbortController();
    const signal = worker.signal;
    const cancel = () => worker.abort();
    controller.addEventListener('abort', cancel, { once: true });
    const deadline = setTimeout(cancel, 5 * 60 * 1000);
    try {
      const plexSettings = getSettings().plex;
      const owner = userId === 1 ? user : await this.user(1);
      if (!owner?.plexToken || !user?.plexToken || !user.plexUsername)
        throw new Error('Missing Plex credentials');
      const ownerClient = new PlexAPI({
        plexToken: owner.plexToken,
        plexSettings,
        timeout: 8000,
      });
      const plex =
        userId === 1
          ? ownerClient
          : new PlexAPI({
              plexToken: user.plexToken,
              plexSettings,
              timeout: 8000,
            });
      const status = await ownerClient.getStatus(signal);
      if (status.MediaContainer.machineIdentifier !== profile.serverId)
        throw new Error(
          'The Plex server identity does not match the linked server'
        );
      const accountId = await ownerClient.getHistoryAccountId(
        user.plexUsername,
        signal
      );
      const sections = new Set(
        plexSettings.libraries
          .filter(({ enabled }) => enabled)
          .map(({ id }) => String(id))
      );
      const plays = await readPlays(
        plex,
        accountId,
        sections,
        since,
        now,
        signal
      );
      const titles = await resolveTitles(plex, plays, signal);
      signal.throwIfAborted();
      if (!this.matches(profile, this.linked(await this.user(userId)))) return;
      await repository.update(guard, {
        titles: mergeTitles(profile.titles, titles, started),
        lastSyncAt: new Date(started).toISOString(),
        failed: false,
      });
      if (titles.length && (await this.indexableTitles(userId)).length)
        this.scheduleIndexing(userId);
    } catch {
      if (controller.aborted) return;
      await repository.update(guard, {
        failed: true,
        titles: recentTitles(profile.titles),
      });
      this.logFailure(userId);
    } finally {
      controller.removeEventListener('abort', cancel);
      clearTimeout(deadline);
    }
  }

  private async syncDue(scheduled = false) {
    const profiles = await getRepository(PlexWatchHistory).find({
      select: { userId: true, lastSyncAt: true, failed: true },
    });
    for (const profile of profiles) {
      if (this.paused) break;
      if (
        scheduled ||
        profile.failed ||
        !profile.lastSyncAt ||
        Date.now() - Date.parse(profile.lastSyncAt) >= hour
      )
        await this.sync(profile.userId).catch(() =>
          this.logFailure(profile.userId)
        );
    }
  }

  start() {
    if (this.timer) return;
    this.paused = false;
    const tick = (scheduled = false) =>
      void this.syncDue(scheduled).catch(() => this.logFailure());
    this.timer = setInterval(() => tick(true), hour);
    this.timer.unref();
    tick();
  }

  async close() {
    this.paused = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    const active = [...this.active.values()];
    for (const { controller } of active) controller.abort();
    await Promise.allSettled(active.map(({ done }) => done));
  }
}

export default new PlexWatchHistorySync();
