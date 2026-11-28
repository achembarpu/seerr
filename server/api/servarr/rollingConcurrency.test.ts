import assert from 'node:assert/strict';
import { it } from 'node:test';

import RadarrAPI from '@server/api/servarr/radarr';
import SonarrAPI from '@server/api/servarr/sonarr';
import type { AxiosInstance } from 'axios';

for (const [name, Api] of [
  ['Radarr', RadarrAPI],
  ['Sonarr', SonarrAPI],
] as const) {
  it(`shares concurrent cold ${name} profile lookups`, async () => {
    let calls = 0;
    const clients = Array.from({ length: 10 }, () => {
      const client = new Api({
        url: `http://${name.toLowerCase()}.example.test/api/v3`,
        apiKey: 'test-api-key',
      });
      const axios = (client as unknown as { axios: AxiosInstance }).axios;
      axios.defaults.adapter = async (config) => {
        calls++;
        await new Promise((resolve) => setTimeout(resolve, 30));
        return {
          data: [{ id: 1, name: 'HD' }],
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
        };
      };
      return client;
    });
    const results = await Promise.all(
      clients.map((client) => client.getProfiles())
    );
    assert.equal(calls, 1);
    assert.equal(results.length, 10);
    assert.ok(results.every((profiles) => profiles[0].name === 'HD'));
    results[0][0].name = 'changed';
    assert.equal(results[1][0].name, 'HD');
  });
}
