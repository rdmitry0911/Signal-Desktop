// Copyright 2021 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

import { useState, useCallback, useEffect, useRef } from 'react';
import type { SpringValues } from '@react-spring/web';
import { useChain, useSpring, useSpringRef } from '@react-spring/web';
import { useReducedMotion } from './useReducedMotion.dom.ts';

export type ModalConfigType = {
  opacity: number;
  transform?: string;
  marginTop?: string;
};

// Longer than the animation takes.
const MAX_CLOSING_MS = 500;

enum ModalState {
  Opening = 'Opening',
  Open = 'Open',
  Closing = 'Closing',
  Closed = 'Closed',
}

export function useAnimated(
  onClose: () => unknown,
  {
    getFrom,
    getTo,
  }: {
    getFrom: (isOpen: boolean) => ModalConfigType;
    getTo: (isOpen: boolean) => ModalConfigType;
  }
): {
  close: () => unknown;
  isClosed: boolean;
  modalStyles: SpringValues<ModalConfigType>;
  overlayStyles: SpringValues<ModalConfigType>;
} {
  const reducedMotion = useReducedMotion();
  const [state, setState] = useState(ModalState.Opening);
  const shouldShowModal =
    state === ModalState.Open || state === ModalState.Opening;
  const isClosed = state === ModalState.Closed;

  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);
  const didCloseRef = useRef(false);
  const finishClosing = useCallback(() => {
    if (didCloseRef.current) {
      return;
    }
    didCloseRef.current = true;
    setState(ModalState.Closed);
    onCloseRef.current();
  }, []);

  const modalRef = useSpringRef();

  const modalStyles = useSpring({
    immediate: reducedMotion,
    from: getFrom(shouldShowModal),
    to: getTo(shouldShowModal),
    onRest: () => {
      if (state === ModalState.Closing) {
        finishClosing();
      } else if (state === ModalState.Opening) {
        // This may come after `close()`, and must not open the modal again.
        setState(currentState =>
          currentState === ModalState.Opening ? ModalState.Open : currentState
        );
      }
    },
    config: {
      clamp: true,
      friction: 20,
      mass: 0.5,
      tension: 350,
    },
    ref: modalRef,
  });

  // A modal that is closed while it opens may have nothing to animate, so
  // `onRest` is never called. It would stay forever and catch every click.
  useEffect(() => {
    if (state !== ModalState.Closing) {
      return;
    }
    const timer = setTimeout(finishClosing, MAX_CLOSING_MS);
    return () => clearTimeout(timer);
  }, [finishClosing, state]);

  const overlayRef = useSpringRef();

  const overlayStyles = useSpring({
    from: { opacity: 0 },
    to: { opacity: shouldShowModal ? 1 : 0 },
    config: {
      clamp: true,
      friction: 22,
      tension: 360,
    },
    ref: overlayRef,
  });

  useChain(shouldShowModal ? [overlayRef, modalRef] : [modalRef, overlayRef]);
  const close = useCallback(() => {
    setState(currentState => {
      if (
        currentState === ModalState.Open ||
        currentState === ModalState.Opening
      ) {
        return ModalState.Closing;
      }
      return currentState;
    });
  }, []);

  return {
    close,
    isClosed,
    overlayStyles,
    modalStyles,
  };
}
