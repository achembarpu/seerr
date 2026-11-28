import { refreshIntervalHelper } from '@app/utils/refreshIntervalHelper';
import type { MediaRequest } from '@server/entity/MediaRequest';
import type { NonFunctionProperties } from '@server/interfaces/api/common';
import { useEffect, useRef, useState } from 'react';
import { useInView } from 'react-intersection-observer';
import useSWR from 'swr';

const useVisibleRequest = (request: NonFunctionProperties<MediaRequest>) => {
  const { ref, inView } = useInView();
  const [hasBeenVisible, setHasBeenVisible] = useState(false);
  const wasVisible = useRef(false);
  const hasEntered = useRef(false);
  useEffect(() => {
    if (inView) setHasBeenVisible(true);
  }, [inView]);

  const {
    data: requestData,
    error: requestError,
    mutate: revalidate,
  } = useSWR<NonFunctionProperties<MediaRequest>>(
    `/api/v1/request/${request.id}`,
    {
      fallbackData: request,
      revalidateOnMount: false,
      revalidateOnFocus: false,
      revalidateOnReconnect: false,
      refreshInterval: (latest) =>
        inView
          ? refreshIntervalHelper(
              {
                downloadStatus: (latest ?? request).media.downloadStatus,
                downloadStatus4k: (latest ?? request).media.downloadStatus4k,
              },
              15000
            )
          : 0,
    }
  );

  const isDownloading = !!refreshIntervalHelper(
    {
      downloadStatus: (requestData ?? request).media.downloadStatus,
      downloadStatus4k: (requestData ?? request).media.downloadStatus4k,
    },
    15000
  );

  useEffect(() => {
    if (inView && !wasVisible.current) {
      // A download may have finished while this request was offscreen.
      if (hasEntered.current && isDownloading) void revalidate();
      hasEntered.current = true;
    }
    wasVisible.current = inView;
  }, [inView, isDownloading, revalidate]);

  useEffect(() => {
    revalidate(request, false);
  }, [request, revalidate]);

  return { ref, inView, hasBeenVisible, requestData, requestError, revalidate };
};

export default useVisibleRequest;
