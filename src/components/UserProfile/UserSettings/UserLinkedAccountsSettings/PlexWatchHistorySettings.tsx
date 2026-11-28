import useToasts from '@app/hooks/useToasts';
import globalMessages from '@app/i18n/globalMessages';
import defineMessages from '@app/utils/defineMessages';
import type { PlexWatchHistoryStatus } from '@server/interfaces/api/userSettingsInterfaces';
import axios from 'axios';
import { useState } from 'react';
import { useIntl } from 'react-intl';
import useSWR from 'swr';

const messages = defineMessages(
  'components.UserProfile.UserSettings.PlexWatchHistorySettings',
  {
    title: 'Plex watch history',
    enable: 'Use my watch history for recommendations',
    description:
      'Seerr keeps the last 90 days of watch history and checks for new plays every hour. Turning this off clears the history imported into Seerr.',
    indexWithTmdb: 'Index missing watched titles for recommendations',
    indexWithTmdbDescription:
      'When a watched title is missing from the smart search index, Seerr may send its title ID to TMDB to fetch its synopsis. Your Plex account ID and viewing times are not sent.',
    loading: 'Checking sync status…',
    unavailable: 'Sign in with Plex to make watch history available.',
    loadError: 'Could not load Plex watch history settings.',
    saveError: 'Could not save your Plex watch history setting.',
    pending: 'Waiting to sync Plex watch history.',
    syncing: 'Syncing Plex watch history…',
    syncError:
      'Could not sync Plex watch history. Seerr will retry automatically.',
    imported:
      '{count, plural, one {# title imported} other {# titles imported}}',
    lastSynced: 'Last synced {date}',
  }
);

const PlexWatchHistorySettings = ({ userId }: { userId: number }) => {
  const intl = useIntl();
  const { addToast } = useToasts();
  const [saving, setSaving] = useState(false);
  const endpoint = `/api/v1/user/${userId}/settings/plex-watch-history`;
  const { data, error, mutate } = useSWR<PlexWatchHistoryStatus>(endpoint, {
    refreshInterval: (status) => {
      if (!status?.enabled) return 0;
      return status.state === 'pending' || status.state === 'syncing'
        ? 2000
        : 60000;
    },
  });

  const setEnabled = async (enabled: boolean) => {
    setSaving(true);
    try {
      await mutate(
        async () =>
          (await axios.put<PlexWatchHistoryStatus>(endpoint, { enabled })).data,
        { revalidate: false }
      );
    } catch {
      addToast(intl.formatMessage(messages.saveError), {
        appearance: 'error',
        autoDismiss: true,
      });
      void mutate();
    } finally {
      setSaving(false);
    }
  };

  const setIndexWithTmdb = async (enabled: boolean) => {
    setSaving(true);
    try {
      await mutate(
        async () =>
          (
            await axios.put<PlexWatchHistoryStatus>(
              `${endpoint}/tmdb-indexing`,
              { enabled }
            )
          ).data,
        { revalidate: false }
      );
    } catch {
      addToast(intl.formatMessage(messages.saveError), {
        appearance: 'error',
        autoDismiss: true,
      });
      void mutate();
    } finally {
      setSaving(false);
    }
  };

  const syncMessage = {
    off: undefined,
    pending: messages.pending,
    syncing: messages.syncing,
    ready: messages.imported,
    error: messages.syncError,
  }[data?.state ?? 'off'];
  const statusMessage = saving
    ? globalMessages.saving
    : error
      ? messages.loadError
      : !data
        ? messages.loading
        : !data.available
          ? messages.unavailable
          : syncMessage;

  return (
    <section
      aria-labelledby="plex-watch-history"
      className="mt-6 rounded-lg bg-gray-800/50 px-4 py-5 shadow ring-1 ring-gray-700 sm:p-6"
    >
      <h4 id="plex-watch-history" className="text-lg font-semibold text-white">
        {intl.formatMessage(messages.title)}
      </h4>
      <div className="mt-3 flex items-start gap-3">
        <input
          type="checkbox"
          id="plexWatchHistoryEnabled"
          checked={data?.enabled ?? false}
          disabled={saving || !data || (!data.available && !data.enabled)}
          aria-describedby="plex-watch-history-description"
          className="shrink-0"
          onChange={(event) => void setEnabled(event.target.checked)}
        />
        <div>
          <label
            htmlFor="plexWatchHistoryEnabled"
            className="checkbox-label text-gray-200"
          >
            {intl.formatMessage(messages.enable)}
          </label>
          <p id="plex-watch-history-description" className="description">
            {intl.formatMessage(messages.description)}
          </p>
          <div role="status" className="space-y-1 text-sm text-gray-400">
            {statusMessage && (
              <p className="mt-3">
                {intl.formatMessage(statusMessage, { count: data?.count ?? 0 })}
              </p>
            )}
            {data?.enabled && data.lastSyncAt && (
              <p>
                {intl.formatMessage(messages.lastSynced, {
                  date: intl.formatDate(data.lastSyncAt, {
                    dateStyle: 'medium',
                    timeStyle: 'short',
                  }),
                })}
              </p>
            )}
          </div>
        </div>
      </div>
      <div className="mt-3 flex items-start gap-3">
        <input
          type="checkbox"
          id="plexWatchHistoryTmdbIndexing"
          checked={data?.indexWithTmdb ?? false}
          disabled={saving || !data?.enabled}
          aria-describedby="plex-watch-history-tmdb-description"
          className="shrink-0"
          onChange={(event) => void setIndexWithTmdb(event.target.checked)}
        />
        <div>
          <label
            htmlFor="plexWatchHistoryTmdbIndexing"
            className="checkbox-label text-gray-200"
          >
            {intl.formatMessage(messages.indexWithTmdb)}
          </label>
          <p id="plex-watch-history-tmdb-description" className="description">
            {intl.formatMessage(messages.indexWithTmdbDescription)}
          </p>
        </div>
      </div>
    </section>
  );
};

export default PlexWatchHistorySettings;
