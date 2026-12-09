import { useEffect, useRef } from 'react';
import { useFormStatus } from 'react-dom';

import type { FormResetBlockerProps } from '../types/form-types';
import { useIsomorphicLayoutEffect } from './use-isomorphic-layout-effect';

/**
 * A component to put inside a form element that has a function called from the `action` attribute
 * to stop React from resetting the form after the action completes.
 *
 * Place it before the form's other children, so that they can still reset the form from their own
 * layout effects once the action has completed.
 */
export function FormResetBlocker({ formRef }: FormResetBlockerProps) {
  const innerRef = useRef<HTMLDivElement>(null);

  const { pending } = useFormStatus();

  // React resets the form in the same commit that ends `pending`, before layout effects run, so
  // the reset still sees the pending state of the previous commit here.
  const committedPendingRef = useRef(false);

  useIsomorphicLayoutEffect(() => {
    committedPendingRef.current = pending;
  }, [pending]);

  useEffect(() => {
    const form = formRef?.current ?? innerRef.current?.closest('form');

    if (!form) {
      return;
    }

    const handleReset = (event: Event) => {
      if (!committedPendingRef.current) {
        return;
      }

      event.preventDefault();
      event.stopImmediatePropagation();
    };

    form.addEventListener('reset', handleReset, { capture: true });

    return () => {
      form.removeEventListener('reset', handleReset, { capture: true });
    };
  }, [formRef]);

  return formRef ? null : <div ref={innerRef} hidden data-resethandler></div>;
}
