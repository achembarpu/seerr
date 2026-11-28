import LoadingSpinner from '@app/components/Common/LoadingSpinner';
import SlideOver from '@app/components/Common/SlideOver';
import type { ManageSlideOverComponentProps } from '@app/components/ManageSlideOver';
import globalMessages from '@app/i18n/globalMessages';
import { lazy, Suspense, useEffect, useState } from 'react';
import { useIntl } from 'react-intl';

const ManageSlideOver = lazy(() => import('@app/components/ManageSlideOver'));

const DeferredManageSlideOver = (props: ManageSlideOverComponentProps) => {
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
      <ManageSlideOver {...props} />
    </Suspense>
  );
};

export default DeferredManageSlideOver;
