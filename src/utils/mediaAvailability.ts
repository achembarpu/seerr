import { MediaStatus } from '@server/constants/media';

/** A title can be available in the standard or the 4K library. */
export function isMediaAvailable(
  media?: { status?: MediaStatus; status4k?: MediaStatus } | null
): boolean {
  return [media?.status, media?.status4k].some(
    (status) =>
      status === MediaStatus.AVAILABLE ||
      status === MediaStatus.PARTIALLY_AVAILABLE
  );
}
