import axios from 'axios';
import { useEffect, useState } from 'react';

const useSearchResponse = <Response>(key: string | null, attempt = 0) => {
  const [response, setResponse] = useState<{
    key: string;
    attempt: number;
    data?: Response;
    error?: true;
  }>();

  useEffect(() => {
    if (!key) return;
    const controller = new AbortController();
    axios.get<Response>(key, { signal: controller.signal }).then(
      ({ data }) => {
        if (!controller.signal.aborted) setResponse({ key, attempt, data });
      },
      () => {
        if (!controller.signal.aborted)
          setResponse({ key, attempt, error: true });
      }
    );
    return () => controller.abort();
  }, [key, attempt]);

  return response?.key === key && response.attempt === attempt
    ? response
    : undefined;
};

export default useSearchResponse;
