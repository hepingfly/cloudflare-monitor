import { setIcon } from "obsidian";

export function icon(parent: HTMLElement, name: string, className = "cfm-icon"): HTMLElement {
  const symbol = parent.createSpan({ cls: className, attr: { "aria-hidden": "true" } });
  setIcon(symbol, name);
  return symbol;
}

export function brand(parent: HTMLElement): void {
  const logo = parent.createSpan({ cls: "cfm-brand", attr: { "aria-hidden": "true" } });
  const drawing = logo.createSvg("svg", { attr: { viewBox: "0 0 52 28", fill: "currentColor" } });
  drawing.createSvg("path", {
    attr: {
      d: "M1 25a8 8 0 0 1 6.9-8 6 6 0 0 1 9-6A12.5 12.5 0 0 1 41 14c-2.7.7-4.3 2-5.7 4.9H14l-.6 1.7h19.9c1.8 0 2.8 1.2 2.2 3L34.7 26H1z",
    },
  });
  drawing.createSvg("path", {
    attr: {
      d: "M37.5 26l.4-1.4c.9-2.4-.2-4.3-1.5-4.8 1.2-3.7 4.6-5.6 8-4.7 4 1.1 6.7 4.8 6.6 10.9z",
      fill: "#ffad42",
    },
  });
}

export function action(parent: HTMLElement, name: string, label: string, run: () => void, caption?: string) {
  const button = parent.createEl("button", {
    cls: "cfm-action",
    attr: { type: "button", "aria-label": label, title: label, "data-focus": name },
  });
  icon(button, name);
  if (caption) button.createSpan({ text: caption });
  button.addEventListener("click", run);
  return button;
}

export function segmented<Value extends string | number>(
  parent: HTMLElement,
  label: string,
  options: [Value, string][],
  selected: Value,
  onChange: (value: Value) => void,
) {
  const group = parent.createDiv({ cls: "cfm-segments", attr: { role: "group", "aria-label": label } });
  for (const [value, text] of options) {
    const button = group.createEl("button", {
      text,
      attr: { "aria-pressed": String(value === selected), "data-focus": label + value },
    });
    button.addEventListener("click", () => {
      if (selected !== value) onChange(value);
    });
  }
  return group;
}

export function sectionHeader(section: HTMLElement, title: string, symbol?: string) {
  const head = section.createDiv({ cls: "cfm-section-head" });
  const heading = head.createDiv({ cls: "cfm-section-title" });
  if (symbol) icon(heading, symbol);
  heading.createSpan({ text: title });
  return head;
}
