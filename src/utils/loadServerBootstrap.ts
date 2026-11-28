import type { PublicSettingsResponse } from '@server/interfaces/api/settingsInterfaces';
import axios from 'axios';

export async function loadServerBootstrap<User>(
  baseUrl: string,
  cookie?: string
) {
  // The settings and session lookups are independent. Attach the rejection
  // handler immediately because a settings failure can finish first.
  const userRequest = cookie
    ? axios
        .get<User>(`${baseUrl}/api/v1/auth/me`, { headers: { cookie } })
        .then(
          (response) => response.data,
          () => undefined
        )
    : Promise.resolve(undefined);
  const settings = await axios
    .get<PublicSettingsResponse>(`${baseUrl}/api/v1/settings/public`)
    .then((response) => response.data);

  return {
    settings,
    user: settings.initialized ? await userRequest : undefined,
  };
}
