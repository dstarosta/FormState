import { useActionState, useCallback, useRef } from 'react';
import * as z from 'zod/mini';

import type { AsyncCheckMetaMap, FormAction, FormMutableState } from '../types/form-types';
import { useIsomorphicLayoutEffect } from './use-isomorphic-layout-effect';
import { formatErrors, normalizeManualError } from './error-formatter';
import { dotPathGet, dotPathSet } from './dot-path';
import { deepEqual } from './deep-equal';
import {
  coerceFormData,
  collectActiveAsyncCheckPaths,
  invalidateAsyncCheckPrevByPath,
} from './schema-visitor';
import {
  composeErrors,
  createState,
  diffedState,
  difference,
  mergeAsyncErrors,
  pruneAsyncErrors,
  safeSyncParse,
  touchErroredFields,
  updateState,
} from './state-manager';

export function useFormStateReducer<T extends z.ZodMiniObject>(
  schema: T,
  state: FormMutableState<z.infer<T>>,
  validateBeforeSubmit: boolean,
  validateOnMount: boolean,
  errorMessageSeparator: string,
  asyncMetaMap: AsyncCheckMetaMap
) {
  type State = z.infer<T>;

  const stateRef = useRef<FormMutableState<State>>(state);

  useIsomorphicLayoutEffect(() => {
    stateRef.current = state;
  }, [state]);

  const validationCacheRef = useRef<{
    schema: z.ZodMiniType;
    data: State;
    parsedData: State;
    errors: Record<keyof State | '', string | undefined>;
  } | null>(null);

  const reducer = useCallback(
    (prevState: FormMutableState<State>, action: FormAction<State>) => {
      const prevManualErrors = prevState.manualErrors;

      // Async results depend on `prevState`, so they are reused within this action only.
      let asyncParse: {
        data: State;
        parsed: {
          parsedData: State;
          errors: Record<keyof State | '', string | undefined>;
          asyncPending: boolean;
        };
      } | null = null;

      const parseAndCache = (data: State) => {
        const cached = validationCacheRef.current;

        if (
          cached &&
          cached.schema === schema &&
          (cached.data === data || cached.parsedData === data)
        ) {
          return {
            parsedData: cached.parsedData,
            errors: cached.errors,
            asyncPending: false,
          };
        }

        if (asyncParse && (asyncParse.data === data || asyncParse.parsed.parsedData === data)) {
          return asyncParse.parsed;
        }

        const { result, asyncPending } = safeSyncParse(schema, data);

        if (asyncPending) {
          const coercedData = coerceFormData(schema, data);
          const activePaths = collectActiveAsyncCheckPaths(schema, coercedData);
          const dataUnchanged = data === prevState.data;

          const fallbackErrors = dataUnchanged
            ? difference(prevState.errors, prevManualErrors)
            : ({} as Record<keyof State | '', string | undefined>);

          const parsed = {
            parsedData: coercedData,
            errors: fallbackErrors,
            asyncPending: activePaths.length > 0,
          };

          asyncParse = { data, parsed };

          return parsed;
        }

        const safeData = result as {
          data?: State;
          error?: Parameters<typeof formatErrors<State>>[0];
        };
        const errors = formatErrors<State>(safeData.error, errorMessageSeparator);
        const parsedData = safeData.data ?? data;

        validationCacheRef.current = { schema, data, parsedData, errors };

        return { parsedData, errors, asyncPending: false };
      };

      const reduceAsyncState = (asyncPending: boolean, asyncTrigger?: string) =>
        asyncPending
          ? {
              asyncRequestId: prevState.asyncRequestId + 1,
              asyncValidating: true,
              asyncErrors: prevState.asyncErrors,
              asyncTrigger,
            }
          : {
              asyncRequestId: prevState.asyncRequestId,
              asyncValidating: false,
              asyncErrors: prevState.asyncErrors,
              asyncTrigger: prevState.asyncTrigger,
            };

      const composeForData = (
        data: State,
        asyncErrors: Record<keyof State | '', string | undefined>,
        manualErrors: Record<string, string>
      ) => composeErrors(parseAndCache(data).errors, asyncErrors, manualErrors, prevState.errors);

      const composeWithFreshErrors = (
        data: State,
        asyncErrors: Record<keyof State | '', string | undefined>,
        manualErrors: Record<string, string>,
        freshErrors: Record<keyof State | '', string | undefined>
      ) => {
        validationCacheRef.current = { schema, data, parsedData: data, errors: freshErrors };
        return composeErrors(freshErrors, asyncErrors, manualErrors, prevState.errors);
      };

      switch (action.type) {
        // initial data change event
        case 'changeInitialData': {
          // only override non-dirty current state values with new initial state values
          const mergedData: State = {
            ...prevState.data,
            ...Object.fromEntries(
              Object.entries(stateRef.current.data).filter(([key]) => !prevState.dirty[key])
            ),
          };

          let changedData: State;
          let asyncPending = false;

          if (validateOnMount || Object.keys(prevState.errors).length > 0) {
            const parsed = parseAndCache(mergedData);
            changedData = parsed.parsedData;
            asyncPending = parsed.asyncPending;
          } else {
            changedData = coerceFormData(schema, mergedData);
          }

          const asyncErrors = asyncPending
            ? pruneAsyncErrors(prevState.asyncErrors, (key) => !prevState.dirty[key as keyof State])
            : prevState.asyncErrors;

          return {
            ...prevState,
            data: changedData,
            initialData: stateRef.current.data,
            initialErrors: stateRef.current.errors,
            errors: composeForData(changedData, asyncErrors, prevManualErrors),
            ...reduceAsyncState(asyncPending),
            asyncErrors,
          } satisfies FormMutableState<State>;
        }
        // state change event
        // array mutations are applied to the latest state so that consecutive actions compose
        case 'changeArray':
        case 'change': {
          const {
            name,
            options: { validate, touch },
          } = action;

          const shouldValidate = validate && (validateBeforeSubmit || prevState.validated);

          const pathNotation = Array.isArray(name) ? name.join('.') : String(name);
          const field = Array.isArray(name) ? name[0] : name;

          let value: unknown;
          let fromDebounce: boolean | undefined;

          if (action.type === 'change') {
            ({ value, fromDebounce } = action);
          } else {
            const currentArray = dotPathGet(prevState.data, pathNotation);

            value = updateState(
              (Array.isArray(currentArray) ? currentArray : []) as unknown[],
              action.mutator
            );
          }

          const mergedData = dotPathSet(prevState.data, pathNotation, value) as State;

          let changedData: State;
          let asyncPending = false;

          if (shouldValidate) {
            const cached = parseAndCache(mergedData);
            changedData = cached.parsedData;
            asyncPending = !fromDebounce && cached.asyncPending;
          } else {
            changedData = coerceFormData(schema, mergedData);
          }

          const initialValue = dotPathGet(prevState.initialData, pathNotation) as State;

          let isFieldDirty: boolean;

          if (Array.isArray(value)) {
            isFieldDirty = !deepEqual(value, initialValue);
          } else if (
            typeof prevState.initialData[field] === 'object' ||
            typeof changedData[field] === 'object'
          ) {
            isFieldDirty = !deepEqual(prevState.initialData[field], changedData[field]);
          } else {
            isFieldDirty = value !== initialValue;
          }

          const dirty =
            prevState.dirty[field] === isFieldDirty
              ? prevState.dirty
              : { ...prevState.dirty, [field]: isFieldDirty };

          const touched =
            touch && prevState.touched[pathNotation] !== true
              ? { ...prevState.touched, [pathNotation]: true }
              : prevState.touched;

          const isPrunedKey = (key: string) =>
            key === pathNotation || key.startsWith(`${pathNotation}.`);

          if (shouldValidate) {
            invalidateAsyncCheckPrevByPath(schema, isPrunedKey, asyncMetaMap);
          }

          const asyncErrors = shouldValidate
            ? pruneAsyncErrors(prevState.asyncErrors, isPrunedKey)
            : prevState.asyncErrors;

          const errors = shouldValidate
            ? composeForData(changedData, asyncErrors, prevManualErrors)
            : prevState.errors;

          return diffedState(
            {
              ...prevState,
              data: changedData,
              errors,
              changed: true,
              validated: shouldValidate,
              dirty,
              touched,
              ...reduceAsyncState(asyncPending, pathNotation),
              asyncErrors,
            },
            prevState
          );
        }
        // data replace event
        case 'replace': {
          const {
            data,
            options: { validate },
          } = action;

          const shouldValidate = validate && (validateBeforeSubmit || prevState.validated);

          const replacedData = createState(schema, data);

          const { result, asyncPending } = safeSyncParse(schema, replacedData);

          const coercedData = asyncPending
            ? coerceFormData(schema, replacedData)
            : ((result as { data?: State }).data ?? replacedData);

          const initialErrors = asyncPending
            ? ({} as Record<keyof State | '', string | undefined>)
            : formatErrors<State>(
                (result as { error?: Parameters<typeof formatErrors<State>>[0] }).error,
                errorMessageSeparator
              );

          if (!asyncPending) {
            validationCacheRef.current = {
              schema,
              data: replacedData,
              parsedData: coercedData,
              errors: initialErrors,
            };
          }

          const asyncErrors = {} as Record<keyof State | '', string | undefined>;

          const errors =
            shouldValidate || Object.keys(prevState.errors).length > 0
              ? composeForData(coercedData, asyncErrors, prevManualErrors)
              : prevState.errors;

          return {
            ...prevState,
            initialData: coercedData,
            data: coercedData,
            initialErrors,
            errors,
            replaced: true,
            validated: prevState.validated || shouldValidate,
            ...reduceAsyncState(asyncPending),
            asyncErrors,
          } satisfies FormMutableState<State>;
        }
        // field touch event
        case 'touch': {
          const {
            name,
            options: { validate },
          } = action;

          const shouldValidate = validate && (validateBeforeSubmit || prevState.validated);

          const asyncPending = shouldValidate && parseAndCache(prevState.data).asyncPending;

          const pathNotation = Array.isArray(name) ? name.join('.') : name;
          const touched = { ...prevState.touched, [pathNotation]: true };

          const errors = shouldValidate
            ? composeForData(prevState.data, prevState.asyncErrors, prevManualErrors)
            : prevState.errors;

          return diffedState(
            {
              ...prevState,
              errors,
              validated: prevState.validated || shouldValidate,
              touched,
              ...reduceAsyncState(asyncPending),
            },
            prevState
          );
        }
        // set dirty event
        case 'setDirty': {
          const { name, dirty } = action;

          return diffedState(
            {
              ...prevState,
              dirty: { ...prevState.dirty, [name]: dirty },
            },
            prevState
          );
        }
        // form submit event
        case 'submit': {
          const {
            submittedData,
            asyncErrors,
            freshErrors,
            superseded,
            options: { resetDirty, resetTouched, updateInitialData },
          } = action;

          const submittedFields = superseded ? action.data : prevState.data;
          const initialData = updateInitialData ? submittedFields : prevState.initialData;

          const dirty = resetDirty ? { ...stateRef.current.dirty } : { ...prevState.dirty };

          if (superseded) {
            // Edits made while `onSubmit` was pending were not submitted, so they stay dirty and
            // keep their own (possibly in-flight) validation.
            for (const field in prevState.data) {
              if (
                Object.hasOwn(prevState.data, field) &&
                !deepEqual(prevState.data[field], initialData[field])
              ) {
                dirty[field] = true;
              }
            }
          }

          const submittedState = {
            ...prevState,
            initialData,
            dirty,
            touched: resetTouched ? { ...stateRef.current.touched } : { ...prevState.touched },
            validated: true,
            submitCount: prevState.submitCount + 1,
            submittedData,
          } satisfies FormMutableState<State>;

          if (superseded) {
            return submittedState;
          }

          return {
            ...submittedState,
            errors: composeWithFreshErrors(
              prevState.data,
              asyncErrors,
              prevManualErrors,
              freshErrors
            ),
            asyncErrors,
            asyncRequestId: prevState.asyncRequestId + 1,
          } satisfies FormMutableState<State>;
        }
        // field reset event
        case 'resetFields': {
          const {
            names,
            data: resetData,
            options: { retainData, resetTouched },
          } = action;

          const mergedData = { ...prevState.data };
          const dirty = { ...prevState.dirty };
          const touched = { ...prevState.touched };

          const usesCustomData = !retainData && Boolean(resetData);
          const customTarget = usesCustomData ? createState(schema, resetData) : undefined;

          for (const name of names) {
            if (!retainData) {
              mergedData[name] =
                customTarget && Object.hasOwn(resetData as object, name)
                  ? customTarget[name]
                  : prevState.initialData[name];
            }

            dirty[name] = false;

            if (resetTouched) {
              touched[name] = false;
            }
          }

          const prefixes = names.map((name) => `${String(name)}.`);

          if (resetTouched) {
            for (const key of Object.keys(touched)) {
              if (prefixes.some((prefix) => key.startsWith(prefix))) {
                delete touched[key];
              }
            }
          }

          const { parsedData: coercedData, asyncPending } = parseAndCache(mergedData);

          const manualErrors = Object.fromEntries(
            Object.entries(prevManualErrors).filter(
              ([key]) => !(names.includes(key) || prefixes.some((prefix) => key.startsWith(prefix)))
            )
          );

          const asyncErrors = asyncPending
            ? pruneAsyncErrors(
                prevState.asyncErrors,
                (key) => names.includes(key) || prefixes.some((prefix) => key.startsWith(prefix))
              )
            : prevState.asyncErrors;

          return diffedState(
            {
              ...prevState,
              data: coercedData,
              errors: composeForData(coercedData, asyncErrors, manualErrors),
              changed: true,
              dirty,
              touched,
              manualErrors,
              ...reduceAsyncState(asyncPending),
              asyncErrors,
            },
            prevState
          );
        }
        // form reset event
        case 'reset': {
          const {
            data: resetData,
            options: { retainData, resetTouched },
          } = action;

          const usesCustomData = !retainData && Boolean(resetData);
          const resetTarget = usesCustomData
            ? createState(schema, resetData)
            : prevState.initialData;

          const errors =
            validateOnMount && prevState.submitCount === 0
              ? prevState.initialErrors
              : ({} as typeof prevState.initialErrors);

          return {
            initialData: prevState.initialData,
            initialErrors: prevState.initialErrors,
            submittedData: prevState.submittedData,
            data: retainData ? prevState.data : resetTarget,
            mode: prevState.mode,
            changed: true,
            replaced: prevState.replaced || usesCustomData,
            validated: prevState.submitCount > 0 || validateOnMount,
            submitCount: prevState.submitCount,
            dirty: { ...stateRef.current.dirty },
            touched: resetTouched ? { ...stateRef.current.touched } : { ...prevState.touched },
            required: { ...stateRef.current.required },
            ranges: { ...stateRef.current.ranges },
            patterns: { ...stateRef.current.patterns },
            descriptions: { ...stateRef.current.descriptions },
            errors,
            manualErrors: {},
            asyncErrors: {} as Record<keyof State | '', string | undefined>,
            asyncRequestId: prevState.asyncRequestId + 1,
            asyncValidating: false,
            asyncTrigger: undefined,
          } satisfies FormMutableState<State>;
        }
        // form validate event
        case 'validate': {
          if (action.parsed?.data === prevState.data) {
            validationCacheRef.current = action.parsed;
          }

          const { asyncPending } = parseAndCache(prevState.data);
          const mergedErrors = composeForData(
            prevState.data,
            prevState.asyncErrors,
            prevManualErrors
          );

          const touched = touchErroredFields(prevState.touched, mergedErrors, prevState.data);

          return {
            ...prevState,
            validated: true,
            errors: mergedErrors,
            touched,
            ...reduceAsyncState(asyncPending),
          } satisfies FormMutableState<State>;
        }
        // form async validate event
        case 'asyncValidate': {
          const mergedErrors = composeWithFreshErrors(
            prevState.data,
            action.errors,
            prevManualErrors,
            action.freshErrors
          );

          const touched = touchErroredFields(prevState.touched, mergedErrors, prevState.data);

          return diffedState(
            {
              ...prevState,
              validated: true,
              errors: mergedErrors,
              asyncErrors: action.errors,
              asyncValidating: false,
              asyncRequestId: prevState.asyncRequestId + 1,
              asyncTrigger: undefined,
              touched,
            },
            prevState
          );
        }
        // submit-time validate event — merges sync + async + manual errors in one pass.
        case 'submitValidate': {
          const mergedManualErrors = { ...prevManualErrors };

          for (const key in action.manualErrors) {
            // Unreachable guard
            // v8 ignore if -- @preserve
            if (!Object.prototype.hasOwnProperty.call(action.manualErrors, key)) {
              continue;
            }

            const normalized = normalizeManualError(action.manualErrors[key]);

            // Unreachable guard
            // v8 ignore if -- @preserve
            if (normalized === null) {
              continue;
            }

            mergedManualErrors[key] = normalized;
          }

          if (action.superseded) {
            // The client-side results belong to the sent data; keep the newer data's validation and
            // only apply the server's errors.
            const errors = composeForData(
              prevState.data,
              prevState.asyncErrors,
              mergedManualErrors
            );

            return diffedState(
              {
                ...prevState,
                validated: true,
                errors,
                manualErrors: mergedManualErrors,
                touched: touchErroredFields(prevState.touched, errors, prevState.data),
              },
              prevState
            );
          }

          const mergedErrors = composeWithFreshErrors(
            prevState.data,
            action.asyncErrors,
            mergedManualErrors,
            action.freshErrors
          );

          const touched = touchErroredFields(prevState.touched, mergedErrors, prevState.data);

          return diffedState(
            {
              ...prevState,
              validated: true,
              errors: mergedErrors,
              asyncErrors: action.asyncErrors,
              asyncValidating: false,
              asyncRequestId: prevState.asyncRequestId + 1,
              asyncTrigger: undefined,
              manualErrors: mergedManualErrors,
              touched,
            },
            prevState
          );
        }
        // set manual error event
        case 'setManualError': {
          const {
            name,
            error,
            options: { validate },
          } = action;

          const shouldValidate = validate && (validateBeforeSubmit || prevState.validated);
          const pathNotation = Array.isArray(name) ? name.join('.') : String(name).trim();

          const manualErrors = { ...prevManualErrors };
          const normalizedError = normalizeManualError(error);

          if (normalizedError === null) {
            delete manualErrors[pathNotation];
          } else {
            manualErrors[pathNotation] = normalizedError;
          }

          return {
            ...prevState,
            errors: shouldValidate
              ? composeForData(prevState.data, prevState.asyncErrors, manualErrors)
              : { ...difference(prevState.errors, prevManualErrors), ...manualErrors },
            validated: prevState.validated || shouldValidate,
            manualErrors,
          } satisfies FormMutableState<State>;
        }
        // clear manual errors event
        case 'clearManualErrors': {
          const {
            options: { predicate, validate },
          } = action;

          const shouldValidate = validate && (validateBeforeSubmit || prevState.validated);
          const hasPredicate = typeof predicate === 'function';

          const manualErrors = hasPredicate
            ? Object.fromEntries(
                Object.entries(prevManualErrors).filter(([key]) => !predicate(key))
              )
            : {};

          return {
            ...prevState,
            errors: shouldValidate
              ? composeForData(prevState.data, prevState.asyncErrors, manualErrors)
              : { ...difference(prevState.errors, prevManualErrors), ...manualErrors },
            validated: prevState.validated || shouldValidate,
            manualErrors,
          } satisfies FormMutableState<State>;
        }
        // async validation result event
        case 'asyncErrors': {
          if (action.requestId !== prevState.asyncRequestId) {
            return prevState;
          }

          const mergedAsyncErrors = mergeAsyncErrors(
            prevState.asyncErrors,
            action.errors,
            action.activePaths
          );

          const merged = composeWithFreshErrors(
            prevState.data,
            mergedAsyncErrors,
            prevManualErrors,
            action.errors
          );

          return diffedState(
            {
              ...prevState,
              errors: merged,
              asyncErrors: mergedAsyncErrors,
              asyncValidating: false,
              asyncTrigger: undefined,
            },
            prevState
          );
        }
        // set the form mode
        case 'setMode': {
          return {
            ...prevState,
            mode: action.mode,
          } satisfies FormMutableState<State>;
        }
        // v8 ignore next
        default: {
          action satisfies never;

          throw new Error(`Unexpected form action: ${JSON.stringify(action, null, 2)}`);
        }
      }
    },
    [schema, errorMessageSeparator, validateBeforeSubmit, validateOnMount, asyncMetaMap]
  );

  return useActionState<FormMutableState<State>, FormAction<State>>(reducer, state);
}
