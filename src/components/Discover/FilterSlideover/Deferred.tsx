import LoadingSpinner from '@app/components/Common/LoadingSpinner';
import SlideOver from '@app/components/Common/SlideOver';
import type { FilterSlideoverProps } from '@app/components/Discover/FilterSlideover';
import globalMessages from '@app/i18n/globalMessages';
import { lazy, Suspense, useEffect, useState } from 'react';
import { useIntl } from 'react-intl';

const FilterSlideover = lazy(
  () => import('@app/components/Discover/FilterSlideover')
);

const DeferredFilterSlideover = (props: FilterSlideoverProps) => {
  const intl = useIntl();
  const [hasOpened, setHasOpened] = useState(props.show);

  useEffect(() => {
    if (props.show) setHasOpened(true);
  }, [props.show]);

  if (!hasOpened && !props.show) return null;

  return (
    <Suspense
      fallback={
        <SlideOver
          show={props.show}
          onClose={props.onClose}
          title={intl.formatMessage(globalMessages.loading)}
        >
          <LoadingSpinner />
        </SlideOver>
      }
    >
      <FilterSlideover {...props} />
    </Suspense>
  );
};

export default DeferredFilterSlideover;
