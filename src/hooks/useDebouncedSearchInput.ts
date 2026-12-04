import { debounce } from '@app/utils/debounce';
import type { ChangeEvent, CompositionEvent } from 'react';
import { useEffect, useMemo, useRef, useState } from 'react';

const searchDelayMs = 300;

const useDebouncedSearchInput = (
  query: string,
  route: string,
  onSearch: (query: string) => void
) => {
  const [value, setValue] = useState(query);
  const draft = useRef(query);
  const committedQuery = useRef(query);
  const pendingQuery = useRef<string>(undefined);
  const composing = useRef(false);
  const search = useRef(onSearch);

  useEffect(() => {
    search.current = onSearch;
  }, [onSearch]);

  const debouncedSearch = useMemo(
    () =>
      debounce(() => {
        const nextQuery = draft.current.trim();
        if (
          nextQuery === committedQuery.current ||
          nextQuery === pendingQuery.current
        )
          return;
        pendingQuery.current = nextQuery;
        search.current(nextQuery);
      }, searchDelayMs),
    []
  );

  useEffect(() => () => debouncedSearch.cancel(), [debouncedSearch]);

  useEffect(() => {
    committedQuery.current = query;
    const isOwnNavigation = pendingQuery.current === query;
    pendingQuery.current = undefined;
    // Keep any newer keystrokes while the URL catches up to our last search.
    if (isOwnNavigation) return;
    debouncedSearch.cancel();
    composing.current = false;
    draft.current = query;
    setValue(query);
  }, [debouncedSearch, query, route]);

  const edit = (value: string) => {
    draft.current = value;
    setValue(value);
    if (!composing.current) debouncedSearch();
  };

  const submit = (value = draft.current) => {
    if (composing.current) return false;
    debouncedSearch.cancel();
    draft.current = value;
    setValue(value);
    const nextQuery = value.trim();
    if (nextQuery !== pendingQuery.current) {
      if (nextQuery !== query) pendingQuery.current = nextQuery;
      search.current(nextQuery);
    }
    return true;
  };

  return {
    input: {
      value,
      onChange: (event: ChangeEvent<HTMLInputElement>) =>
        edit(event.currentTarget.value),
      onCompositionStart: () => {
        debouncedSearch.cancel();
        composing.current = true;
      },
      onCompositionEnd: (event: CompositionEvent<HTMLInputElement>) => {
        composing.current = false;
        edit(event.currentTarget.value);
      },
    },
    submit,
  };
};

export default useDebouncedSearchInput;
