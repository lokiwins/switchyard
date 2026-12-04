import { useState, type ReactNode } from 'react';

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/**
 * The ended rows of a list (a lead's workers that have finished, say), folded into one line, "2 ended workers ▸",
 * that you click to show them under it, and again to hide them. Nothing at all when there are none.
 */
export function EndedFold({ noun, children }: { noun: string; children: ReactNode[] }) {
  const [open, setOpen] = useState(false);
  if (children.length === 0) return null;
  const count = plural(children.length, noun);
  return (
    <>
      {open && children}
      <li className="py-1">
        <button type="button" className="text-xs text-gray-500 hover:text-gray-900" onClick={() => setOpen(!open)}>
          {open ? `Hide ${count} ▴` : `${count} ▸`}
        </button>
      </li>
    </>
  );
}
