/**
 * Turns what a language model writes into text WhatsApp shows well. Models often answer in Markdown even when told not
 * to: WhatsApp bolds `*x*` (not `**x**`), has no headings and shows `* item` bullets literally.
 */
export function toWhatsAppText(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) =>
      line
        // Headings become a bold line
        .replace(/^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/, '*$1*')
        // "*   item", "• item" and "+ item" bullets become "- item"
        .replace(/^(\s*)[*•+]\s+/, '$1- ')
        // [label](https://...) becomes "label: https://..."
        .replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g, '$1: $2')
        // **bold** and __bold__ become WhatsApp bold
        .replace(/\*\*(?=\S)([^*\n]+?)\*\*/g, '*$1*')
        .replace(/__(?=\S)([^_\n]+?)__/g, '*$1*')
        .replace(/\s+$/, ''),
    )
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
