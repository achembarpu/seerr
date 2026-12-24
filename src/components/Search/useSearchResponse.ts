import axios from 'axios';
import { useEffect, useState } from 'react';

type SearchResponse<Response> =
  | { data: Response; error?: never }
  | {
      data?: never;
      error: true;
    };

export const requestSearchResponse = <Response>(
  key: string,
  publish: (result: SearchResponse<Response>) => void,
  retryUnavailable: boolean
) => {
  const controller = new AbortController();
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  const request = (retry: boolean) => {
    axios
      .get<Response>(key, {
        signal: controller.signal,
        ...(retryUnavailable && { timeout: 3500 }),
      })
      .then(
        ({ data }) => {
          if (!controller.signal.aborted) publish({ data });
        },
        (error: unknown) => {
          if (controller.signal.aborted) return;
          publish({ error: true });
          if (
            retry &&
            axios.isAxiosError(error) &&
            error.response?.status === 503
          )
            retryTimer = setTimeout(() => request(false), 1000);
        }
      );
  };
  request(retryUnavailable);
  return () => {
    controller.abort();
    clearTimeout(retryTimer);
  };
};

const useSearchResponse = <Response>(
  key: string | null,
  { attempt = 0, retryUnavailable = false } = {}
) => {
  const [response, setResponse] = useState<
    SearchResponse<Response> & { key: string; attempt: number }
  >();

  useEffect(() => {
    if (!key) return;
    return requestSearchResponse<Response>(
      key,
      (result) => setResponse({ key, attempt, ...result }),
      retryUnavailable
    );
  }, [key, attempt, retryUnavailable]);

  return response?.key === key && response.attempt === attempt
    ? response
    : undefined;
};

export default useSearchResponse;
