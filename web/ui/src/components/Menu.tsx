import { Icon } from "./Icon";

import { ReactNode, useId, useRef } from "react";

/** Menu holds an object's secondary actions behind one ⋯ button. */
export function Menu({ label, children }: { label: string; children: ReactNode }) {
    const id = useId();
    const pop = useRef<HTMLDivElement>(null);
    const button = useRef<HTMLButtonElement>(null);
    const place = () => {
        const r = button.current!.getBoundingClientRect();
        pop.current!.style.top = `${r.bottom + 4}px`;
        pop.current!.style.right = `${document.documentElement.clientWidth - r.right}px`;
    };
    return (
        <>
            <button
                ref={button}
                type="button"
                className="icon-button"
                aria-label={label}
                popoverTarget={id}
                onClick={place}
            >
                <Icon name="overflow-menu--horizontal" />
            </button>
            <div
                ref={pop}
                id={id}
                popover="auto"
                className="menu"
                onClick={() => pop.current?.hidePopover()}
            >
                {children}
            </div>
        </>
    );
}
