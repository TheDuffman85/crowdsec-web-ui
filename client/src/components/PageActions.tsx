import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useOutletContext } from 'react-router-dom';

/** Keep action state with its page while rendering controls in the sticky header. */
export function PageActions({ children }: { children: ReactNode }) {
    const target = useOutletContext<HTMLElement | null>();
    return target ? createPortal(children, target) : children;
}
