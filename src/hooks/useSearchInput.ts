/* eslint-disable react-hooks/exhaustive-deps */
import type { Nullable } from '@app/utils/typeHelpers';
import { useRouter } from 'next/router';
import type { Dispatch, SetStateAction } from 'react';
import { useEffect, useState } from 'react';
import type { UrlObject } from 'url';
import useDebouncedState from './useDebouncedState';

type Url = string | UrlObject;

interface SearchObject {
  searchValue: string;
  searchOpen: boolean;
  setIsOpen: Dispatch<SetStateAction<boolean>>;
  setSearchValue: Dispatch<SetStateAction<string>>;
  clear: () => void;
  setComposing: Dispatch<SetStateAction<boolean>>;
}

const useSearchInput = (): SearchObject => {
  const router = useRouter();
  const isSearchPage = router.pathname === '/search';
  const query =
    isSearchPage && typeof router.query.query === 'string'
      ? router.query.query
      : '';
  const [composing, setComposing] = useState(false);
  const [searchOpen, setIsOpen] = useState(isSearchPage);
  const [lastRoute, setLastRoute] = useState<Nullable<Url>>(null);
  const [searchValue, debouncedValue, setSearchValue] = useDebouncedState(
    query,
    120
  );

  /**
   * This effect handles routing when the debounced search input
   * value changes.
   *
   * If we are not already on the /search route, then we push
   * in a new route. If we are, then we only replace the history.
   */
  useEffect(() => {
    if (
      debouncedValue.trim() &&
      searchOpen &&
      !composing &&
      debouncedValue === searchValue &&
      query !== debouncedValue
    ) {
      if (isSearchPage) {
        router.replace(
          {
            pathname: router.pathname,
            query: {
              ...router.query,
              query: debouncedValue,
            },
          },
          undefined,
          { shallow: true }
        );
      } else {
        setLastRoute(router.asPath);
        router
          .push({
            pathname: '/search',
            query: { query: debouncedValue },
          })
          .then(() => window.scrollTo(0, 0));
      }
    }
  }, [debouncedValue, composing]);

  /**
   * This effect is handling behavior when the search input is closed.
   *
   * If we have a lastRoute, we will route back to it. If we don't
   * (in the case of a deeplink) we take the user back to the index route
   */
  useEffect(() => {
    if (searchValue === '' && isSearchPage && !searchOpen) {
      if (lastRoute) {
        router.push(lastRoute).then(() => window.scrollTo(0, 0));
      } else {
        router.replace('/').then(() => window.scrollTo(0, 0));
      }
    }
  }, [searchOpen]);

  // The global field reflects regular search URLs only. Discover has its own field.
  useEffect(() => {
    if (query !== debouncedValue) setSearchValue(query);
    setIsOpen(isSearchPage);
  }, [router.asPath, isSearchPage, query, setSearchValue]);

  const clear = () => {
    setIsOpen(false);
    setSearchValue('');
  };

  return {
    searchValue,
    searchOpen,
    setIsOpen,
    setSearchValue,
    clear,
    setComposing,
  };
};

export default useSearchInput;
