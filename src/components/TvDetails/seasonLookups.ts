import { MediaStatus } from '@server/constants/media';

type SeasonInfo = {
  seasonNumber: number;
  status: MediaStatus;
  status4k: MediaStatus;
};

type SeasonRequest = {
  is4k: boolean;
  createdAt: Date | string;
  seasons: readonly { seasonNumber: number }[];
};

export function buildSeasonLookups<
  S extends SeasonInfo,
  R extends SeasonRequest,
>(seasons: readonly S[], requests: readonly R[]) {
  const standardSeasons = new Map<number, S>();
  const fourKSeasons = new Map<number, S>();
  for (const season of seasons) {
    if (
      season.status !== MediaStatus.UNKNOWN &&
      !standardSeasons.has(season.seasonNumber)
    ) {
      standardSeasons.set(season.seasonNumber, season);
    }
    if (
      season.status4k !== MediaStatus.UNKNOWN &&
      !fourKSeasons.has(season.seasonNumber)
    ) {
      fourKSeasons.set(season.seasonNumber, season);
    }
  }

  const standardRequests = new Map<number, { request: R; time: number }>();
  const fourKRequests = new Map<number, { request: R; time: number }>();
  for (const request of requests) {
    const lookup = request.is4k ? fourKRequests : standardRequests;
    const time = new Date(request.createdAt).getTime();
    for (const season of request.seasons) {
      const previous = lookup.get(season.seasonNumber);
      if (!previous || time > previous.time) {
        lookup.set(season.seasonNumber, { request, time });
      }
    }
  }
  return { standardSeasons, fourKSeasons, standardRequests, fourKRequests };
}
