import type { WebViewHandle } from "@voyager/ardiacore";
import { withDeadline } from "../../lib/deadline";

const UNSAVED_WORK = `(() => {
  const fields = Array.from(document.querySelectorAll("input:not([type=hidden]):not([type=password]):not([type=submit]):not([type=button]), textarea, select"));
  const changed = (f) => f.type === "checkbox" || f.type === "radio" ? f.checked !== f.defaultChecked : f.tagName === "SELECT" ? Array.from(f.options).some((o) => o.selected !== o.defaultSelected) : f.value !== f.defaultValue;
  const editing = document.activeElement && document.activeElement.isContentEditable;
  post("result", JSON.stringify(fields.some(changed) || !!editing));
})()`;

export async function readUnsavedWork(view: WebViewHandle): Promise<boolean | null> {
  return withDeadline(view.evaluate<boolean>(UNSAVED_WORK), 1500, null);
}
