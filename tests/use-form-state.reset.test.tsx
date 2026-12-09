import { useLayoutEffect, useRef } from 'react';
import { useFormStatus } from 'react-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { FormResetBlocker, useFormState, z } from '../src';

afterEach(() => {
  cleanup();
});

type ActionKind = 'sync' | 'async';

// An action whose async runs finish only when `settle` is called.
const createAction = (kind: ActionKind) => {
  const pending: (() => void)[] = [];

  const action =
    kind === 'sync'
      ? () => {}
      : () =>
          new Promise<void>((resolve) => {
            pending.push(resolve);
          });

  const settle = async () => {
    await act(async () => {
      for (const resolve of pending.splice(0)) {
        resolve();
      }

      await Promise.resolve();
    });
  };

  return { action, settle };
};

const BlockedForm = ({
  action,
  withFormRef,
  onReset,
}: {
  action: () => void | Promise<void>;
  withFormRef: boolean;
  onReset: () => void;
}) => {
  const formRef = useRef<HTMLFormElement>(null);

  return (
    <form ref={formRef} data-testid="form" action={action} onReset={onReset}>
      {withFormRef ? <FormResetBlocker formRef={formRef} /> : <FormResetBlocker />}
      <input data-testid="input" name="query" defaultValue="initial" />
    </form>
  );
};

const renderBlockedForm = (kind: ActionKind, withFormRef = false) => {
  const onReset = vi.fn();
  const { action, settle } = createAction(kind);

  render(<BlockedForm action={action} withFormRef={withFormRef} onReset={onReset} />);

  const form = screen.getByTestId<HTMLFormElement>('form');
  const input = screen.getByTestId<HTMLInputElement>('input');

  const submit = async () => {
    act(() => {
      form.requestSubmit();
    });

    await settle();
  };

  return { form, input, onReset, submit, settle };
};

const FormStatus = () => {
  const { pending } = useFormStatus();

  return <p data-testid="status">{pending ? 'pending' : 'idle'}</p>;
};

// Resets its form from a layout effect once the form's action has completed.
const ResetWhenDone = () => {
  const { pending } = useFormStatus();
  const wasPending = useRef(false);

  useLayoutEffect(() => {
    if (wasPending.current && !pending) {
      screen.getByTestId<HTMLFormElement>('form').reset();
    }

    wasPending.current = pending;
  }, [pending]);

  return null;
};

const resetSchema = z.object({ name: z.formString(), city: z.formString() });

const ResetForm = ({
  onSubmit,
  onSuccess,
  onError,
  resetWhenDone = false,
}: {
  onSubmit: () => Promise<true | Record<string, string>>;
  onSuccess?: () => void;
  onError?: () => void;
  resetWhenDone?: boolean;
}) => {
  const {
    formState: { data },
    formActions: { change },
    formHandlers: { handleSubmit },
    Form,
  } = useFormState(resetSchema, { initialData: { name: 'initial', city: 'Paris' } });

  return (
    <Form data-testid="form" action={handleSubmit(onSubmit, { onSuccess, onError })}>
      <p data-testid="data">{JSON.stringify(data)}</p>
      <input data-testid="note" name="note" defaultValue="initial" />
      <FormStatus />
      {resetWhenDone && <ResetWhenDone />}
      <button
        type="button"
        onClick={() => {
          change('name', 'typed');
        }}
      >
        Edit
      </button>
      <button>Submit</button>
    </Form>
  );
};

const submitResetForm = async (settled: () => void) => {
  fireEvent.click(screen.getByText('Edit'));
  screen.getByTestId<HTMLInputElement>('note').value = 'typed';
  fireEvent.click(screen.getByText('Submit'));

  await waitFor(() => {
    expect(settled).toHaveBeenCalledTimes(1);
  });

  await waitFor(() => {
    expect(screen.getByTestId('status')).toHaveTextContent('idle');
  });
};

describe('form reset after actions', () => {
  it.each([
    ['sync', false],
    ['sync', true],
    ['async', false],
    ['async', true],
  ] as const)(
    'keeps the input values after a %s action (formRef: %s)',
    async (kind, withFormRef) => {
      const { form, input, onReset, submit } = renderBlockedForm(kind, withFormRef);

      input.value = 'typed';

      await submit();

      expect(input.value).toBe('typed');
      expect(onReset).not.toHaveBeenCalled();

      // A reset requested after the action has completed is not blocked.
      act(() => {
        form.reset();
      });

      expect(input.value).toBe('initial');
      expect(onReset).toHaveBeenCalledTimes(1);
    }
  );

  it.each(['sync', 'async'] as const)(
    'keeps the input values across consecutive %s actions',
    async (kind) => {
      const { form, input, onReset, submit } = renderBlockedForm(kind);

      input.value = 'first';
      await submit();

      expect(input.value).toBe('first');

      input.value = 'second';
      await submit();

      expect(input.value).toBe('second');
      expect(onReset).not.toHaveBeenCalled();

      act(() => {
        form.reset();
      });

      expect(input.value).toBe('initial');
      expect(onReset).toHaveBeenCalledTimes(1);
    }
  );

  it('blocks a reset requested while an async action is pending', async () => {
    const { form, input, onReset, settle } = renderBlockedForm('async');

    input.value = 'typed';

    act(() => {
      form.requestSubmit();
    });

    act(() => {
      form.reset();
    });

    expect(input.value).toBe('typed');
    expect(onReset).not.toHaveBeenCalled();

    await settle();

    expect(input.value).toBe('typed');
  });

  it('keeps the form state after a rejected <Form action> submit', async () => {
    const onError = vi.fn();

    render(
      <ResetForm onSubmit={() => Promise.resolve({ name: 'Name is taken' })} onError={onError} />
    );

    await submitResetForm(onError);

    expect(screen.getByTestId('data')).toHaveTextContent(
      JSON.stringify({ name: 'typed', city: 'Paris' })
    );
    expect(screen.getByTestId<HTMLInputElement>('note').value).toBe('typed');
  });

  it('keeps the form state after a successful <Form action> submit and still allows a reset', async () => {
    const onSuccess = vi.fn();

    render(<ResetForm onSubmit={() => Promise.resolve(true)} onSuccess={onSuccess} />);

    await submitResetForm(onSuccess);

    expect(screen.getByTestId('data')).toHaveTextContent(
      JSON.stringify({ name: 'typed', city: 'Paris' })
    );
    expect(screen.getByTestId<HTMLInputElement>('note').value).toBe('typed');

    act(() => {
      screen.getByTestId<HTMLFormElement>('form').reset();
    });

    expect(screen.getByTestId<HTMLInputElement>('note').value).toBe('initial');
  });

  it('lets a <Form> child reset the form from a layout effect once the action completes', async () => {
    const onSuccess = vi.fn();

    render(
      <ResetForm onSubmit={() => Promise.resolve(true)} onSuccess={onSuccess} resetWhenDone />
    );

    await submitResetForm(onSuccess);

    expect(screen.getByTestId<HTMLInputElement>('note').value).toBe('initial');
  });
});
