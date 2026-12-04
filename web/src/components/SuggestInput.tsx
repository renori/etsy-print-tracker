import { useId, useMemo, useState } from "react";
import { inputClass } from "./ui";

export interface SuggestOption {
  value: string;
  /** Second line, e.g. "#4214178069 · Nov 1". */
  detail?: string;
  /** Extra text that should also match what's typed (e.g. the buyer for an order #). */
  search?: string;
}

/**
 * Text input with a tap-friendly suggestion list under it (the browser's own
 * datalist is fiddly on phones and can't fill other fields).
 */
export function SuggestInput({
  value,
  onChange,
  onPick,
  options,
  required,
  placeholder,
  inputMode,
  id: givenId,
}: {
  value: string;
  onChange: (v: string) => void;
  onPick: (o: SuggestOption) => void;
  options: SuggestOption[];
  required?: boolean;
  placeholder?: string;
  inputMode?: "text" | "numeric";
  id?: string;
}) {
  const autoId = useId();
  const id = givenId ?? autoId;
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const matches = useMemo(() => {
    const q = value.trim().toLowerCase();
    if (!q) return [];
    const words = q.split(/\s+/);
    return options
      .filter((o) => {
        const hay = `${o.value} ${o.search ?? ""}`.toLowerCase();
        return words.every((w) => hay.includes(w)) && o.value.toLowerCase() !== q;
      })
      .slice(0, 6);
  }, [value, options]);
  const show = open && matches.length > 0;
  const pick = (o: SuggestOption) => {
    onPick(o);
    setOpen(false);
  };

  return (
    <div className="relative">
      <input
        id={id}
        required={required}
        placeholder={placeholder}
        inputMode={inputMode}
        autoComplete="off"
        className={inputClass}
        value={value}
        role="combobox"
        aria-expanded={show}
        aria-controls={`${id}-list`}
        aria-autocomplete="list"
        onChange={(e) => {
          onChange(e.target.value);
          setOpen(true);
          setActive(0);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setTimeout(() => setOpen(false), 150)}
        onKeyDown={(e) => {
          if (!show) return;
          if (e.key === "ArrowDown") (e.preventDefault(), setActive((a) => Math.min(a + 1, matches.length - 1)));
          else if (e.key === "ArrowUp") (e.preventDefault(), setActive((a) => Math.max(a - 1, 0)));
          else if (e.key === "Enter") (e.preventDefault(), pick(matches[active]));
          else if (e.key === "Escape") setOpen(false);
        }}
      />
      {show && (
        <ul
          id={`${id}-list`}
          role="listbox"
          className="absolute inset-x-0 top-full z-20 mt-1 max-h-64 overflow-y-auto rounded-lg border border-neutral-200 bg-white py-1 shadow-lg dark:border-neutral-700 dark:bg-neutral-900"
        >
          {matches.map((o, i) => (
            <li key={`${o.value}-${i}`} role="option" aria-selected={i === active}>
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()} // keep focus so blur doesn't close the list first
                onClick={() => pick(o)}
                className={`flex min-h-11 w-full flex-col justify-center px-3 py-1.5 text-left ${i === active ? "bg-indigo-50 dark:bg-indigo-950/50" : "hover:bg-neutral-50 dark:hover:bg-neutral-800"}`}
              >
                <span className="text-sm">{o.value}</span>
                {o.detail && <span className="text-xs text-neutral-500">{o.detail}</span>}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
