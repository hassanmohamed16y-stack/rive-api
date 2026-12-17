/** Escapes text for use inside an HTML body or attribute. One implementation for every e-mail template (it was copied in two places). */
export function escapeHtml(value: string): string {
  return String(value).replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string,
  );
}
