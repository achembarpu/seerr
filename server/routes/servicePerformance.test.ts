import {
  getSettings,
  type RadarrSettings,
  type SonarrSettings,
} from '@server/lib/settings';
import express from 'express';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import request from 'supertest';
import serviceRoutes from './service';

for (const [service, version] of [
  ['radarr', '4'],
  ['sonarr', '3'],
  ['sonarr', '4'],
] as const) {
  it(`loads ${service} ${version} request settings concurrently`, async (t) => {
    let inFlight = 0;
    let maxInFlight = 0;
    const paths: string[] = [];
    const remote = http.createServer(async (req, res) => {
      const path = req.url?.split('?')[0] ?? '';
      paths.push(path);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await delay(40);
      inFlight--;
      res.setHeader('Content-Type', 'application/json');
      const body = path.endsWith('/system/status')
        ? { version: `${version}.0.0` }
        : path.endsWith('/qualityProfile')
          ? [{ id: 4, name: 'HD' }]
          : path.endsWith('/rootfolder')
            ? [{ id: 5, path: '/media', freeSpace: 10, totalSpace: 20 }]
            : path.endsWith('/languageprofile')
              ? [{ id: 6, name: 'English' }]
              : path.endsWith('/tag')
                ? [{ id: 7, label: 'test' }]
                : null;
      if (!body) res.statusCode = 404;
      res.end(JSON.stringify(body));
    });
    await new Promise<void>((resolve) =>
      remote.listen(0, '127.0.0.1', resolve)
    );
    t.after(
      () =>
        new Promise<void>((resolve, reject) =>
          remote.close((error) => (error ? reject(error) : resolve()))
        )
    );

    const settings = getSettings();
    const originalRadarr = settings.radarr;
    const originalSonarr = settings.sonarr;
    t.after(() => {
      settings.radarr = originalRadarr;
      settings.sonarr = originalSonarr;
    });
    const server = {
      id: 42,
      name: 'Test',
      hostname: '127.0.0.1',
      port: (remote.address() as AddressInfo).port,
      apiKey: 'test',
      baseUrl: '',
      useSsl: false,
      is4k: false,
      isDefault: true,
      activeDirectory: '/media',
      activeProfileId: 4,
      tags: [],
    };
    if (service === 'radarr')
      settings.radarr = [server as unknown as RadarrSettings];
    else settings.sonarr = [server as unknown as SonarrSettings];

    const app = express();
    app.use('/service', serviceRoutes);
    const response = await request(app)
      .get(`/service/${service}/42`)
      .expect(200);
    assert.deepEqual(response.body.profiles, [{ id: 4, name: 'HD' }]);
    assert.deepEqual(response.body.rootFolders, [
      { id: 5, path: '/media', freeSpace: 10, totalSpace: 20 },
    ]);
    assert.deepEqual(response.body.tags, [{ id: 7, label: 'test' }]);
    assert.ok(maxInFlight >= (service === 'sonarr' ? 4 : 3));
    const languageRequests = paths.filter((path) =>
      path.endsWith('/languageprofile')
    );
    assert.equal(
      languageRequests.length,
      service === 'sonarr' && version === '3' ? 1 : 0
    );
    if (service === 'sonarr') {
      assert.deepEqual(
        response.body.languageProfiles,
        version === '3' ? [{ id: 6, name: 'English' }] : null
      );
    }
  });
}
