import ExternalAPI from '@server/api/externalapi';
import { MediaStatus, MediaType } from '@server/constants/media';
import Media from '@server/entity/Media';
import { MediaRequest } from '@server/entity/MediaRequest';
import Season from '@server/entity/Season';
import SeasonRequest from '@server/entity/SeasonRequest';
import { User } from '@server/entity/User';
import notificationManager, { Notification } from '@server/lib/notifications';
import type { NotificationPayload } from '@server/lib/notifications/agents/agent';
import { MediaRequestSubscriber } from '@server/subscriber/MediaRequestSubscriber';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { UpdateEvent } from 'typeorm';

for (const type of [MediaType.MOVIE, MediaType.TV]) {
  for (const available of [false, true]) {
    it(`uses basic ${type} metadata for ${available ? 'available' : 'pending'} notifications`, async (t) => {
      const get = t.mock.method(
        ExternalAPI.prototype as unknown as {
          get: (
            url: string,
            config: { params: Record<string, unknown> }
          ) => Promise<unknown>;
        },
        'get',
        async () => ({
          title: 'Test Movie',
          name: 'Test Series',
          release_date: '2020-01-01',
          first_air_date: '2021-01-01',
          overview: 'A short overview',
          poster_path: '/poster.jpg',
        })
      );
      const notify = t.mock.method(
        notificationManager,
        'sendNotification',
        () => undefined
      );
      const media = new Media({
        id: 1,
        tmdbId: available ? 9823711 : 9823710,
        mediaType: type,
        status: MediaStatus.AVAILABLE,
        seasons: [
          new Season({ seasonNumber: 1, status: MediaStatus.AVAILABLE }),
        ],
      });
      const entity = new MediaRequest({
        type,
        media,
        requestedBy: new User({ id: 1 }),
        seasons: [new SeasonRequest({ seasonNumber: 1 })],
      });
      if (available) {
        const subscriber = new MediaRequestSubscriber() as unknown as {
          notifyAvailableMovie: (
            entity: MediaRequest,
            event: UpdateEvent<MediaRequest>
          ) => Promise<void>;
          notifyAvailableSeries: (
            entity: MediaRequest,
            event: UpdateEvent<MediaRequest>
          ) => Promise<void>;
        };
        const event = {
          manager: { findOne: async () => media },
        } as unknown as UpdateEvent<MediaRequest>;
        await (type === MediaType.MOVIE
          ? subscriber.notifyAvailableMovie(entity, event)
          : subscriber.notifyAvailableSeries(entity, event));
      } else {
        await MediaRequest.sendNotification(
          entity,
          media,
          Notification.MEDIA_PENDING
        );
      }
      assert.equal(notify.mock.callCount(), 1);
      const [, payload] = notify.mock.calls[0].arguments as unknown as [
        Notification,
        NotificationPayload,
      ];
      assert.equal(
        payload.subject,
        type === MediaType.MOVIE ? 'Test Movie (2020)' : 'Test Series (2021)'
      );
      assert.equal(payload.message, 'A short overview');
      assert.match(payload.image ?? '', /\/poster\.jpg$/);
      if (type === MediaType.TV) assert.equal(payload.extra?.[0].value, '1');
      const [endpoint, config] = get.mock.calls[0].arguments as unknown as [
        string,
        { params: Record<string, unknown> },
      ];
      assert.equal(endpoint, `/${type}/${media.tmdbId}`);
      assert.ok(!('append_to_response' in config.params));
    });
  }
}
