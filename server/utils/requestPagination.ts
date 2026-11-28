import type { MediaRequest } from '@server/entity/MediaRequest';
import type { SelectQueryBuilder } from 'typeorm';

/** Page requests with their seasons without joining seasons into the count. */
export async function getRequestPageAndCount(
  query: SelectQueryBuilder<MediaRequest>,
  pageSize: number,
  skip: number
): Promise<[MediaRequest[], number]> {
  const countQuery = query.clone();
  const requests = await query
    .leftJoinAndSelect(`${query.alias}.seasons`, 'seasons')
    .take(pageSize)
    .skip(skip)
    .getMany();

  // Match TypeORM's getManyAndCount: a partial page determines the total,
  // except when an empty page could have skipped past the end.
  const previous = skip > 0 ? skip : 0;
  const count =
    requests.length !== pageSize && (requests.length > 0 || previous === 0)
      ? previous + requests.length
      : await countQuery.getCount();
  return [requests, count];
}
