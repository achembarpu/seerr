import { useRouter } from 'next/router';
import { useRef } from 'react';
import useDebouncedSearchInput from './useDebouncedSearchInput';

const useSearchInput = () => {
  const router = useRouter();
  const isSearchPage = router.pathname === '/search';
  const query =
    isSearchPage && typeof router.query.query === 'string'
      ? router.query.query
      : '';
  const lastRoute = useRef<string>(undefined);

  return useDebouncedSearchInput(query, router.asPath, (nextQuery) => {
    if (nextQuery === query) return;
    if (!nextQuery) {
      if (!isSearchPage) return;
      const back = lastRoute.current;
      lastRoute.current = undefined;
      void (back ? router.push(back) : router.replace('/')).then(() =>
        window.scrollTo(0, 0)
      );
      return;
    }
    if (isSearchPage) {
      void router.replace(
        {
          pathname: router.pathname,
          query: { ...router.query, query: nextQuery },
        },
        undefined,
        { shallow: true }
      );
    } else {
      lastRoute.current = router.asPath;
      void router
        .push({ pathname: '/search', query: { query: nextQuery } })
        .then(() => window.scrollTo(0, 0));
    }
  });
};

export default useSearchInput;
